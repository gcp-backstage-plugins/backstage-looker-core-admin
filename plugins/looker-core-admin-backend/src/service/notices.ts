/**
 * E-mails about access requests (#17), through gcp-core's notification provider (`gcpCore.notifications`). A message is
 * written in the outbox in the transaction of the change it tells, then sent by a scheduled pass: a restart loses
 * nothing. One message per event, request and person; a failed delivery is tried again for `NOTICE_DAYS`. The words are
 * chosen when the message leaves, from what the request is by then. In shadow mode nothing is queued and nothing is
 * sent. No address is ever logged.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import type { NotificationProvider } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  approversFor,
  type LookerCoreAdminConfig,
  type NotificationEvent,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import type {
  LookerStore,
  StoredNotice,
  StoredRequest,
} from '../database/LookerStore';
import { causeOfRemoval } from './removalCause';

export const NOTICE_DAYS = 7;
/** A message is forgotten, with its address, this long after it was queued. */
export const NOTICE_KEEP_DAYS = 30;
const FIRST_RETRY_MS = 5 * 60_000;
const LONGEST_RETRY_MS = 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const LONGEST_VALUE = 500;
/** The recipient of a request that nobody can be asked to decide. */
const NOBODY = '';

/**
 * A warning of inactivity taken back: to the person, and to their group manager. Not events an adopter switches off,
 * like the warnings themselves. Their `requestId` is the seat.
 */
export const WARNING_WITHDRAWN = 'warningWithdrawn';
export const WARNING_WITHDRAWN_TEAM = 'warningWithdrawnTeam';
/** The final warnings of a run, in one e-mail to each group manager. */
export const WARNING_FINAL_TEAM = 'warningFinalTeam';

/** What leaves by the hundred: after the e-mails about requests. */
const MASS_EVENTS = [
  WARNING_WITHDRAWN,
  WARNING_WITHDRAWN_TEAM,
  WARNING_FINAL_TEAM,
];
/** One e-mail for all that waits for the same manager. */
const SUMMARIES = [WARNING_WITHDRAWN_TEAM, WARNING_FINAL_TEAM];
/** How many people a summary names. */
const NAMED = 200;

/** The job of the runs that say who could not be told, read at `GET /v1/admin/jobs`. */
export const NOTICE_JOB = 'looker-notifications';
/** From this many failures in a row, about a quarter of an hour, the administrators are told. */
const FAILURES_TOLD = 3;

/** One line of plain text: nothing typed by a person starts a new line of the message. */
const oneLine = (value: string) =>
  value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .trim()
    .slice(0, LONGEST_VALUE);

/** The event a change tells, if any. */
function eventOf(
  verb: string,
  r: StoredRequest,
  cause: string | undefined,
): NotificationEvent | undefined {
  // A removal is told, once it is made, to the person replaced, removed by somebody else or for inactivity (the only
  // e-mail of that removal, whoever writes it). Not one's own; not a departed account; not the take-back of an add.
  if (r.requestType === 'revoke') {
    return verb === 'revoke' &&
      (cause === 'replacement' || cause === 'removal' || cause === 'inactivity')
      ? 'seatRemoved'
      : undefined;
  }
  switch (verb) {
    case 'provision':
      return 'accessInPlace';
    case 'create':
      return r.status === 'pending_approval'
        ? 'requestReceived'
        : 'requestApproved';
    case 'approve':
      return 'requestApproved';
    case 'reject':
    case 'cancel':
      return 'requestRejected';
    case 'promote':
      return 'waitlistPlace';
    case 'withdraw':
      return 'requestWithdrawn';
    case 'fail':
      return 'accessFailed';
    default:
      return undefined;
  }
}

const shadowed = (config: LookerCoreAdminConfig, envId?: string) =>
  config.environments.find(e => e.id === envId)?.shadowMode ??
  config.shadowMode;

/** The shortest notice before an unused seat of the tier is taken back for who waits, when the job does that. */
function noticeDays(config: LookerCoreAdminConfig, tierId = '') {
  const policy = config.tiers[tierId]?.inactivityPolicy;
  const { enabled, shadowMode } = config.inactivity;
  return enabled && !shadowMode && policy
    ? { noticeDays: policy.reclaimDays - policy.warn2Days }
    : {};
}

/** What `AccessService` calls in each transaction that changes a request. */
export function createNoticeWriter(
  config: LookerCoreAdminConfig,
  now: () => Date = () => new Date(),
) {
  return async (
    tx: LookerStore,
    verb: string,
    r: StoredRequest,
    reason?: string,
    actor?: string,
  ): Promise<void> => {
    const cause =
      r.requestType === 'revoke' && !r.undoes
        ? (await tx.removalCause(r.id)) ??
          causeOfRemoval(r.requesterEmail, r.targetEmail)
        : undefined;
    const event = eventOf(verb, r, cause);
    if (!event || !config.notifications[event]) return;
    const group = await tx.getGroup(r.groupId);
    if (shadowed(config, group?.env)) return;
    const env = config.environments.find(e => e.id === group?.env);
    const tier = group ? config.tiers[group.roleTier] : undefined;
    let recipients =
      event === 'seatRemoved'
        ? [r.targetEmail]
        : [r.requesterEmail, r.targetEmail];
    if (event === 'requestReceived') {
      // Who may decide it. An administrator may too, but the plugin holds no address list of them.
      recipients =
        group && tier
          ? approversFor({
              group,
              tier,
              defaultApprovers: config.governance.defaultApprovers,
              requesterEmail: r.requesterEmail,
              targetEmail: r.targetEmail,
            })
          : [];
      // Nobody to ask: queued all the same, so that the pass says it.
      if (!recipients.length) recipients = [NOBODY];
    }
    const vars: NoticeVars = {
      env: group?.env,
      about: group
        ? oneLine(
            `${env?.name ?? group.env}, ${group.domain}, ${
              tier?.displayName ?? group.roleTier
            }`,
          )
        : 'Looker',
      requester: r.requesterEmail,
      target: r.targetEmail,
      ...(cause === 'replacement' ? { replaced: true } : {}),
      ...(cause === 'inactivity' ? { inactive: true } : {}),
      ...noticeDays(config, group?.roleTier),
    };
    // Told apart by who wrote it, never by what it looks like: the plugin's codes are not mailed.
    if (event === 'requestRejected' && reason) {
      if (actor?.startsWith('system:')) vars.closedByPlugin = true;
      else vars.reason = oneLine(reason);
    }
    for (const recipient of new Set(recipients)) {
      if (recipient.startsWith('system:')) continue;
      await tx.enqueueNotice({
        event,
        requestId: r.id,
        recipient,
        vars: { ...vars },
        at: now().toISOString(),
      });
    }
    // The group manager is told of a removal for inactivity, whoever writes it.
    const manager = group?.managerEmail;
    if (
      event === 'seatRemoved' &&
      cause === 'inactivity' &&
      manager &&
      manager !== r.targetEmail
    ) {
      await tx.enqueueNotice({
        event,
        requestId: r.id,
        recipient: manager,
        vars: { ...vars, forManager: true },
        at: now().toISOString(),
      });
    }
  };
}

interface NoticeVars extends Record<string, unknown> {
  env?: string;
  about: string;
  requester: string;
  target: string;
  reason?: string;
  closedByPlugin?: boolean;
  /** On a removal: the seat was given to somebody else. */
  replaced?: boolean;
  /** The group manager's copy of a removal for inactivity. */
  forManager?: boolean;
  /** On a removal: the seat was not used, after the warnings of `looker-activity`. */
  inactive?: boolean;
  /** Least days of notice before an unused seat is taken back for a waiting request; absent when none is. */
  noticeDays?: number;
}

export interface NoticeText {
  subject: string;
  text: string;
  /** Told that the access is not there yet: whoever reads it is told again when it is. */
  notYet?: boolean;
}

/** What is true of the request and of the seat when the message leaves. */
export interface NoticeFacts {
  status: StoredRequest['status'] | string;
  /** The account asked for holds a seat in the group. */
  seated: boolean;
  /** A removal of that account from the group is still to be written. */
  leaving: boolean;
}

const NOT_YET =
  'No access yet: it is given once the change to the group is made.';
const IN_PLACE = 'The access is in place.';

function whyRemoved(vars: NoticeVars): string {
  if (vars.replaced) {
    return 'Your seat in this group was given to somebody else and removed from you. Ask your group manager why.';
  }
  return vars.inactive
    ? 'Your seat in this group was removed because it was not used, after the warnings sent to you. You can ask for it again.'
    : 'Your seat in this group was removed. Ask your group manager or Looker administrator why.';
}

/**
 * The words of one message, from what is true now; undefined when there is nothing true left to say (a later message
 * tells what became of it).
 */
export function renderNotice(
  event: NotificationEvent,
  vars: NoticeVars,
  { status, seated, leaving }: NoticeFacts,
): NoticeText | undefined {
  const say = (subject: string, ...lines: Array<string | undefined>) => ({
    subject,
    text: `${[`Access asked: ${vars.about}.`, ...lines.filter(Boolean)].join(
      '\n',
    )}\n`,
  });
  const inPlace = status === 'provisioned' && seated && !leaving;
  /** An approved request: what its holder can be told of the access. */
  const given = (subject: string, ...lines: string[]) => {
    if (leaving) return undefined;
    if (status === 'approved' && !seated) {
      return { ...say(subject, ...lines, NOT_YET), notYet: true };
    }
    return inPlace || (status === 'approved' && seated)
      ? say(subject, ...lines, IN_PLACE)
      : undefined;
  };
  switch (event) {
    case 'requestReceived':
      if (status !== 'pending_approval') return undefined;
      return say(
        'A Looker access request waits for your decision',
        `Asked by ${vars.requester}${
          vars.target === vars.requester ? '' : ` for ${vars.target}`
        }.`,
        'Approve or reject it in Backstage.',
      );
    case 'requestApproved':
      if (status === 'queued') {
        return {
          ...say(
            'Looker access request approved: waiting for a seat',
            'No seat is free: the request is in the waiting list. No access yet.',
            `No date can be given: a seat comes when one is freed.${
              vars.noticeDays === undefined
                ? ''
                : ` An unused seat is taken back for who waits, after at least ${vars.noticeDays} days of notice to its holder.`
            }`,
          ),
          notYet: true,
        };
      }
      return given('Looker access request approved');
    case 'waitlistPlace':
      return given(
        'A Looker seat is free for a waiting request',
        'A seat became free and the request left the waiting list.',
      );
    case 'accessInPlace':
      return inPlace ? say('Looker access in place', IN_PLACE) : undefined;
    case 'requestRejected':
      return say(
        'Looker access request closed',
        'This request was closed: it gives no access.',
        vars.closedByPlugin
          ? 'The plugin closed it: it could no longer be carried out. Ask your Looker administrator.'
          : undefined,
        vars.reason ? `Reason: ${vars.reason}` : undefined,
      );
    case 'requestWithdrawn':
      return say(
        'Looker access request withdrawn',
        'This request was withdrawn: it gives no access.',
      );
    case 'accessFailed':
      return say(
        'Looker access could not be given',
        'Google refused the change for good, so this request gave no access. Ask your Looker administrator.',
      );
    case 'seatRemoved':
      if (seated) return undefined;
      return vars.forManager
        ? say(
            'A Looker seat of your team was removed',
            `The access of ${vars.target} was removed because it was not used.`,
          )
        : say('Looker access removed', whyRemoved(vars));
    default:
      return undefined;
  }
}

export interface SendNoticesOptions {
  store: LookerStore;
  provider: NotificationProvider;
  config: LookerCoreAdminConfig;
  logger: LoggerService;
  /** HTTPS link to the plugin page, when the app's address is one. */
  link?: string;
  now?: () => Date;
}

type Outcome = 'sent' | 'sent_not_yet' | 'skipped' | 'unreached' | 'abandoned';

/** One pass over what is due. Never throws for a delivery. */
export async function sendNotices(o: SendNoticesOptions): Promise<void> {
  const clock = o.now ?? (() => new Date());
  await o.store.purgeNotices(
    new Date(clock().getTime() - NOTICE_KEEP_DAYS * DAY_MS).toISOString(),
  );
  const missed = {
    unreached: 0,
    abandoned: [] as string[],
    failing: false,
  };
  for (const notice of await o.store.dueNotices(
    clock().toISOString(),
    MASS_EVENTS,
  )) {
    const now = clock();
    const delay = Math.min(
      FIRST_RETRY_MS * 2 ** notice.attempts,
      LONGEST_RETRY_MS,
    );
    const taken = await o.store.claimNotice(
      notice.id,
      now.toISOString(),
      new Date(now.getTime() + delay).toISOString(),
    );
    if (!taken) continue;
    // One summary for a manager: every row waiting for them goes with this one.
    const together = [notice];
    if (SUMMARIES.includes(notice.event)) {
      for (const other of await o.store.noticesWaiting(
        notice.event,
        notice.recipient,
        now.toISOString(),
      )) {
        const mine = await o.store.claimNotice(
          other.id,
          now.toISOString(),
          new Date(now.getTime() + delay).toISOString(),
        );
        if (mine) together.push(other);
      }
    }
    const outcome = await deliver(o, together, now);
    if (!outcome) {
      missed.failing ||= notice.attempts + 1 >= FAILURES_TOLD;
      continue;
    }
    for (const done of together) {
      await o.store.finishNotice(done.id, outcome, clock().toISOString());
    }
    if (outcome === 'unreached') missed.unreached++;
    if (outcome === 'abandoned') missed.abandoned.push(notice.recipient);
  }
  if (missed.unreached) {
    await report(o.store, 'unreached', before => before + missed.unreached);
  }
  if (missed.failing || missed.abandoned.length) {
    // What keeps failing now, not a sum: the same message fails again and again.
    const now = (await o.store.failingNoticeRecipients(FAILURES_TOLD)).concat(
      missed.abandoned,
    );
    // One address alone may be wrong itself; several point at the provider.
    const reason =
      new Set(now).size === 1 ? 'address_failing' : 'provider_down';
    await report(o.store, reason, () => now.length);
  }
}

const REPORTS = {
  unreached: (n: number) => `${n} e-mail(s) reached nobody`,
  address_failing: (n: number) =>
    `${n} e-mail(s) to one address cannot be delivered: check that address, then the mail provider`,
  provider_down: (n: number) =>
    `${n} e-mail(s) cannot be delivered: check the mail provider`,
};

/**
 * Says to the administrators (`GET /v1/admin/jobs`) who could not be told: one failed run a day for each reason, kept
 * up to date.
 */
async function report(
  store: LookerStore,
  reason: keyof typeof REPORTS,
  messages: (before: number) => number,
) {
  const today = (await store.listJobRuns(20, NOTICE_JOB)).find(
    run =>
      run.summary?.reason === reason &&
      Date.now() - Date.parse(run.startedAt) < DAY_MS,
  );
  const id = today?.id ?? (await store.startJobRun(NOTICE_JOB, 'schedule'));
  const n = messages(Number(today?.summary?.messages ?? 0));
  await store.finishJobRun(id, 'failed', {
    reason,
    messages: n,
    requestsWithNoApproverTold: await store.requestsWaitingUnheard(),
    error: REPORTS[reason](n),
  });
}

/** The final outcome of a message, or `undefined` to try it again later. */
async function deliver(
  o: SendNoticesOptions,
  together: StoredNotice[],
  now: Date,
): Promise<Outcome | undefined> {
  const notice = together[0];
  const event = notice.event as NotificationEvent;
  const vars = notice.vars as NoticeVars;
  // The warnings of inactivity, and their withdrawal: not events an adopter switches off.
  const inactivity = MASS_EVENTS.includes(notice.event);
  // Switched off since it was queued, or nothing is really done (shadow mode).
  if (
    !inactivity &&
    (!o.config.notifications[event] || shadowed(o.config, vars.env))
  ) {
    return 'skipped';
  }
  // A summary may cover two environments: each line goes by the shadow mode of its own.
  const rows = inactivity
    ? together.filter(r => !shadowed(o.config, (r.vars as NoticeVars).env))
    : together;
  if (!rows.length) return 'skipped';
  const about = `Notification ${event} of request ${notice.requestId}`;
  const unreached = () => {
    o.logger.warn(`${about} reached nobody: no address could be reached`);
    return 'unreached' as const;
  };
  if (notice.recipient === NOBODY) return unreached();
  const expired =
    now.getTime() - Date.parse(notice.createdAt) > NOTICE_DAYS * DAY_MS;
  let failure = 'not delivered';
  try {
    if (inactivity) {
      const words =
        notice.event === WARNING_FINAL_TEAM
          ? await renderFinalWarnings(o.store, rows)
          : await renderWithdrawal(o.store, rows);
      if (!words) return 'skipped';
      const result = await o.provider.send({
        to: [notice.recipient],
        ...words,
        link: o.link,
        topic: 'looker.inactivity',
      });
      if (result.status === 'sent') return 'sent';
      if (result.status === 'skipped') {
        return result.reason === 'no-recipient' ? unreached() : 'skipped';
      }
      o.logger.warn(`${about}: ${failure}${expired ? '; given up' : ''}`);
      return expired ? 'abandoned' : undefined;
    }
    const request = await o.store.getRequest(notice.requestId);
    if (!request) return 'skipped';
    if (event === 'accessInPlace') {
      // Only to whoever was last told it was not there yet; an earlier message still to go says it itself.
      const before = (await o.store.noticesOf(request.id)).filter(
        n => n.recipient === notice.recipient && n.event !== event,
      );
      if (
        before.some(n => !n.outcome) ||
        before.at(-1)?.outcome !== 'sent_not_yet'
      ) {
        return 'skipped';
      }
    }
    const words = renderNotice(event, vars, {
      status: request.status,
      seated: !!(await o.store.getSeat(request.groupId, request.targetEmail)),
      leaving: (
        await o.store.listRequests({
          statuses: ['approved'],
          groupIds: [request.groupId],
          targetEmail: request.targetEmail,
        })
      ).some(r => r.requestType === 'revoke'),
    });
    if (!words) return 'skipped';
    const { notYet, ...message } = words;
    const result = await o.provider.send({
      to: [notice.recipient],
      ...message,
      link: o.link,
      topic: `looker.${event}`,
    });
    if (result.status === 'sent') return notYet ? 'sent_not_yet' : 'sent';
    if (result.status === 'skipped') {
      return result.reason === 'no-recipient' ? unreached() : 'skipped';
    }
  } catch (e) {
    // The error's own words may quote an address: only its kind is logged.
    failure = e instanceof Error ? e.name : 'unknown error';
  }
  o.logger.warn(`${about}: ${failure}${expired ? '; given up' : ''}`);
  return expired ? 'abandoned' : undefined;
}

/** What is still true of warnings taken back when the message leaves: a seat warned anew is dropped. */
async function renderWithdrawal(
  store: LookerStore,
  rows: StoredNotice[],
): Promise<NoticeText | undefined> {
  const still = [];
  for (const row of rows) {
    const v = row.vars as WithdrawalVars;
    const seat = await store.getSeat(v.group, v.account);
    if (seat?.id === v.seatId && !seat.warn1SentAt && !seat.warn2SentAt) {
      still.push(v);
    }
  }
  if (!still.length) return undefined;
  if (rows[0].event === WARNING_WITHDRAWN) {
    const [v] = still;
    const announced = v.date ? `, announced for on or after ${v.date},` : '';
    return {
      subject: 'Your Looker access is no longer planned for removal',
      text: `The removal of your unused Looker access (${v.about})${announced} no longer stands: nothing is removed without a new warning.\n`,
    };
  }
  // Their own groups only, counted: the final warnings named the people.
  const byGroup = new Map<string, number>();
  for (const v of still) byGroup.set(v.about, (byGroup.get(v.about) ?? 0) + 1);
  const n = still.length;
  return {
    subject:
      n === 1
        ? 'A Looker seat of your team is no longer planned for removal'
        : `${n} Looker seats of your team are no longer planned for removal`,
    text: `The removal of unused Looker access announced to you no longer stands:\n${[
      ...byGroup,
    ]
      .map(([group, count]) => `- ${group}: ${count}`)
      .join('\n')}\n`,
  };
}

interface WithdrawalVars {
  about: string;
  group: string;
  account: string;
  seatId: string;
  date?: string;
}

/**
 * The final warnings a manager is told of, those that still stand when the message leaves, with the date they have then.
 */
async function renderFinalWarnings(
  store: LookerStore,
  rows: StoredNotice[],
): Promise<NoticeText | undefined> {
  const still: Array<WithdrawalVars & { date: string }> = [];
  for (const row of rows) {
    const v = row.vars as WithdrawalVars;
    const seat = await store.getSeat(v.group, v.account);
    if (seat?.id === v.seatId && seat.warn2SentAt && seat.warning) {
      still.push({ ...v, date: seat.warning.removalNotBefore });
    }
  }
  if (!still.length) return undefined;
  still.sort((a, b) => a.date.localeCompare(b.date));
  const [soonest] = still;
  if (still.length === 1) {
    return {
      subject: `A Looker seat of your team may be removed on or after ${soonest.date}`,
      text: `${soonest.account} has no recent use of Looker recorded (${soonest.about}). The seat is removed on or after ${soonest.date} unless they use it.\n`,
    };
  }
  const lines = still
    .slice(0, NAMED)
    .map(v => `- ${v.account} (${v.about}): on or after ${v.date}`);
  const others = still.length - lines.length;
  return {
    subject: `${still.length} Looker seats of your team may be removed, the first on or after ${soonest.date}`,
    text: `No recent use of Looker is recorded for these seats. Each is removed on or after its date unless its holder uses it.\n${lines.join(
      '\n',
    )}\n${others ? `and ${others} more (ask your administrator).\n` : ''}`,
  };
}
