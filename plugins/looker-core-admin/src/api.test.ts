import { LookerApiError, LookerCoreAdminClient } from './api';

const client = (fetch: jest.Mock) =>
  new LookerCoreAdminClient({
    discoveryApi: { getBaseUrl: async () => 'http://backend.test/api/x' },
    fetchApi: { fetch },
  });
const answer = (status: number, body: unknown) =>
  ({
    ok: status < 300,
    status,
    statusText: 'x',
    json: async () => body,
  } as Response);

describe('LookerCoreAdminClient', () => {
  it('reads the context through the authenticated fetch', async () => {
    const fetch = jest.fn().mockResolvedValue(answer(200, { decides: true }));
    await expect(client(fetch).getContext()).resolves.toEqual({
      decides: true,
    });
    expect(fetch).toHaveBeenCalledWith(
      'http://backend.test/api/x/v1/context',
      undefined,
    );
  });

  it('gives the code and message of the error envelope', async () => {
    const fetch = jest
      .fn()
      .mockResolvedValue(
        answer(409, { error: { code: 'CONFLICT', message: 'Taken' } }),
      );
    await expect(client(fetch).getContext()).rejects.toEqual(
      new LookerApiError('CONFLICT', 'Taken', 409),
    );
  });

  it('says when nothing answered', async () => {
    const fetch = jest.fn().mockRejectedValue(new Error('offline'));
    await expect(client(fetch).getContext()).rejects.toMatchObject({
      code: 'NETWORK',
    });
  });
});
