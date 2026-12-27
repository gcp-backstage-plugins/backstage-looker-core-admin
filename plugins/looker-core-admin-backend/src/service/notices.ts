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

export const NOTICE_DAYS = 7;
/** A message is forgotten, with its address, this long after it was queued. */
export const NOTICE_KEEP_DAYS = 30;
const FIRST_RETRY_MS = 5 * 60_000;
const LONGEST_RETRY_MS = 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const LONGEST_VALUE = 500;

/** A reason written as a code is the system's: it may say something of an account, so it is not mailed. */
const SYSTEM_REASON = /^[A-Z]+(_[A-Z]+)*$/;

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
): NotificationEvent | undefined {
  // Removals are not requests somebody waits for.
  if (r.requestType === 'revoke') return undefined;
  switch (verb) {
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
  ): Promise<void> => {
    const event = eventOf(verb, r);
    if (!event || !config.notifications[event]) return;
    const group = await tx.getGroup(r.groupId);
    if (shadowed(config, group?.env)) return;
    const env = config.environments.find(e => e.id === group?.env);
    const tier = group ? config.tiers[group.roleTier] : undefined;
    let recipients = [r.requesterEmail, r.targetEmail];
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
    };
    if (event === 'requestRejected' && reason) {
      if (SYSTEM_REASON.test(reason)) vars.closedByPlugin = true;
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
  };
}

interface NoticeVars extends Record<string, unknown> {
  env?: string;
  about: string;
  requester: string;
  target: string;
  reason?: string;
  closedByPlugin?: boolean;
}

export interface NoticeText {
  subject: string;
  text: string;
}

const NOT_YET =
  'No access yet: it is given once the change to the group is made.';
const IN_PLACE = 'The access is in place.';

/**
 * The words of one message about a request that is now `status`; undefined when there is nothing true left to say
 * (a later message tells what became of it).
 */
export function renderNotice(
  event: NotificationEvent,
  vars: NoticeVars,
  status: StoredRequest['status'] | string,
): NoticeText | undefined {
  const asked = `Access asked: ${vars.about}.`;
  const say = (subject: string, ...lines: Array<string | undefined>) => ({
    subject,
    text: `${[asked, ...lines.filter(Boolean)].join('\n')}\n`,
  });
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
        return say(
          'Looker access request approved: waiting for a seat',
          'The group is full: the request is in the waiting list. No access yet.',
        );
      }
      if (status !== 'approved' && status !== 'provisioned') return undefined;
      return say(
        'Looker access request approved',
        status === 'approved' ? NOT_YET : IN_PLACE,
      );
    case 'waitlistPlace':
      if (status !== 'approved' && status !== 'provisioned') return undefined;
      return say(
        'A Looker seat is free for a waiting request',
        'A seat became free and the request left the waiting list.',
        status === 'approved' ? NOT_YET : IN_PLACE,
      );
    case 'requestRejected':
      return say(
        'Looker access request closed',
        'The request was closed: the access asked is not given.',
        vars.closedByPlugin
          ? 'The plugin closed it: it could no longer be carried out. Ask your Looker administrator.'
          : undefined,
        vars.reason ? `Reason: ${vars.reason}` : undefined,
      );
    case 'requestWithdrawn':
      return say(
        'Looker access request withdrawn',
        'The request was withdrawn: no access is given for it.',
      );
    case 'accessFailed':
      return say(
        'Looker access could not be given',
        'Google refused the change for good, so the access was not given. Ask your Looker administrator.',
      );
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

/** One pass over what is due. Never throws for a delivery. */
export async function sendNotices(o: SendNoticesOptions): Promise<void> {
  const clock = o.now ?? (() => new Date());
  await o.store.purgeNotices(
    new Date(clock().getTime() - NOTICE_KEEP_DAYS * DAY_MS).toISOString(),
  );
  for (const notice of await o.store.dueNotices(clock().toISOString())) {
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
    const outcome = await deliver(o, notice, now);
    if (outcome) {
      await o.store.finishNotice(notice.id, outcome, clock().toISOString());
    }
  }
}

/** The final outcome of a message, or `undefined` to try it again later. */
async function deliver(
  o: SendNoticesOptions,
  notice: StoredNotice,
  now: Date,
): Promise<'sent' | 'skipped' | 'abandoned' | undefined> {
  const event = notice.event as NotificationEvent;
  const vars = notice.vars as NoticeVars;
  // Switched off since it was queued, or nothing is really done (shadow mode).
  if (!o.config.notifications[event] || shadowed(o.config, vars.env)) {
    return 'skipped';
  }
  const expired =
    now.getTime() - Date.parse(notice.createdAt) > NOTICE_DAYS * DAY_MS;
  let failure = 'not delivered';
  try {
    const request = await o.store.getRequest(notice.requestId);
    const words = request && renderNotice(event, vars, request.status);
    if (!words) return 'skipped';
    const result = await o.provider.send({
      to: [notice.recipient],
      ...words,
      link: o.link,
      topic: `looker.${event}`,
    });
    if (result.status === 'sent') return 'sent';
    if (result.status === 'skipped') return 'skipped';
  } catch (e) {
    // The error's own words may quote an address: only its kind is logged.
    failure = e instanceof Error ? e.name : 'unknown error';
  }
  o.logger.warn(
    `Notification ${event} of request ${notice.requestId}: ${failure}${
      expired ? '; given up' : ''
    }`,
  );
  return expired ? 'abandoned' : undefined;
}
