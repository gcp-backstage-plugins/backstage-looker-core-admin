import { mockServices, TestDatabases } from '@backstage/backend-test-utils';
import {
  createSimulatedCloudIdentityGroupsClient,
  type NotificationProvider,
} from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { readLookerCoreAdminConfig } from '@gcp-backstage/backstage-plugin-looker-core-admin-common';
import type { Knex } from 'knex';
import { createLookerAuditLog } from '../database/auditLog';
import { LookerStore } from '../database/LookerStore';
import { LOOKER_TABLES, migrateLatest } from '../database/migrations';
import { AccessService } from './AccessService';
import { createMembershipWriter } from './membershipWriter';
import { createNoticeWriter, renderNotice, sendNotices } from './notices';

jest.setTimeout(60_000);
const databases = TestDatabases.create({ ids: ['POSTGRES_16'] });
const DEV = 'env-a:looker-alpha-developers@example.com';
const VIEW = 'env-a:looker-alpha-viewers@example.com';
const START = Date.parse('2026-06-01T08:00:00.000Z');
const who = (n: number) => `user-00${n}@example.com`;
const approver = 'approver@example.com';

describe.each(databases.eachSupportedId())(
  'notifications on %p',
  databaseId => {
    let knex: Knex;
    beforeAll(async () => {
      knex = await databases.init(databaseId);
      await migrateLatest(knex);
    });

    async function setup(
      o: {
        shadowMode?: boolean;
        envShadow?: boolean;
        events?: Record<string, boolean>;
        keep?: boolean;
        /** The inactivity job takes seats back, with these delays on the viewers. */
        inactivity?: boolean;
      } = {},
    ) {
      for (const t of o.keep
        ? []
        : [
            LOOKER_TABLES.outbox,
            LOOKER_TABLES.jobRuns,
            LOOKER_TABLES.memberships,
            LOOKER_TABLES.requests,
            LOOKER_TABLES.groups,
            LOOKER_TABLES.audit,
          ]) {
        await knex(t).del();
      }
      const r = readLookerCoreAdminConfig(
        {
          shadowMode: o.shadowMode ?? false,
          environments: [
            {
              id: 'env-a',
              name: 'Env A',
              lookerBaseUrl: 'https://looker-a.example.test',
              authentication: 'google-oauth',
              ...(o.envShadow ? { shadowMode: true } : {}),
            },
          ],
          providers: {
            cloudIdentity: { mode: 'google' },
            directory: { mode: 'gcp-core' },
          },
          notifications: { events: o.events },
          ...(o.inactivity
            ? { inactivity: { enabled: true, shadowMode: false } }
            : {}),
          tiers: {
            viewer: o.inactivity
              ? {
                  inactivityPolicy: {
                    warn1Days: 30,
                    warn2Days: 45,
                    reclaimDays: 60,
                  },
                }
              : {},
            developer: {},
          },
          governance: {
            defaultApprovers: [approver],
            managedGroups: [
              {
                env: 'env-a',
                domain: 'domain-alpha',
                roleTier: 'developer',
                groupEmail: 'looker-alpha-developers@example.com',
              },
              {
                env: 'env-a',
                domain: 'domain-alpha',
                roleTier: 'viewer',
                groupEmail: 'looker-alpha-viewers@example.com',
                preApproved: true,
                seatCap: 1,
              },
            ],
          },
        },
        { production: false },
      );
      if (!r.configured || !r.config) throw new Error(JSON.stringify(r));
      const config = r.config;
      const store = new LookerStore(knex);
      await store.syncManagedGroups(config.governance.managedGroups);
      let clock = START;
      const now = () => new Date(clock);
      const logger = mockServices.logger.mock();
      const groups = createSimulatedCloudIdentityGroupsClient({
        'looker-alpha-developers@example.com': [],
        'looker-alpha-viewers@example.com': [],
      });
      const broken = { on: false };
      const failing =
        <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
        async (...args: A) => {
          if (broken.on) throw new Error('down');
          return call(...args);
        };
      const service = new AccessService({
        stillUnused: async () => 'unused',
        store,
        config,
        logger,
        now,
        activityOf: async () => 'active',
        notify: createNoticeWriter(config, now),
        writer: createMembershipWriter({
          groupsClient: {
            ...groups,
            addMember: failing(groups.addMember.bind(groups)),
            removeMember: failing(groups.removeMember.bind(groups)),
          },
          audit: createLookerAuditLog(knex),
          logger,
          shadowModeFor: () => config.shadowMode,
          getGroup: id => store.getGroup(id),
        }),
      });
      const send = jest.fn<
        ReturnType<NotificationProvider['send']>,
        Parameters<NotificationProvider['send']>
      >(async () => ({ status: 'sent', provider: 'test' }));
      const pass = () =>
        sendNotices({
          store,
          config,
          logger,
          now,
          provider: { id: 'test', send },
          link: 'https://backstage.example.com/looker-core',
        });
      const sent = () =>
        send.mock.calls.map(([m]) => `${m.topic} ${m.to.join()}`);
      return {
        broken,
        write: createNoticeWriter(config, now),
        service,
        store,
        send,
        pass,
        sent,
        logger,
        advance: (ms: number) => {
          clock += ms;
        },
      };
    }
    const ask = (target: string, groupId = DEV) => ({
      requestType: 'grant' as const,
      groupId,
      targetEmail: target,
      justification: 'Quarterly dashboards',
    });
    const eligible = { isAdmin: false };

    const mail = (h: Awaited<ReturnType<typeof setup>>, topic: string) =>
      h.send.mock.calls.find(([m]) => m.topic === `looker.${topic}`)![0];

    it('tells a request that waits to who may decide it, never to who filed it', async () => {
      const h = await setup();
      await h.service.createRequest(who(2), ask(who(3)));
      await h.pass();
      await h.pass();
      expect(h.sent()).toEqual([`looker.requestReceived ${approver}`]);
      const m = mail(h, 'requestReceived');
      expect(m.subject).toBe('A Looker access request waits for your decision');
      expect(m.text).toContain('Env A, domain-alpha, developer');
      expect(m.text).toContain(`Asked by ${who(2)} for ${who(3)}`);
      expect(m.text).not.toContain('Quarterly dashboards');
      expect(m.link).toBe('https://backstage.example.com/looker-core');
    });

    it('asks nobody to decide what is decided already', async () => {
      const h = await setup();
      const a = await h.service.createRequest(who(1), ask(who(1)));
      await h.service.approve(a.id, approver, {}, eligible);
      await h.pass();
      expect(h.sent()).toEqual([`looker.requestApproved ${who(1)}`]);
    });

    it('tells the decision once to the requester and the account asked for', async () => {
      const h = await setup();
      const b = await h.service.createRequest(who(2), ask(who(3)));
      await h.service.reject(b.id, approver, 'Use the viewer tier', eligible);
      await h.pass();
      await h.pass();
      expect(h.sent().sort()).toEqual([
        `looker.requestRejected ${who(2)}`,
        `looker.requestRejected ${who(3)}`,
      ]);
      expect(mail(h, 'requestRejected').text).toContain(
        'Reason: Use the viewer tier',
      );
    });

    it('says approved is not access until the group is changed', async () => {
      const h = await setup();
      const a = await h.service.createRequest(who(1), ask(who(1)));
      await h.service.approve(a.id, approver, {}, eligible);
      await knex(LOOKER_TABLES.requests)
        .where({ id: a.id })
        .update({ status: 'approved' });
      await knex(LOOKER_TABLES.memberships).del();
      await h.pass();
      expect(mail(h, 'requestApproved').text).toContain('No access yet');
    });

    it('says the access is in place once it is', async () => {
      const h = await setup();
      await h.service.createRequest(who(1), ask(who(1), VIEW));
      await h.pass();
      expect(mail(h, 'requestApproved').text).toContain(
        'The access is in place',
      );
    });

    it('says an approved request that waits for a seat gives no access', async () => {
      const h = await setup();
      await h.service.createRequest(who(1), ask(who(1), VIEW));
      await h.service.createRequest(who(2), ask(who(2), VIEW));
      await h.pass();
      const waiting = h.send.mock.calls.find(([m]) => m.to[0] === who(2))![0];
      expect(waiting.subject).toContain('waiting for a seat');
      expect(waiting.text).toContain('No access yet');
      expect(waiting.text).toContain('No seat is free');
      expect(waiting.text).toContain('No date can be given');
      expect(waiting.text).not.toContain('taken back');
    });

    it('tells who waits what an unused seat means for them, when one is taken back', async () => {
      const h = await setup({ inactivity: true });
      await h.service.createRequest(who(1), ask(who(1), VIEW));
      await h.service.createRequest(who(2), ask(who(2), VIEW));
      await h.pass();
      const waiting = h.send.mock.calls.find(([m]) => m.to[0] === who(2))![0];
      expect(waiting.text).toContain(
        'taken back for who waits, after at least 15 days of notice',
      );
    });

    it('tells the place obtained in the waiting list, and no removal', async () => {
      const h = await setup();
      await h.service.createRequest(who(1), ask(who(1), VIEW));
      await h.service.createRequest(who(2), ask(who(2), VIEW));
      await h.pass();
      h.send.mockClear();
      await h.service.createRequest(who(1), {
        requestType: 'revoke',
        groupId: VIEW,
        justification: 'Done',
      });
      await h.pass();
      expect(h.sent()).toEqual([`looker.waitlistPlace ${who(2)}`]);
    });

    it('tells an access that failed', async () => {
      const h = await setup();
      const a = await h.service.createRequest(who(1), ask(who(1)));
      await knex(LOOKER_TABLES.requests)
        .where({ id: a.id })
        .update({ status: 'failed' });
      await h.write(
        h.store,
        'fail',
        (await h.store.getRequest(a.id))!,
        'TARGET_REFUSED',
      );
      await h.pass();
      expect(h.sent()).toContain(`looker.accessFailed ${who(1)}`);
      expect(mail(h, 'accessFailed').text).not.toContain('TARGET_REFUSED');
    });

    it('mails no reason written by the system, and says the plugin closed it', async () => {
      const h = await setup();
      const r = await h.service.createRequest(who(1), ask(who(1)));
      await h.write(
        h.store,
        'reject',
        r,
        'TARGET_INACTIVE',
        'system:revalidation',
      );
      await h.pass();
      expect(JSON.stringify(h.send.mock.calls)).not.toContain(
        'TARGET_INACTIVE',
      );
      expect(mail(h, 'requestRejected').text).toContain('The plugin closed it');
    });

    it('keeps a reason on one line, without control characters', async () => {
      const h = await setup();
      const r = await h.service.createRequest(who(1), ask(who(1)));
      await h.write(
        h.store,
        'reject',
        r,
        `no\r\nBcc: x@example.com\u2028<b>${'y'.repeat(900)}`,
      );
      await h.pass();
      const m = mail(h, 'requestRejected');
      const reason = m.text.split('\n').find(l => l.startsWith('Reason:'))!;
      expect(reason).toContain('no Bcc: x@example.com <b>');
      expect(reason.length).toBeLessThan(520);
      expect(m.html).toBeUndefined();
    });

    it('forgets a message a month after it is done', async () => {
      const h = await setup();
      await h.service.createRequest(who(1), ask(who(1), VIEW));
      await h.pass();
      expect(await knex(LOOKER_TABLES.outbox)).toHaveLength(2);
      h.advance(31 * 86_400_000);
      await h.pass();
      expect(await knex(LOOKER_TABLES.outbox)).toHaveLength(0);
    });

    it('can turn each event off', async () => {
      const h = await setup({ events: { requestReceived: false } });
      const a = await h.service.createRequest(who(1), ask(who(1)));
      await h.service.approve(a.id, approver, {}, eligible);
      await h.pass();
      expect(h.sent()).toEqual([`looker.requestApproved ${who(1)}`]);
    });

    it('sends nothing in shadow mode, and does not keep it for later', async () => {
      const h = await setup({ shadowMode: true });
      await h.service.createRequest(who(1), ask(who(1)));
      await h.pass();
      expect(h.send).not.toHaveBeenCalled();
      expect(
        await h.store.dueNotices(new Date(START + 1e9).toISOString()),
      ).toEqual([]);
    });

    it('tries a failed delivery again, then gives up, without any address in the logs', async () => {
      const h = await setup();
      await h.service.createRequest(who(1), ask(who(1)));
      h.send.mockResolvedValue({ status: 'failed', provider: 'test' });
      await h.pass();
      await h.pass();
      expect(h.send).toHaveBeenCalledTimes(1);
      h.advance(6 * 60_000);
      await h.pass();
      expect(h.send).toHaveBeenCalledTimes(2);
      h.advance(8 * 86_400_000);
      h.send.mockRejectedValue(new Error(who(1)));
      await h.pass();
      h.advance(8 * 86_400_000);
      await h.pass();
      expect(h.send).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(h.logger.warn.mock.calls)).not.toContain('@');
    });

    it('sends nothing about an environment in shadow mode', async () => {
      const h = await setup({ envShadow: true });
      await h.service.createRequest(who(1), ask(who(1)));
      await h.pass();
      expect(h.send).not.toHaveBeenCalled();
    });

    it('sends once when two instances pass at the same time', async () => {
      const h = await setup();
      await h.service.createRequest(who(1), ask(who(1)));
      await Promise.all([h.pass(), h.pass()]);
      expect(h.send).toHaveBeenCalledTimes(1);
    });

    it('keeps nothing of a shadow or switched-off change to send later', async () => {
      for (const options of [
        { shadowMode: true },
        { envShadow: true },
        { events: { requestReceived: false } },
      ]) {
        const h = await setup(options);
        await h.service.createRequest(who(1), ask(who(1)));
        expect(await knex(LOOKER_TABLES.outbox)).toHaveLength(0);
      }
    });

    it('queues nothing about a removal, even one still to be written', async () => {
      const h = await setup();
      const r = await h.service.createRequest(who(1), ask(who(1)));
      await knex(LOOKER_TABLES.outbox).del();
      await h.write(h.store, 'create', {
        ...r,
        requestType: 'revoke',
        status: 'approved',
      });
      await h.write(h.store, 'fail', { ...r, requestType: 'revoke' });
      // The take-back of an access never given, and the offboarding of a departed account.
      const removed = {
        ...r,
        requestType: 'revoke' as const,
        status: 'revoked' as const,
        requesterEmail: approver,
      };
      await h.write(h.store, 'revoke', { ...removed, undoes: r.id });
      await h.write(h.store, 'revoke', {
        ...removed,
        requesterEmail: 'system:looker-sync',
      });
      expect(await knex(LOOKER_TABLES.outbox)).toHaveLength(0);
    });

    it('does not announce an approval of a request closed before it left', async () => {
      const h = await setup();
      const a = await h.service.createRequest(who(1), ask(who(1)));
      await h.service.approve(a.id, approver, {}, eligible);
      await knex(LOOKER_TABLES.requests)
        .where({ id: a.id })
        .update({ status: 'rejected' });
      await h.pass();
      expect(h.send).not.toHaveBeenCalled();
    });

    it('queues one message per event, request and person', async () => {
      const h = await setup();
      const r = await h.service.createRequest(who(1), ask(who(1)));
      await h.write(h.store, 'create', r);
      expect(await knex(LOOKER_TABLES.outbox)).toHaveLength(1);
    });

    it('shows a reason a person typed, whatever it looks like', async () => {
      const h = await setup();
      const b = await h.service.createRequest(who(1), ask(who(1)));
      await h.service.reject(b.id, approver, 'BUDGET', eligible);
      await h.pass();
      const { text } = mail(h, 'requestRejected');
      expect(text).toContain('Reason: BUDGET');
      expect(text).not.toContain('The plugin closed it');
    });

    it('says nothing about a seat removed before the mail left', async () => {
      const h = await setup();
      await h.service.createRequest(who(1), ask(who(1), VIEW));
      await h.service.createRequest(who(1), {
        requestType: 'revoke',
        groupId: VIEW,
        justification: 'Done',
      });
      await h.pass();
      expect(h.sent()).not.toContain(`looker.requestApproved ${who(1)}`);
    });

    it('tells once that the access is in place to whoever was told it was not', async () => {
      const h = await setup();
      const a = await h.service.createRequest(who(1), ask(who(1)));
      await h.service.approve(a.id, approver, {}, eligible);
      // The mail left while the group was not changed yet.
      await knex(LOOKER_TABLES.requests)
        .where({ id: a.id })
        .update({ status: 'approved' });
      const [seat] = await knex(LOOKER_TABLES.memberships);
      await knex(LOOKER_TABLES.memberships).del();
      await knex(LOOKER_TABLES.outbox).where({ event: 'accessInPlace' }).del();
      await h.pass();
      await knex(LOOKER_TABLES.requests)
        .where({ id: a.id })
        .update({ status: 'provisioned' });
      await knex(LOOKER_TABLES.memberships).insert(seat);
      // What the retry that changes the group tells.
      await h.write(h.store, 'provision', (await h.store.getRequest(a.id))!);
      h.advance(6 * 60_000);
      await h.pass();
      await h.pass();
      expect(h.sent()).toEqual([
        `looker.requestApproved ${who(1)}`,
        `looker.accessInPlace ${who(1)}`,
      ]);
      expect(mail(h, 'accessInPlace').text).toContain('The access is in place');
    });

    it('leaves it to an earlier message still to go, which will say it', async () => {
      const h = await setup();
      const r = await h.service.createRequest(who(1), ask(who(1), VIEW));
      await knex(LOOKER_TABLES.outbox).del();
      const row = (event: string) => ({
        event,
        requestId: r.id,
        recipient: who(1),
        vars: {},
        at: new Date(START).toISOString(),
      });
      await h.store.enqueueNotice(row('requestApproved'));
      await h.store.enqueueNotice(row('waitlistPlace'));
      await knex(LOOKER_TABLES.outbox)
        .where({ event: 'requestApproved' })
        .update({ next_attempt_at: new Date(START + 3_600_000) });
      await knex(LOOKER_TABLES.outbox)
        .where({ event: 'waitlistPlace' })
        .update({ done_at: new Date(START), outcome: 'sent_not_yet' });
      await h.store.enqueueNotice(row('accessInPlace'));
      await h.pass();
      expect(h.send).not.toHaveBeenCalled();
    });

    it('does not repeat it to whoever was already told it was in place', async () => {
      const h = await setup();
      await h.service.createRequest(who(1), ask(who(1), VIEW));
      await h.pass();
      h.advance(6 * 60_000);
      await h.pass();
      expect(h.sent()).toEqual([`looker.requestApproved ${who(1)}`]);
    });

    it('tells somebody removed by another, and nobody who left by themselves', async () => {
      const h = await setup();
      await h.service.createRequest(who(1), ask(who(1), VIEW));
      await h.pass();
      h.send.mockClear();
      await h.service.createRequest(
        approver,
        {
          requestType: 'revoke',
          groupId: VIEW,
          targetEmail: who(1),
          justification: 'x',
        },
        { isAdmin: true },
      );
      await h.pass();
      expect(h.sent()).toEqual([`looker.seatRemoved ${who(1)}`]);
      expect(mail(h, 'seatRemoved').text).not.toContain(approver);
    });

    const jobs = async (h: Awaited<ReturnType<typeof setup>>) =>
      (await h.store.listJobRuns()).filter(
        j => j.job === 'looker-notifications',
      );

    it('records, without an address, a request nobody could be told about', async () => {
      const h = await setup();
      const a = await h.service.createRequest(who(1), ask(who(1)));
      h.send.mockResolvedValue({
        status: 'skipped',
        provider: 'test',
        reason: 'no-recipient',
      });
      await h.pass();
      await h.pass();
      const runs = await jobs(h);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        outcome: 'failed',
        summary: {
          reason: 'unreached',
          messages: 1,
          requestsWithNoApproverTold: [a.id],
        },
      });
      expect(JSON.stringify(runs)).not.toContain('@');
      expect(JSON.stringify(h.logger.warn.mock.calls)).toContain(
        'reached nobody',
      );
      expect(JSON.stringify(h.logger.warn.mock.calls)).not.toContain('@');
    });

    it('does not call unheard a request of which one approver was told', async () => {
      const h = await setup();
      const a = await h.service.createRequest(who(1), ask(who(1)));
      await h.store.enqueueNotice({
        event: 'requestReceived',
        requestId: a.id,
        recipient: 'second@example.com',
        vars: {},
        at: new Date(START).toISOString(),
      });
      h.send.mockResolvedValueOnce({ status: 'sent', provider: 'test' });
      h.send.mockResolvedValue({
        status: 'skipped',
        provider: 'test',
        reason: 'no-recipient',
      });
      await h.pass();
      expect((await jobs(h))[0].summary).toMatchObject({
        messages: 1,
        requestsWithNoApproverTold: [],
      });
    });

    it('records a request for which there is nobody to ask', async () => {
      const h = await setup();
      const r = await h.service.createRequest(who(1), ask(who(1)));
      await knex(LOOKER_TABLES.outbox).del();
      // The only approver is the one asking.
      await h.write(h.store, 'create', { ...r, requesterEmail: approver });
      await h.pass();
      expect(h.send).not.toHaveBeenCalled();
      expect((await jobs(h))[0].summary).toMatchObject({
        messages: 1,
        requestsWithNoApproverTold: [r.id],
      });
    });

    const nobody = {
      status: 'skipped' as const,
      provider: 'test',
      reason: 'no-recipient' as const,
    };

    it('writes one failed run a day for a reason, kept up to date', async () => {
      const h = await setup();
      h.send.mockResolvedValue(nobody);
      const a = await h.service.createRequest(who(1), ask(who(1)));
      await h.pass();
      const b = await h.service.createRequest(who(2), ask(who(2)));
      await h.pass();
      expect(await jobs(h)).toHaveLength(1);
      expect((await jobs(h))[0].summary).toMatchObject({
        messages: 2,
        requestsWithNoApproverTold: [a.id, b.id],
      });
      await knex(LOOKER_TABLES.jobRuns).update({
        started_at: new Date(Date.now() - 25 * 3_600_000),
      });
      await h.service.createRequest(who(3), ask(who(3)));
      await h.pass();
      expect(await jobs(h)).toHaveLength(2);
    });

    it('says within the hour that the mail provider is down', async () => {
      const h = await setup();
      await h.service.createRequest(who(1), ask(who(1)));
      // Two people, so that it is not one address.
      await h.service.createRequest(who(2), ask(who(2), VIEW));
      h.send.mockResolvedValue({ status: 'failed', provider: 'test' });
      await h.pass();
      h.advance(6 * 60_000);
      await h.pass();
      expect(await jobs(h)).toEqual([]);
      h.advance(11 * 60_000);
      await h.pass();
      h.advance(21 * 60_000);
      await h.pass();
      const runs = await jobs(h);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        outcome: 'failed',
        summary: { reason: 'provider_down', messages: 2 },
      });
    });

    it('says to check the address when a single one keeps failing', async () => {
      const h = await setup();
      await h.service.createRequest(who(1), ask(who(1)));
      h.send.mockResolvedValue({ status: 'failed', provider: 'test' });
      for (const minutes of [0, 6, 11, 21]) {
        h.advance(minutes * 60_000);
        await h.pass();
      }
      const [run] = await jobs(h);
      expect(run.summary).toMatchObject({
        reason: 'address_failing',
        messages: 1,
        error:
          '1 e-mail(s) to one address cannot be delivered: check that address, then the mail provider',
      });
    });

    it('reads several failing messages to one address as that address', async () => {
      const h = await setup();
      await h.service.createRequest(who(1), ask(who(1)));
      await h.service.createRequest(who(2), ask(who(2)));
      h.send.mockResolvedValue({ status: 'failed', provider: 'test' });
      for (const minutes of [0, 6, 11, 21]) {
        h.advance(minutes * 60_000);
        await h.pass();
      }
      expect((await jobs(h))[0].summary).toMatchObject({
        reason: 'address_failing',
        messages: 2,
      });
    });

    it('reports a message given up at its first failure', async () => {
      const h = await setup();
      await h.service.createRequest(who(1), ask(who(1)));
      h.advance(8 * 86_400_000);
      h.send.mockResolvedValue({ status: 'failed', provider: 'test' });
      await h.pass();
      expect((await jobs(h))[0].summary).toMatchObject({
        reason: 'address_failing',
        messages: 1,
      });
    });

    it('tells a removal filed before its cause was kept from who filed it', async () => {
      const h = await setup();
      const r = await h.service.createRequest(who(1), ask(who(1)));
      await knex(LOOKER_TABLES.outbox).del();
      await h.write(h.store, 'revoke', {
        ...r,
        requestType: 'revoke',
        status: 'revoked',
        requesterEmail: approver,
      });
      expect(
        (await knex(LOOKER_TABLES.outbox)).map(n => [n.event, n.recipient]),
      ).toEqual([['seatRemoved', who(1)]]);
    });

    it.each([
      ['system:looker-activity', 'given to somebody else'],
      // A departed account has nobody to read.
      ['system:looker-sync', null],
      [approver, 'given to somebody else'],
    ])(
      'says replaced of a pending removal by %s that a replacement takes over',
      async (by, words) => {
        const h = await setup();
        await h.service.createRequest(who(1), ask(who(1), VIEW));
        await h.pass();
        h.send.mockClear();
        h.broken.on = true;
        await h.service.replace(
          approver,
          {
            groupId: VIEW,
            incomingUserEmail: who(2),
            outgoingUserEmail: who(1),
            reason: 'team change',
          },
          { isAdmin: true },
        );
        // The retries go oldest first: the replacement, then the removal filed while it waited.
        h.advance(1_000);
        await h.service.createRequest(
          by,
          {
            requestType: 'revoke',
            groupId: VIEW,
            targetEmail: who(1),
            justification: 'x',
          },
          { isAdmin: true },
        );
        h.broken.on = false;
        await h.service.retryApproved();
        await h.pass();
        const removed = h.send.mock.calls
          .map(([m]) => m)
          .filter(m => m.topic === 'looker.seatRemoved');
        expect(removed.map(m => m.text.includes(words ?? ''))).toEqual(
          words ? [true] : [],
        );
      },
    );

    it('lists the last runs of each job, whatever the others did', async () => {
      const h = await setup();
      await h.store.startJobRun('looker-sync', 'schedule');
      await new Promise(r => setTimeout(r, 5));
      for (let i = 0; i < 25; i += 1) {
        await h.store.startJobRun('looker-notifications', 'schedule');
      }
      const listed = (await h.store.listJobRuns()).map(j => j.job);
      expect(listed).toContain('looker-sync');
      expect(listed.filter(j => j === 'looker-notifications')).toHaveLength(20);
      expect(
        (await h.store.listJobRuns(5, 'looker-sync')).map(j => j.job),
      ).toEqual(['looker-sync']);
    });

    it('does not call unheard a request whose other approver is still to be told', async () => {
      const h = await setup();
      const a = await h.service.createRequest(who(1), ask(who(1)));
      await h.store.enqueueNotice({
        event: 'requestReceived',
        requestId: a.id,
        recipient: 'second@example.com',
        vars: {},
        at: new Date(START).toISOString(),
      });
      h.send.mockResolvedValueOnce(nobody);
      h.send.mockResolvedValue({ status: 'failed', provider: 'test' });
      await h.pass();
      expect(await h.store.requestsWaitingUnheard()).toEqual([]);
    });

    it('holds a late "in place" back only for a removal still to be written', async () => {
      const h = await setup();
      await h.service.createRequest(who(1), ask(who(1), VIEW));
      const [r] = await h.store.listRequests({});
      // Another request of the account, not a removal.
      await h.store.insertRequest({
        requestType: 'grant',
        requesterEmail: who(1),
        targetEmail: who(1),
        groupId: r.groupId,
        status: 'approved',
        createdAt: new Date(START).toISOString(),
      });
      await h.pass();
      expect(h.sent()).toContain(`looker.requestApproved ${who(1)}`);

      const other = await setup();
      await other.service.createRequest(who(1), ask(who(1), VIEW));
      other.broken.on = true;
      await other.service.createRequest(who(1), {
        requestType: 'revoke',
        groupId: VIEW,
        justification: 'Done',
      });
      await other.pass();
      expect(other.sent()).toEqual([]);
    });

    const CAUSES = [
      'replacement',
      'removal',
      'own',
      'departure',
      'inactivity',
    ] as const;
    const PATHS = ['at once', 'retried', 'by the sync'] as const;

    it.each(CAUSES.flatMap(c => PATHS.map(p => [c, p] as const)))(
      'tells the person removed by %s, written %s, once or not at all',
      async (cause, path) => {
        const h = await setup();
        await h.service.createRequest(who(1), ask(who(1), VIEW));
        await h.pass();
        h.send.mockClear();
        h.broken.on = path !== 'at once';
        if (cause === 'replacement') {
          await h.service.replace(
            approver,
            {
              groupId: VIEW,
              incomingUserEmail: who(2),
              outgoingUserEmail: who(1),
              reason: 'team change',
            },
            { isAdmin: true },
          );
        } else {
          const by = {
            removal: approver,
            own: who(1),
            departure: 'system:looker-sync',
            inactivity: 'system:looker-activity',
          }[cause];
          await h.service.createRequest(
            by,
            {
              requestType: 'revoke',
              groupId: VIEW,
              targetEmail: who(1),
              justification: 'x',
            },
            { isAdmin: true },
          );
        }
        if (path !== 'at once') {
          h.broken.on = false;
          await h.service.retryApproved(
            path === 'retried' ? 'system:retry' : 'system:looker-sync',
          );
        }
        await h.pass();
        await h.pass();
        expect(await h.store.getSeat(VIEW, who(1))).toBeUndefined();
        const removed = h.send.mock.calls
          .map(([m]) => m)
          .filter(m => m.topic === 'looker.seatRemoved');
        expect(removed.map(m => m.to.join())).toEqual(
          ['replacement', 'removal', 'inactivity'].includes(cause)
            ? [who(1)]
            : [],
        );
        expect(removed.map(m => m.text.includes('was not used'))).toEqual(
          removed.map(() => cause === 'inactivity'),
        );
        expect(
          removed.map(m => m.text.includes('given to somebody else')),
        ).toEqual(removed.map(() => cause === 'replacement'));
      },
    );

    it('records nothing when everybody was told', async () => {
      const h = await setup();
      await knex(LOOKER_TABLES.jobRuns).del();
      await h.service.createRequest(who(1), ask(who(1)));
      await h.pass();
      expect(await jobs(h)).toEqual([]);
    });

    it('keeps the messages of a request still open past a month', async () => {
      const h = await setup();
      await h.service.createRequest(who(1), ask(who(1)));
      await h.pass();
      h.advance(31 * 86_400_000);
      await h.pass();
      expect(await knex(LOOKER_TABLES.outbox)).toHaveLength(1);
    });

    it('tells a withdrawal, and nothing to the system', async () => {
      const h = await setup();
      const r = await h.service.createRequest(who(1), ask(who(1)));
      await knex(LOOKER_TABLES.outbox).del();
      await h.write(h.store, 'withdraw', {
        ...r,
        requesterEmail: 'system:someone',
      });
      await h.pass();
      expect(h.sent()).toEqual([`looker.requestWithdrawn ${who(1)}`]);
    });

    it.each([
      ['switched off', { events: { requestReceived: false } }],
      ['in shadow mode', { shadowMode: true }],
      ['of an environment now in shadow', { envShadow: true }],
    ])('does not send what was queued and is now %s', async (_n, options) => {
      const before = await setup();
      await before.service.createRequest(who(1), ask(who(1)));
      const after = await setup({ ...options, keep: true });
      await after.pass();
      expect(after.send).not.toHaveBeenCalled();
    });

    const EVENTS = [
      'requestReceived',
      'requestApproved',
      'waitlistPlace',
      'accessInPlace',
      'requestRejected',
      'requestWithdrawn',
      'accessFailed',
      'seatRemoved',
    ] as const;
    const LATER = {
      'still waiting': { status: 'pending_approval', seated: false },
      'waiting for a seat': { status: 'queued', seated: false },
      'not written yet': { status: 'approved', seated: false },
      'in place': { status: 'provisioned', seated: true },
      'removed or replaced since': { status: 'provisioned', seated: false },
      'being removed': { status: 'provisioned', seated: true, leaving: true },
      'approved, being removed': {
        status: 'approved',
        seated: false,
        leaving: true,
      },
      rejected: { status: 'rejected', seated: false },
      'rejected, then given again': { status: 'rejected', seated: true },
      withdrawn: { status: 'withdrawn', seated: false },
      failed: { status: 'failed', seated: false },
    } as const;
    /** What is said: `in` the access is there, `not` not yet, `said` something else, `-` nothing. */
    const TABLE: Record<(typeof EVENTS)[number], string> = {
      requestReceived: 'said - - - - - - - - - -',
      requestApproved: '- not not in - - - - - - -',
      waitlistPlace: '- - not in - - - - - - -',
      accessInPlace: '- - - in - - - - - - -',
      requestRejected: 'said said said said said said said said said said said',
      requestWithdrawn:
        'said said said said said said said said said said said',
      accessFailed: 'said said said said said said said said said said said',
      seatRemoved: 'said said said - said - said said - said said',
    };

    it.each(EVENTS)('says nothing false in a late %s', event => {
      const said = Object.values(LATER).map(facts => {
        const words = renderNotice(
          event,
          { about: 'x', requester: who(1), target: who(2) },
          { leaving: false, ...facts },
        );
        if (!words) return '-';
        if (words.text.includes('The access is in place')) return 'in';
        return words.text.includes('No access yet') ? 'not' : 'said';
      });
      expect(said.join(' ')).toBe(TABLE[event]);
    });

    it('queues nothing for a change that is not committed', async () => {
      const h = await setup();
      await expect(
        h.store.transaction(async tx => {
          await tx.enqueueNotice({
            event: 'requestReceived',
            requestId: '00000000-0000-4000-8000-000000000000',
            recipient: who(1),
            vars: {},
            at: new Date(START).toISOString(),
          });
          throw new Error('rolled back');
        }),
      ).rejects.toThrow('rolled back');
      await h.pass();
      expect(h.send).not.toHaveBeenCalled();
    });
  },
);
