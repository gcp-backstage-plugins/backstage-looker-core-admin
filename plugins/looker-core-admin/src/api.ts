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
  LOOKER_CORE_ADMIN_PLUGIN_ID,
  type AccessRequestDto,
  type ApprovalsResponse,
  type AuditPage,
  type DriftResponse,
  type SummaryResponse,
  type ReplacementBody,
  type TeamSeats,
  type TeamSeatsBody,
  type CreateRequestBody,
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
  /** The seats of a team named by a catalog entity; the selection travels in the body. */
  getTeamSeats(team: TeamSeatsBody): Promise<TeamSeats>;
  replaceMember(body: ReplacementBody): Promise<AccessRequestDto>;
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
    return this.call('/v1/context');
  }

  getMe(): Promise<MeResponse> {
    return this.call('/v1/me');
  }

  async listGroups(): Promise<ManagedGroup[]> {
    return (await this.call<{ items: ManagedGroup[] }>('/v1/groups')).items;
  }

  previewRequest(groupId: string): Promise<PreviewResponse> {
    return this.post('/v1/requests/preview', { groupId });
  }

  createRequest(body: CreateRequestBody): Promise<AccessRequestDto> {
    return this.post('/v1/requests', body);
  }

  withdrawRequest(id: string): Promise<AccessRequestDto> {
    return this.post(`/v1/requests/${encodeURIComponent(id)}/withdraw`, {});
  }

  async listApprovals(): Promise<ApprovalsResponse['items']> {
    return (await this.call<ApprovalsResponse>('/v1/approvals')).items;
  }

  approveRequest(id: string, comment?: string): Promise<AccessRequestDto> {
    return this.post(
      `/v1/requests/${encodeURIComponent(id)}/approve`,
      comment ? { comment } : {},
    );
  }

  rejectRequest(id: string, reason: string): Promise<AccessRequestDto> {
    return this.post(`/v1/requests/${encodeURIComponent(id)}/reject`, {
      reason,
    });
  }

  getSummary(): Promise<SummaryResponse> {
    return this.call('/v1/reporting/summary');
  }

  async exportUrl(): Promise<string> {
    const base = await this.deps.discoveryApi.getBaseUrl(
      LOOKER_CORE_ADMIN_PLUGIN_ID,
    );
    return `${base}/v1/reporting/export.csv`;
  }

  async listAllRequests(): Promise<AccessRequestDto[]> {
    return (
      await this.call<{ items: AccessRequestDto[] }>('/v1/requests?scope=all')
    ).items;
  }

  cancelRequest(id: string, reason: string): Promise<AccessRequestDto> {
    return this.post(`/v1/requests/${encodeURIComponent(id)}/cancel`, {
      reason,
    });
  }

  async listDrift(): Promise<DriftResponse['items']> {
    return (await this.call<DriftResponse>('/v1/drift')).items;
  }

  searchAudit(filters: AuditFilters): Promise<AuditPage> {
    return this.post('/v1/audit/search', filters);
  }

  runSync(): Promise<{ jobRunId: string }> {
    return this.post('/v1/admin/sync', {});
  }

  getTeamSeats(team: TeamSeatsBody): Promise<TeamSeats> {
    return this.post('/v1/team-seats', team);
  }

  replaceMember(body: ReplacementBody): Promise<AccessRequestDto> {
    return this.post('/v1/replacements', body);
  }

  private post<T>(path: string, body: unknown): Promise<T> {
    return this.call(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  private async call<T>(path: string, init?: RequestInit): Promise<T> {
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
      if (res.ok) {
        throw new LookerApiError(
          'INVALID_ANSWER',
          'The answer of the server could not be read',
          res.status,
        );
      }
    }
    if (res.ok) return body as T;
    throw new LookerApiError(
      body?.error?.code ?? `HTTP_${res.status}`,
      body?.error?.message ?? res.statusText,
      res.status,
    );
  }
}
