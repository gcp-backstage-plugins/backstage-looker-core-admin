/**
 * REST client of the backend (`/api/looker-core-admin/v1`), through the discovery and the authenticated fetch of the
 * host app, typed by the contracts of `-common`. Errors carry the code of the error envelope
 * `{ error: { code, message } }`, `HTTP_<status>` without one, `NETWORK` without an answer, or `INVALID_ANSWER` for
 * a success that cannot be read. No address and no token is ever put in a URL.
 */
import {
  createApiRef,
  type DiscoveryApi,
  type FetchApi,
} from '@backstage/core-plugin-api';
import {
  accessRequestSchema,
  adoptionStartedSchema,
  adoptionStateSchema,
  adoptionUndoResponseSchema,
  auditResponseSchema,
  driftResponseSchema,
  jobRunSchema,
  jobRunsResponseSchema,
  reportingSummaryResponseSchema,
  requestsResponseSchema,
  syncResponseSchema,
  teamSeatsResponseSchema,
  type JobRunDto,
  approvalsResponseSchema,
  contextResponseSchema,
  groupsResponseSchema,
  meResponseSchema,
  previewResponseSchema,
  LOOKER_CORE_ADMIN_PLUGIN_ID,
  type AccessRequestDto,
  type AdoptionConfirmBody,
  type AdoptionState,
  type ApprovalsResponse,
  type AuditPage,
  type DriftResponse,
  type SummaryResponse,
  type ReplacementBody,
  type TeamSeats,
  type TeamSeatsBody,
  type CreateRequestBody,
  type ErrorDetail,
  type LookerContext,
  type ManagedGroup,
  type MeResponse,
  type PreviewResponse,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';

/** @public */
export interface LookerApi {
  getContext(): Promise<LookerContext>;
  /** The signed-in user's seats and requests. */
  getMe(): Promise<MeResponse>;
  listGroups(): Promise<ManagedGroup[]>;
  /** What a request for oneself on a group would give; nothing is written. */
  previewRequest(groupId: string): Promise<PreviewResponse>;
  /** Asks for a seat, or gives one up (`requestType: revoke`). */
  createRequest(body: CreateRequestBody): Promise<AccessRequestDto>;
  withdrawRequest(id: string): Promise<AccessRequestDto>;
  /** What the signed-in user may decide. */
  listApprovals(): Promise<ApprovalsResponse['items']>;
  approveRequest(id: string, comment?: string): Promise<AccessRequestDto>;
  rejectRequest(id: string, reason: string): Promise<AccessRequestDto>;
  getSummary(): Promise<SummaryResponse>;
  /** Where the CSV export of the seats is, for a download with the user's credentials. */
  exportUrl(): Promise<string>;
  /** Every request, for an administrator. */
  listAllRequests(): Promise<AccessRequestDto[]>;
  cancelRequest(id: string, reason: string): Promise<AccessRequestDto>;
  listDrift(): Promise<DriftResponse['items']>;
  /** The audit log, newest first; the filters travel in the body. */
  searchAudit(filters: AuditFilters): Promise<AuditPage>;
  runSync(): Promise<{ jobRunId: string }>;
  /** Where the reading or import of the members without a seat stands. */
  getAdoption(): Promise<AdoptionState>;
  /** Starts reading who is in the managed groups without a seat; nothing is written. */
  prepareAdoption(): Promise<{ id: string }>;
  /** Starts giving a seat to the members of the list read, named by its digest. */
  adopt(body: AdoptionConfirmBody): Promise<{ id: string }>;
  /** Forgets the imported seats. */
  undoAdoption(): Promise<{ removed: number; kept: Array<{ email: string }> }>;
  /** The seats of a team named by a catalog entity; the selection travels in the body. */
  getTeamSeats(team: TeamSeatsBody): Promise<TeamSeats>;
  replaceMember(body: ReplacementBody): Promise<AccessRequestDto>;
  /** The latest runs of the jobs, newest first. */
  listJobs(): Promise<JobRunDto[]>;
  getJob(id: string): Promise<JobRunDto>;
}

/** @public */
export interface AuditFilters {
  actor?: string;
  target?: string;
  action?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

/** @public */
export const lookerApiRef = createApiRef<LookerApi>({
  id: 'plugin.looker-core-admin.api',
});

/** An error of the backend, with the code shown to the user. @public */
export class LookerApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
    /** The fields the server refused, by key path; never their values. */
    readonly details?: ErrorDetail[],
  ) {
    super(message);
    this.name = 'LookerApiError';
  }
}

/** @public */
export class LookerCoreAdminClient implements LookerApi {
  constructor(
    private readonly deps: {
      discoveryApi: Pick<DiscoveryApi, 'getBaseUrl'>;
      fetchApi: FetchApi;
    },
  ) {}

  getContext(): Promise<LookerContext> {
    return this.call('/v1/context', contextResponseSchema);
  }

  getMe(): Promise<MeResponse> {
    return this.call('/v1/me', meResponseSchema);
  }

  async listGroups(): Promise<ManagedGroup[]> {
    const { items } = await this.call('/v1/groups', groupsResponseSchema);
    return items as ManagedGroup[];
  }

  previewRequest(groupId: string): Promise<PreviewResponse> {
    return this.post('/v1/requests/preview', previewResponseSchema, {
      groupId,
    });
  }

  createRequest(body: CreateRequestBody): Promise<AccessRequestDto> {
    return this.post('/v1/requests', accessRequestSchema, body);
  }

  withdrawRequest(id: string): Promise<AccessRequestDto> {
    return this.post(
      `/v1/requests/${encodeURIComponent(id)}/withdraw`,
      accessRequestSchema,
      {},
    );
  }

  async listApprovals(): Promise<ApprovalsResponse['items']> {
    const { items } = await this.call('/v1/approvals', approvalsResponseSchema);
    return items as ApprovalsResponse['items'];
  }

  approveRequest(id: string, comment?: string): Promise<AccessRequestDto> {
    return this.post(
      `/v1/requests/${encodeURIComponent(id)}/approve`,
      accessRequestSchema,
      comment ? { comment } : {},
    );
  }

  rejectRequest(id: string, reason: string): Promise<AccessRequestDto> {
    return this.post(
      `/v1/requests/${encodeURIComponent(id)}/reject`,
      accessRequestSchema,
      { reason },
    );
  }

  getSummary(): Promise<SummaryResponse> {
    return this.call('/v1/reporting/summary', reportingSummaryResponseSchema);
  }

  async exportUrl(): Promise<string> {
    const base = await this.deps.discoveryApi.getBaseUrl(
      LOOKER_CORE_ADMIN_PLUGIN_ID,
    );
    return `${base}/v1/reporting/export.csv`;
  }

  async listAllRequests(): Promise<AccessRequestDto[]> {
    const { items } = await this.call(
      '/v1/requests?scope=all',
      requestsResponseSchema,
    );
    return items as AccessRequestDto[];
  }

  cancelRequest(id: string, reason: string): Promise<AccessRequestDto> {
    return this.post(
      `/v1/requests/${encodeURIComponent(id)}/cancel`,
      accessRequestSchema,
      { reason },
    );
  }

  async listDrift(): Promise<DriftResponse['items']> {
    const { items } = await this.call('/v1/drift', driftResponseSchema);
    return items as DriftResponse['items'];
  }

  searchAudit(filters: AuditFilters): Promise<AuditPage> {
    return this.post('/v1/audit/search', auditResponseSchema, filters);
  }

  runSync(): Promise<{ jobRunId: string }> {
    return this.post('/v1/admin/sync', syncResponseSchema, {});
  }

  getAdoption(): Promise<AdoptionState> {
    return this.call(
      '/v1/admin/adoption',
      adoptionStateSchema,
    ) as Promise<AdoptionState>;
  }

  prepareAdoption(): Promise<{ id: string }> {
    return this.post('/v1/admin/adoption/prepare', adoptionStartedSchema, {});
  }

  adopt(body: AdoptionConfirmBody): Promise<{ id: string }> {
    return this.post('/v1/admin/adoption', adoptionStartedSchema, body);
  }

  undoAdoption(): Promise<{
    removed: number;
    kept: Array<{ email: string }>;
  }> {
    return this.post(
      '/v1/admin/adoption/undo',
      adoptionUndoResponseSchema,
      {},
    ) as Promise<{ removed: number; kept: Array<{ email: string }> }>;
  }

  /** The latest runs of the jobs, newest first. */
  async listJobs(): Promise<JobRunDto[]> {
    const { items } = await this.call('/v1/admin/jobs', jobRunsResponseSchema);
    return items as JobRunDto[];
  }

  getJob(id: string): Promise<JobRunDto> {
    return this.call(
      `/v1/admin/jobs/${encodeURIComponent(id)}`,
      jobRunSchema,
    ) as Promise<JobRunDto>;
  }

  getTeamSeats(team: TeamSeatsBody): Promise<TeamSeats> {
    return this.post(
      '/v1/team-seats',
      teamSeatsResponseSchema,
      team,
    ) as Promise<TeamSeats>;
  }

  replaceMember(body: ReplacementBody): Promise<AccessRequestDto> {
    return this.post('/v1/replacements', accessRequestSchema, body);
  }

  private post<T>(
    path: string,
    schema: { safeParse(body: unknown): { success: boolean; data?: T } },
    body: unknown,
  ): Promise<T> {
    return this.call(path, schema, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  /** A success that is not of the shape of the contract is not an answer: the page never draws it. */
  private async call<T>(
    path: string,
    schema: { safeParse(body: unknown): { success: boolean; data?: T } },
    init?: RequestInit,
  ): Promise<T> {
    const base = await this.deps.discoveryApi.getBaseUrl(
      LOOKER_CORE_ADMIN_PLUGIN_ID,
    );
    let res: Response;
    try {
      res = await this.deps.fetchApi.fetch(`${base}${path}`, init);
    } catch {
      throw new LookerApiError('NETWORK', 'The server could not be reached');
    }
    let body: any;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    if (res.ok) {
      const read = body === undefined ? undefined : schema.safeParse(body);
      if (read?.success) return read.data as T;
      throw new LookerApiError(
        'INVALID_ANSWER',
        'The answer of the server could not be read',
        res.status,
      );
    }
    throw new LookerApiError(
      body?.error?.code ?? `HTTP_${res.status}`,
      body?.error?.message ?? res.statusText,
      res.status,
      body?.error?.details,
    );
  }
}
