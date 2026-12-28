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
  contextResponseSchema,
  LOOKER_CORE_ADMIN_PLUGIN_ID,
  type ErrorDetail,
  type LookerContext,
} from '@gcp-backstage/backstage-plugin-looker-core-admin-common';

/** @public */
export interface LookerApi {
  getContext(): Promise<LookerContext>;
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
