import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import {
  DEFAULT_ACTIVITY_QUERY,
  readLookerCoreAdminConfig,
} from './readConfig';

function base(): Record<string, any> {
  return {
    environments: [
      {
        id: 'env-a',
        name: 'Env A',
        gcpProjectId: '<gcp-project-id>',
        lookerBaseUrl: 'https://looker-a.example.test',
        authentication: 'google-oauth',
        lookerApi: { clientId: 'client-id', clientSecret: 's3cr3t-value' },
      },
    ],
    tiers: {
      viewer: {
        monthlyUnitCost: 30,
        inactivityPolicy: {
          graceDays: 14,
          warn1Days: 30,
          warn2Days: 45,
          reclaimDays: 60,
        },
      },
      developer: { monthlyUnitCost: 125, requireApproval: true },
    },
    governance: {
      defaultApprovers: ['Approver@Example.com'],
      preApprovedDomains: ['domain-alpha'],
      managedGroups: [
        {
          env: 'env-a',
          domain: 'domain-alpha',
          roleTier: 'viewer',
          groupEmail: 'looker-alpha-viewers@example.com',
          seatCap: 10,
        },
      ],
    },
  };
}

/** Providers that can write for real: required when an environment leaves shadow mode. */
const live = {
  cloudIdentity: { mode: 'google' },
  directory: { mode: 'gcp-core' },
};

const read = (raw: unknown, production = false) =>
  readLookerCoreAdminConfig(raw, { production });
const paths = (raw: unknown, production = false) => {
  const r = read(raw, production);
  return r.configured ? r.issues.map(i => i.path) : [];
};

describe('readLookerCoreAdminConfig', () => {
  it('reports a missing section as not configured', () => {
    expect(read(undefined)).toEqual({ configured: false });
  });

  it('reads a valid section with its defaults', () => {
    const r = read(base());
    expect(r.configured && r.issues).toEqual([]);
    if (!r.configured || !r.config) throw new Error('expected a config');
    expect(r.config.mode).toBe('native');
    expect(r.config.shadowMode).toBe(true);
    expect(r.config.environments[0].shadowMode).toBe(true);
    expect(r.config.schedule).toEqual({
      syncCron: '0 */3 * * *',
      activityCron: '0 6 * * *',
    });
    expect(r.config.providers).toEqual({
      cloudIdentity: 'simulated',
      lookerApi: 'simulated',
      directory: 'simulated',
    });
    expect(r.config.tiers.viewer).toMatchObject({
      id: 'viewer',
      licenceTier: 'viewer',
      requireApproval: false,
      displayName: 'viewer',
    });
    expect(r.config.governance.defaultApprovers).toEqual([
      'approver@example.com',
    ]);
    expect(r.config.governance.managedGroups[0]).toEqual({
      id: 'env-a:looker-alpha-viewers@example.com',
      env: 'env-a',
      domain: 'domain-alpha',
      roleTier: 'viewer',
      groupEmail: 'looker-alpha-viewers@example.com',
      preApproved: false,
      seatCap: 10,
      active: true,
    });
  });

  it('reads dryRun as a deprecated alias of shadowMode', () => {
    const r = read({ ...base(), dryRun: false, providers: live });
    expect(r.configured && r.config?.shadowMode).toBe(false);
    expect(r.configured && r.warnings.join()).toContain(
      'lookerCoreAdmin.dryRun is deprecated',
    );
  });

  it('refuses shadowMode and dryRun set to different values', () => {
    expect(paths({ ...base(), shadowMode: true, dryRun: false })).toEqual([
      'lookerCoreAdmin.dryRun',
    ]);
  });

  it('accepts mock as an alias of simulated', () => {
    const r = read({
      ...base(),
      providers: {
        lookerApi: { mode: 'mock' },
        cloudIdentity: { mode: 'google' },
      },
    });
    expect(r.configured && r.config?.providers).toEqual({
      cloudIdentity: 'google',
      lookerApi: 'simulated',
      directory: 'simulated',
    });
  });

  it('keeps an environment in shadow mode when the global mode is on, and lets it add safety otherwise', () => {
    const on = base();
    on.environments[0].shadowMode = false;
    const r1 = read(on);
    expect(r1.configured && r1.config?.environments[0].shadowMode).toBe(true);
    expect(r1.configured && r1.warnings.join()).toContain(
      'lookerCoreAdmin.environments[0].shadowMode',
    );
    const off: Record<string, any> = { ...base(), shadowMode: false };
    off.environments[0].shadowMode = true;
    const r2 = read(off);
    expect(r2.configured && r2.config?.environments[0].shadowMode).toBe(true);
  });

  it('refuses live writes on a simulated Cloud Identity client, whichever environment writes', () => {
    expect(
      paths({
        ...base(),
        shadowMode: false,
        providers: { directory: { mode: 'gcp-core' } },
      }),
    ).toEqual(['lookerCoreAdmin.providers.cloudIdentity.mode']);
    const oneEnv = base();
    oneEnv.environments[0].shadowMode = false;
    expect(
      paths({
        ...oneEnv,
        shadowMode: false,
        providers: { directory: { mode: 'gcp-core' } },
      }),
    ).toEqual(['lookerCoreAdmin.providers.cloudIdentity.mode']);
    expect(paths({ ...base(), shadowMode: false, providers: live })).toEqual(
      [],
    );
    // Shadow mode on: simulators are fine (demo).
    expect(paths({ ...base(), shadowMode: true })).toEqual([]);
  });

  it.each([true, false])(
    'refuses live writes with a simulated directory in every environment, as the simulated client (production %p)',
    production => {
      const raw: Record<string, any> = {
        ...base(),
        shadowMode: false,
        providers: { cloudIdentity: { mode: 'google' } },
      };
      raw.environments[0].lookerBaseUrl = 'https://looker-a.corp.test';
      expect(paths(raw, production)).toEqual([
        'lookerCoreAdmin.providers.directory.mode',
      ]);
      raw.providers.directory = { mode: 'gcp-core' };
      expect(paths(raw, production)).toEqual([]);
    },
  );

  it('reads the allowed user e-mail domains, lowercased, any domain by default', () => {
    const r = read(base());
    expect(
      r.configured && r.config?.governance.allowedUserEmailDomains,
    ).toEqual([]);
    const raw = base();
    raw.governance.allowedUserEmailDomains = ['Example.COM', 'example.org'];
    const r2 = read(raw);
    expect(
      r2.configured && r2.config?.governance.allowedUserEmailDomains,
    ).toEqual(['example.com', 'example.org']);
    raw.governance.allowedUserEmailDomains = [
      '@example.com',
      'https://example.com',
    ];
    expect(paths(raw)).toEqual([
      'lookerCoreAdmin.governance.allowedUserEmailDomains[0]',
      'lookerCoreAdmin.governance.allowedUserEmailDomains[1]',
    ]);
  });

  it('accepts only Google OAuth instances, and requires the adopter to say so (#33)', () => {
    const r = read(base());
    expect(r.configured && r.config?.environments[0].authentication).toBe(
      'google-oauth',
    );
    const missing = base();
    delete missing.environments[0].authentication;
    expect(paths(missing)).toEqual([
      'lookerCoreAdmin.environments[0].authentication',
    ]);
    for (const other of ['workforce-identity', 'saml', 'oidc']) {
      const raw = base();
      raw.environments[0].authentication = other;
      const res = read(raw);
      expect(res.configured && res.issues).toEqual([
        {
          path: 'lookerCoreAdmin.environments[0].authentication',
          message: expect.stringContaining('only google-oauth'),
        },
      ]);
    }
  });

  it('reads the roleName -> licence tier fallback, keyed by lowercased role name (#31)', () => {
    expect(read(base()).configured && read(base())).toMatchObject({
      config: { roleTierFallback: {} },
    });
    const raw = base();
    raw.roleTierFallback = { 'BI Analysts': 'standard', Builders: 'developer' };
    expect(read(raw)).toMatchObject({
      config: {
        roleTierFallback: { 'bi analysts': 'standard', builders: 'developer' },
      },
    });
    raw.roleTierFallback = { Builders: 'admin' };
    expect(paths(raw)).toEqual(['lookerCoreAdmin.roleTierFallback.Builders']);
  });

  it('reads the System Activity query from a constant, each name overridable (#32)', () => {
    const r = read(base());
    expect(r.configured && r.config?.activityQuery).toEqual(
      DEFAULT_ACTIVITY_QUERY,
    );
    const raw = base();
    raw.providers = {
      lookerApi: {
        activityQuery: { view: 'user', fields: { email: 'user.email' } },
      },
    };
    expect(read(raw)).toMatchObject({
      config: {
        activityQuery: {
          view: 'user',
          fields: { ...DEFAULT_ACTIVITY_QUERY.fields, email: 'user.email' },
        },
      },
    });
  });

  it('refuses a live Looker API on the default (simulator) activity names (#32)', () => {
    const raw = base();
    raw.providers = { lookerApi: { mode: 'live' } };
    expect(paths(raw)).toEqual([
      'lookerCoreAdmin.providers.lookerApi.activityQuery',
    ]);
    raw.providers.lookerApi.activityQuery = {
      view: 'user',
      fields: {
        email: 'user.email',
        lastLoginAt: 'f.last_login',
        lastQueryAt: 'f.last_query',
        queries30d: 'f.queries_30d',
      },
    };
    expect(paths(raw)).toEqual([]);
  });

  it('refuses the proxy mode until it ships (ADR 0005)', () => {
    expect(paths({ ...base(), mode: 'proxy' })).toEqual([
      'lookerCoreAdmin.mode',
    ]);
  });

  it.each([
    [
      'duplicate environment id',
      (c: any) => c.environments.push({ ...c.environments[0] }),
      'lookerCoreAdmin.environments[1].id',
    ],
    [
      'environment id not lowercase',
      (c: any) => {
        c.environments[0].id = 'Env A';
        c.governance.managedGroups = [];
      },
      'lookerCoreAdmin.environments[0].id',
    ],
    [
      'plain http URL',
      (c: any) => {
        c.environments[0].lookerBaseUrl = 'http://looker-a.example.test';
      },
      'lookerCoreAdmin.environments[0].lookerBaseUrl',
    ],
    [
      'group in an unknown environment',
      (c: any) => {
        c.governance.managedGroups[0].env = 'env-z';
      },
      'lookerCoreAdmin.governance.managedGroups[0].env',
    ],
    [
      'group with an unknown tier',
      (c: any) => {
        c.governance.managedGroups[0].roleTier = 'gold';
      },
      'lookerCoreAdmin.governance.managedGroups[0].roleTier',
    ],
    [
      'group e-mail not an e-mail',
      (c: any) => {
        c.governance.managedGroups[0].groupEmail = 'not-an-email';
      },
      'lookerCoreAdmin.governance.managedGroups[0].groupEmail',
    ],
    [
      'group e-mail outside the suite format (gcp-core isValidEmail)',
      (c: any) => {
        c.governance.managedGroups[0].groupEmail =
          'looker-viewers-@example.com';
      },
      'lookerCoreAdmin.governance.managedGroups[0].groupEmail',
    ],
    [
      'group e-mail with a quote, which gcp-core Cloud Identity refuses',
      (c: any) => {
        c.governance.managedGroups[0].groupEmail = "o'looker@example.com";
      },
      'lookerCoreAdmin.governance.managedGroups[0].groupEmail',
    ],
    [
      'manager e-mail outside the suite format',
      (c: any) => {
        c.governance.managedGroups[0].managerEmail = '+manager@example.com';
      },
      'lookerCoreAdmin.governance.managedGroups[0].managerEmail',
    ],
    [
      'default approver outside the suite format',
      (c: any) => {
        c.governance.defaultApprovers = [`${'a'.repeat(65)}@example.com`];
      },
      'lookerCoreAdmin.governance.defaultApprovers[0]',
    ],
    [
      'duplicate managed group',
      (c: any) =>
        c.governance.managedGroups.push({ ...c.governance.managedGroups[0] }),
      'lookerCoreAdmin.governance.managedGroups[1].groupEmail',
    ],
    [
      'adopter tier without licenceTier',
      (c: any) => {
        c.tiers.conversational_analytics = { monthlyUnitCost: 20 };
      },
      'lookerCoreAdmin.tiers.conversational_analytics.licenceTier',
    ],
    [
      'inactivity thresholds out of order',
      (c: any) => {
        c.tiers.viewer.inactivityPolicy.warn2Days = 20;
      },
      'lookerCoreAdmin.tiers.viewer.inactivityPolicy',
    ],
    [
      'negative seat cap',
      (c: any) => {
        c.governance.managedGroups[0].seatCap = -1;
      },
      'lookerCoreAdmin.governance.managedGroups[0].seatCap',
    ],
    [
      'unknown key',
      (c: any) => {
        c.lookerBaseURL = 'x';
      },
      'lookerCoreAdmin',
    ],
  ])('reports %s by key', (_name, mutate, expected) => {
    const c = base();
    mutate(c);
    expect(paths(c)).toContain(expected);
  });

  it('accepts an adopter tier mapped to a licence tier', () => {
    const c = base();
    c.tiers.conversational_analytics = { licenceTier: 'viewer' };
    const r = read(c);
    expect(
      r.configured && r.config?.tiers.conversational_analytics.licenceTier,
    ).toBe('viewer');
  });

  it('refuses placeholder domains in production only', () => {
    const c = base();
    c.environments[0].lookerBaseUrl = 'https://looker.example.com';
    expect(paths(c, false)).toEqual([]);
    expect(paths(c, true)).toEqual([
      'lookerCoreAdmin.environments[0].lookerBaseUrl',
    ]);
  });

  it('never puts a value in an issue message, even a secret in a wrongly typed field', () => {
    const c = base();
    c.environments[0].lookerApi.clientSecret = ['s3cr3t-value'];
    c.environments[0].lookerBaseUrl = 'ftp://s3cr3t-host';
    const r = read(c);
    const text = r.configured ? JSON.stringify(r.issues) : '';
    expect(text).toContain(
      'lookerCoreAdmin.environments[0].lookerApi.clientSecret',
    );
    expect(text).not.toContain('s3cr3t');
  });

  it('requires at least one environment', () => {
    expect(paths({})).toEqual(['lookerCoreAdmin.environments']);
    expect(paths({ ...base(), environments: [] })).toContain(
      'lookerCoreAdmin.environments',
    );
  });

  it('requires API credentials on every environment when the Looker API is live', () => {
    const c = base();
    delete c.environments[0].lookerApi;
    expect(paths(c)).toEqual([]);
    expect(
      paths({ ...c, providers: { lookerApi: { mode: 'live' } } }),
    ).toContain('lookerCoreAdmin.environments[0].lookerApi');
  });

  it.each([
    ['credentials', 'https://user:pw@looker-a.example.test'],
    ['a path', 'https://looker-a.example.test/some/path'],
    ['a query', 'https://looker-a.example.test/?x=1'],
    ['a fragment', 'https://looker-a.example.test/#x'],
  ])('refuses a Looker URL with %s', (_name, url) => {
    const c = base();
    c.environments[0].lookerBaseUrl = url;
    expect(paths(c)).toEqual(['lookerCoreAdmin.environments[0].lookerBaseUrl']);
  });

  it('defaults the Developer licence tier to approval required and no manager approval', () => {
    const r = read({
      ...base(),
      tiers: {
        developer: {},
        viewer: {},
        analysts: { licenceTier: 'developer' },
      },
      governance: { managedGroups: [] },
    });
    if (!r.configured || !r.config) throw new Error('expected a config');
    const t = r.config.tiers;
    expect([
      t.developer.requireApproval,
      t.developer.managerCanApprove,
    ]).toEqual([true, false]);
    expect([t.analysts.requireApproval, t.analysts.managerCanApprove]).toEqual([
      true,
      false,
    ]);
    expect([t.viewer.requireApproval, t.viewer.managerCanApprove]).toEqual([
      false,
      true,
    ]);
  });

  it('reads the minimum justification length, mandatory (1) by default', () => {
    const r1 = read(base());
    expect(r1.configured && r1.config?.governance.minJustificationLength).toBe(
      1,
    );
    const c = base();
    c.governance.minJustificationLength = 20;
    const r2 = read(c);
    expect(r2.configured && r2.config?.governance.minJustificationLength).toBe(
      20,
    );
    c.governance.minJustificationLength = 0;
    expect(paths(c)).toEqual([
      'lookerCoreAdmin.governance.minJustificationLength',
    ]);
  });

  it('reads the maximum age of an approved grant, 7 days by default, 0 for never', () => {
    const value = (c: any) => {
      const r = read(c);
      return r.configured && r.config?.governance.approvedGrantMaxAge;
    };
    expect(value(base())).toBe(7);
    const c = base();
    c.governance.approvedGrantMaxAge = '0';
    expect(value(c)).toBe(0);
    c.governance.approvedGrantMaxAge = -1;
    expect(paths(c)).toEqual([
      'lookerCoreAdmin.governance.approvedGrantMaxAge',
    ]);
  });

  describe('values substituted from environment variables (strings)', () => {
    // Numbers are offsets from `num` so that the inactivity thresholds stay ordered when `num` is valid.
    const withStrings = (v: { flag: string; num: string }) => {
      const plus = (n: number) =>
        /^\d+$/.test(v.num) ? String(Number(v.num) + n) : v.num;
      const raw = base();
      raw.shadowMode = v.flag;
      raw.environments[0].shadowMode = v.flag;
      raw.tiers.viewer.requireApproval = v.flag;
      raw.tiers.viewer.managerCanApprove = v.flag;
      raw.tiers.viewer.monthlyUnitCost = v.num;
      raw.tiers.viewer.globalSeatCap = v.num;
      raw.tiers.viewer.inactivityPolicy = {
        graceDays: v.num,
        warn1Days: plus(1),
        warn2Days: plus(2),
        reclaimDays: plus(3),
      };
      raw.governance.minJustificationLength = v.num;
      raw.governance.managedGroups[0].preApproved = v.flag;
      raw.governance.managedGroups[0].seatCap = v.num;
      raw.providers = live;
      return raw;
    };

    it.each([
      ['true', true],
      ['false', false],
      // The suite helper (gcp-core configBoolean) trims and ignores case.
      [' TRUE ', true],
      ['False', false],
    ])(
      'reads the exact string %p of every boolean key and numeric strings of every number key',
      (flag, value) => {
        const r = read(withStrings({ flag, num: '5' }));
        expect(r.configured && r.issues).toEqual([]);
        if (!r.configured || !r.config) throw new Error('expected a config');
        const c = r.config;
        expect(c.shadowMode).toBe(value);
        expect(c.environments[0].shadowMode).toBe(value);
        expect([
          c.tiers.viewer.requireApproval,
          c.tiers.viewer.managerCanApprove,
        ]).toEqual([value, value]);
        expect(c.governance.managedGroups[0].preApproved).toBe(value);
        expect([
          c.tiers.viewer.monthlyUnitCost,
          c.tiers.viewer.globalSeatCap,
          c.tiers.viewer.inactivityPolicy?.graceDays,
          c.tiers.viewer.inactivityPolicy?.reclaimDays,
          c.governance.minJustificationLength,
          c.governance.managedGroups[0].seatCap,
        ]).toEqual([5, 5, 5, 8, 5, 5]);
      },
    );

    it('reads dryRun as a string too', () => {
      const r = read({ ...base(), dryRun: 'false', providers: live });
      expect(r.configured && r.config?.shadowMode).toBe(false);
    });

    it.each(['yes', '1', '', 'off', '${LOOKER_SHADOW}', 'truee'])(
      'refuses the boolean string %p at start rather than defaulting (fails closed)',
      flag => {
        const raw = withStrings({ flag, num: '5' });
        expect(paths(raw)).toEqual([
          'lookerCoreAdmin.shadowMode',
          'lookerCoreAdmin.environments[0].shadowMode',
          'lookerCoreAdmin.tiers.viewer.requireApproval',
          'lookerCoreAdmin.tiers.viewer.managerCanApprove',
          'lookerCoreAdmin.governance.managedGroups[0].preApproved',
        ]);
        expect(
          read(raw).configured && (read(raw) as any).config,
        ).toBeUndefined();
      },
    );

    it.each(['five', '', '0x10', '1e3', 'NaN', '-', '${SEAT_CAP}'])(
      'refuses the number string %p',
      num => {
        expect(paths(withStrings({ flag: 'true', num }))).toEqual([
          'lookerCoreAdmin.tiers.viewer.monthlyUnitCost',
          'lookerCoreAdmin.tiers.viewer.globalSeatCap',
          'lookerCoreAdmin.tiers.viewer.inactivityPolicy.graceDays',
          'lookerCoreAdmin.tiers.viewer.inactivityPolicy.warn1Days',
          'lookerCoreAdmin.tiers.viewer.inactivityPolicy.warn2Days',
          'lookerCoreAdmin.tiers.viewer.inactivityPolicy.reclaimDays',
          'lookerCoreAdmin.governance.minJustificationLength',
          'lookerCoreAdmin.governance.managedGroups[0].seatCap',
        ]);
      },
    );

    it('still checks the range of a numeric string', () => {
      const raw = base();
      raw.governance.managedGroups[0].seatCap = '-1';
      raw.tiers.viewer.monthlyUnitCost = '12.5';
      raw.tiers.viewer.globalSeatCap = '2.5';
      expect(paths(raw)).toEqual([
        'lookerCoreAdmin.tiers.viewer.globalSeatCap',
        'lookerCoreAdmin.governance.managedGroups[0].seatCap',
      ]);
    });

    it('still requires the inactivity thresholds (no default from the strict number helper)', () => {
      const raw = base();
      delete raw.tiers.viewer.inactivityPolicy.warn1Days;
      expect(paths(raw)).toEqual([
        'lookerCoreAdmin.tiers.viewer.inactivityPolicy.warn1Days',
      ]);
    });

    it('keeps shadow mode on when it is absent (safe default)', () => {
      const r = read(base());
      expect(r.configured && r.config?.shadowMode).toBe(true);
    });
  });

  it('accepts the annotated example of templates/ once its placeholders are filled', () => {
    const file = path.resolve(
      __dirname,
      '../../../../templates/app-config.example.yaml',
    );
    const filled = fs
      .readFileSync(file, 'utf8')
      .replace(/<env-id>/g, 'env-a')
      .replace(/<([a-z-]+)-email>/g, '$1@example.com')
      .replace(/<user-email-domain>/g, 'example.com')
      .replace(/<[^>\n]+>/g, 'placeholder')
      .replace(/\$\{[A-Z_]+\}/g, 'from-env');
    const r = read(parse(filled).lookerCoreAdmin);
    expect(r.configured && r.issues).toEqual([]);
  });
});

describe('lookerCoreAdmin.inactivity (#21)', () => {
  const parsed = (extra: object) =>
    readLookerCoreAdminConfig(
      {
        environments: [
          {
            id: 'a',
            name: 'A',
            lookerBaseUrl: 'https://a.example.test',
            authentication: 'google-oauth',
          },
        ],
        governance: { defaultApprovers: ['approver@example.com'] },
        ...extra,
      },
      { production: false },
    );
  const tiers = (reclaimDays: number) => ({
    viewer: {
      inactivityPolicy: { warn1Days: 30, warn2Days: 45, reclaimDays },
    },
  });

  it('is off, with nobody excepted and the never seen left alone', () => {
    expect((parsed({}) as any).config.inactivity).toEqual({
      enabled: false,
      shadowMode: true,
      maxReclaimShare: 0.1,
      exceptions: [],
      reclaimNeverSignedIn: false,
    });
  });

  it('stays in its own shadow mode when only switched on: leaving it is a second switch', () => {
    const mode = (inactivity: object) =>
      (parsed({ inactivity }) as any).config.inactivity.shadowMode;
    expect([mode({ enabled: true }), mode({ shadowMode: false })]).toEqual([
      true,
      false,
    ]);
  });

  it('keeps the job runs, which may name people, 90 days unless told otherwise', () => {
    const days = (extra: object) =>
      (parsed(extra) as any).config.jobRunRetentionDays;
    expect([days({}), days({ jobRunRetentionDays: 7 })]).toEqual([90, 7]);
    expect(parsed({ jobRunRetentionDays: 0 })).not.toHaveProperty('config');
  });

  it('refuses a delay longer than the queries Looker keeps, once switched on', () => {
    const on = (reclaimDays: number, enabled = true) =>
      JSON.stringify(
        parsed({ tiers: tiers(reclaimDays), inactivity: { enabled } }),
      ).includes('at most 90');
    expect([on(91), on(90), on(91, false)]).toEqual([true, false, false]);
  });

  it('refuses a mistyped exception, naming its place', () => {
    const r = parsed({
      inactivity: { exceptions: ['user-001@example.com', 'user-002'] },
    });
    expect(JSON.stringify(r)).toContain('inactivity.exceptions[1]');
    expect(JSON.stringify(r)).not.toContain('user-002');
  });
});
