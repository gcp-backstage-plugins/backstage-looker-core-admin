import { generateOpenApi } from './openapi';

describe('generateOpenApi', () => {
  const document = JSON.parse(generateOpenApi());

  it('describes a request body as the client writes it, unknown fields refused', () => {
    const body =
      document.paths['/v1/requests'].post.requestBody.content[
        'application/json'
      ].schema;
    expect(body.additionalProperties).toBe(false);
    expect(body.required).toEqual(['requestType', 'groupId', 'justification']);
  });

  it('leaves the body of an approval optional, as the route does', () => {
    const post = (path: string) => document.paths[path].post.requestBody;
    expect(post('/v1/requests/{id}/approve').required).toBe(false);
    expect(post('/v1/requests/{id}/reject').required).toBe(true);
  });

  it('names the permission of a route and its query parameters', () => {
    const { get } = document.paths['/v1/drift'];
    expect(get.description).toBe('Permission `looker.admin.read`.');
    expect(get.parameters.map((p: { name: string }) => p.name)).toEqual([
      'env',
    ]);
  });
});
