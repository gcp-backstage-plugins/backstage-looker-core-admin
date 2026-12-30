export interface Config {
  /**
   * Configuration of looker-core-admin (spec §6, ADR 0003). The only configuration root of the plugin. Without this
   * section the plugin starts, logs one warning and serves only `GET /v1/health`.
   *
   * Merging config files: objects merge deeply; a list (`environments`, `managedGroups`, ...) from a later file
   * replaces the whole list of an earlier one, so define a list in one file only.
   */
  lookerCoreAdmin?: {
    /**
     * `native`: this backend runs the logic (default). `proxy`: the frontend and Scaffolder actions talk to an external
     * control plane through the same REST contract (ADR 0005, not implemented yet: refused at start).
     * @default "native"
     */
    mode?: 'native' | 'proxy';

    /**
     * Shadow mode (SUITE.md §5): when true, no external write happens (Cloud Identity membership changes,
     * reclamation); each skipped write is logged and audited as `shadow_skip`. Keep it true until the drift and idle
     * reports have been checked against reality.
     * @default true
     */
    shadowMode?: boolean;

    /**
     * Deprecated alias of `shadowMode`, kept for configurations written from the original specification (ADR 0003).
     * Setting both to different values is a configuration error.
     * @deprecated use shadowMode
     */
    dryRun?: boolean;

    /** Looker (Google Cloud core) instances, one per environment. */
    environments?: Array<{
      /** Opaque environment id used in URLs and records (for example `dev`, `prod`). Lowercase, unique. */
      id: string;
      /** Display name. */
      name?: string;
      /** Google Cloud project that holds the instance (IAM drift check). */
      gcpProjectId?: string;
      /** HTTPS origin of the instance (no path, query or credentials). Placeholder domains are refused in production. */
      lookerBaseUrl: string;
      /**
       * How users sign in to the instance. Required: only `google-oauth` is supported in v1, the method whose Google
       * Groups mirroring is documented; any other value (Workforce Identity Federation, SAML, OIDC) is refused at
       * start. Typed as a string so the plugin can explain the refusal.
       */
      authentication?: string;
      /** Per-environment shadow mode; overrides the global value only towards more safety when the global is true. */
      shadowMode?: boolean;
      /** Looker API 4.0 credentials of a read-only API user (spec §4.2, docs/iam-permissions.md). */
      lookerApi?: {
        /** API client id. Read it from an environment variable: `${LOOKER_<ENV>_API_CLIENT_ID}`. */
        clientId: string;
        /**
         * API client secret. Read it from an environment variable.
         * @visibility secret
         */
        clientSecret: string;
      };
    }>;

    /**
     * Licence tiers, keyed by tier id. The official Looker (Google Cloud core) user types are `developer`,
     * `standard` and `viewer` (ADR 0002); other ids are allowed for adopter-specific tiers.
     */
    tiers?: {
      [tierId: string]: {
        /** Display name. */
        displayName?: string;
        /**
         * Looker licence tier this tier is counted and priced as. Defaults to the tier id for `developer`, `standard`
         * and `viewer`; required for any other tier id (ADR 0002).
         */
        licenceTier?: 'developer' | 'standard' | 'viewer';
        /** Monthly unit cost used for cost estimates only (FinOps chargeback); no currency conversion. */
        monthlyUnitCost?: number;
        /** Optional global seat cap of the tier, across all managed groups. */
        globalSeatCap?: number;
        /**
         * Whether a grant of this tier needs an approver even when the group is pre-approved. Default: true for the
         * Developer licence tier, false otherwise.
         */
        requireApproval?: boolean;
        /**
         * Whether the group manager may approve requests of this tier, in addition to the default approvers.
         * Default: false for the Developer licence tier, true otherwise. A requester never approves their own request.
         */
        managerCanApprove?: boolean;
        /** Notice-before-reclaim policy (spec §4.3). Absent: no inactivity reclamation for this tier. */
        inactivityPolicy?: {
          /** Days after provisioning during which a user is never warned. */
          graceDays?: number;
          /** Idle days before the first reminder. */
          warn1Days: number;
          /** Idle days before the final warning (user and group manager). */
          warn2Days: number;
          /** Idle days before reclamation. */
          reclaimDays: number;
        };
      };
    };

    /** Approval policy and registry of managed groups. */
    governance?: {
      /**
       * Business approvers used when a request needs approval. Every e-mail of this section (approvers, `groupEmail`,
       * `managerEmail`) has the suite's format (gcp-core `isValidEmail`) without a quote, the addresses gcp-core's
       * Cloud Identity client accepts; any other value stops the start.
       */
      defaultApprovers?: string[];
      /** Domains whose requests are pre-approved for tiers that allow it. */
      preApprovedDomains?: string[];
      /**
       * E-mail domains of the accounts that may receive a seat (exact match, e.g. `example.com`). Empty or absent:
       * any domain; the directory check (active account) applies in every case.
       */
      allowedUserEmailDomains?: string[];
      /** Minimum length of a request justification (spec §4.1: mandatory). Default 1, at most 2000. */
      minJustificationLength?: number;
      /**
       * Days an approved grant may stay without the directory confirming its account, before it is rejected as
       * `TARGET_UNCONFIRMED`; 0 = no limit. Default 7.
       * @visibility backend
       */
      approvedGrantMaxAge?: number;
      /** Role-scoped Google Groups managed by the plugin. */
      managedGroups?: Array<{
        env: string;
        domain: string;
        costCenter?: string;
        catalogEntityRef?: string;
        roleTier: string;
        groupEmail: string;
        managerEmail?: string;
        preApproved?: boolean;
        seatCap?: number;
      }>;
    };

    /**
     * Licence tier of a Looker role by its name (case-insensitive), for a read-only API user that cannot read role
     * permission sets. Raises the tier the permissions give, never lowers it.
     */
    roleTierFallback?: {
      [roleName: string]: 'developer' | 'standard' | 'viewer';
    };

    /** What the scheduled sync may do beyond reading. */
    sync?: {
      /**
       * Remove a seat holder the directory reports as inactive, through the shadow write boundary. Default true.
       * @visibility backend
       */
      offboardDeparted?: boolean;
      /**
       * A run that would remove more than this share of all seats (at least one seat) removes nothing. Default 0.1.
       * @visibility backend
       */
      maxRemovalShare?: number;
      /** Days without a good read after which a seat's figures are said old. Default 2. */
      maxReadAgeDays?: number;
      /**
       * Days a group member may stay without ever signing in before it is reported. Default 14.
       * @visibility backend
       */
      orphanGraceDays?: number;
    };

    /**
     * The currency of the unit costs, said after the amounts (for example `EUR`). Nothing is converted.
     * @visibility backend
     */
    currency?: string;

    /** Which events are told by e-mail, through `gcpCore.notifications`; all by default. */
    notifications?: {
      events?: {
        /** @visibility backend */
        requestReceived?: boolean;
        /** @visibility backend */
        requestApproved?: boolean;
        /** @visibility backend */
        requestRejected?: boolean;
        /** @visibility backend */
        waitlistPlace?: boolean;
        /** @visibility backend */
        requestWithdrawn?: boolean;
        /** @visibility backend */
        accessFailed?: boolean;
        /** @visibility backend */
        accessInPlace?: boolean;
        /** @visibility backend */
        seatRemoved?: boolean;
      };
    };

    /**
     * Notices, then removal, of seats nobody uses, by each tier's `inactivityPolicy`. Off by default. A removal needs
     * a final notice really delivered (`gcpCore.notifications`), an activity read recently and no shadow mode.
     */
    inactivity?: {
      /** @visibility backend */
      enabled?: boolean;
      /**
       * The job only says who would be warned and removed, and records nothing. Default true: `enabled` alone removes
       * nobody.
       * @visibility backend
       */
      shadowMode?: boolean;
      /**
       * A run removes at most this share of the seats (at least one), the longest idle first; the others are told a
       * later date and the run is recorded as failed. Default 0.1.
       * @visibility backend
       */
      maxReclaimShare?: number;
      /** Accounts never warned nor removed. */
      exceptions?: string[];
      /**
       * Also warn and remove who was never seen signing in nor querying, counted from the day the seat was given.
       * Default true.
       * @visibility backend
       */
      reclaimNeverSignedIn?: boolean;
    };

    /**
     * Days the runs of the jobs are kept: their summaries may name people. The last run of each job stays, without
     * the names. Default 90.
     * @visibility backend
     */
    jobRunRetentionDays?: number;

    /** Schedules of the lifecycle jobs (cron, UTC). */
    schedule?: {
      /** @default "0 *\/3 * * *" */
      syncCron?: string;
      /** @default "0 6 * * *" */
      activityCron?: string;
    };

    /** External dependencies: real or simulated (SUITE.md §5, simulators). */
    providers?: {
      cloudIdentity?: {
        /** `google` (through gcp-core) or `simulated`. `mock` is accepted as an alias of `simulated`. */
        mode?: 'google' | 'simulated' | 'mock';
      };
      lookerApi?: {
        /** `live` or `simulated`. `mock` is accepted as an alias of `simulated`. */
        mode?: 'live' | 'simulated' | 'mock';
        /**
         * The `system__activity` query of the activity job. Defaults to the simulator's names; required with `live`,
         * since the Explore and field names of a real instance are not documented.
         */
        activityQuery?: {
          view?: string;
          fields?: {
            email?: string;
            lastLoginAt?: string;
            lastQueryAt?: string;
            queries30d?: string;
            /** The date of a query (History "Created Date"), filtered for `queries30d`. */
            queryDate?: string;
          };
        };
      };
      directory?: {
        /** `catalog`, `gcp-core` (DirectoryProvider of gcp-core) or `simulated` (refused with shadowMode off). */
        mode?: 'catalog' | 'gcp-core' | 'simulated' | 'mock';
      };
    };
  };
}
