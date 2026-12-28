import { LookerApiError, LookerCoreAdminClient } from './api';
import { context } from './__testUtils__/testData';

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
    const fetch = jest.fn().mockResolvedValue(answer(200, context()));
    await expect(client(fetch).getContext()).resolves.toEqual(context());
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

  const unreadable = (status: number) =>
    ({
      ok: status < 300,
      status,
      statusText: 'Bad Gateway',
      json: async () => {
        throw new SyntaxError('<html>');
      },
    } as unknown as Response);

  it.each([
    [200, 'INVALID_ANSWER'],
    [502, 'HTTP_502'],
  ])('reads a %i that is not JSON as %s', async (status, code) => {
    const fetch = jest.fn().mockResolvedValue(unreadable(status));
    await expect(client(fetch).getContext()).rejects.toMatchObject({
      code,
      status,
    });
  });

  it('reads an error without the envelope by its status', async () => {
    const fetch = jest.fn().mockResolvedValue(answer(500, { oops: true }));
    await expect(client(fetch).getContext()).rejects.toMatchObject({
      code: 'HTTP_500',
    });
  });

  it('does not take a success of another shape for an answer', async () => {
    const fetch = jest.fn().mockResolvedValue(answer(200, { hello: 'there' }));
    await expect(client(fetch).getContext()).rejects.toMatchObject({
      code: 'INVALID_ANSWER',
    });
  });

  it('keeps the fields an error names', async () => {
    const fetch = jest.fn().mockResolvedValue(
      answer(400, {
        error: {
          code: 'INVALID_REQUEST',
          message: 'Invalid request',
          details: [{ path: 'justification', message: 'Required' }],
        },
      }),
    );
    await expect(client(fetch).getContext()).rejects.toMatchObject({
      details: [{ path: 'justification', message: 'Required' }],
    });
  });
});
