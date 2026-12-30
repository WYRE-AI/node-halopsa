/**
 * Authentication tests
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { tokenSuccess } from '../fixtures/auth/index.js';
import { server } from '../mocks/server.js';
import { AuthManager } from '../../src/auth.js';
import { HaloPsaAuthenticationError } from '../../src/errors.js';
import { resolveConfig, type ResolvedConfig } from '../../src/config.js';

describe('AuthManager', () => {
  let config: ResolvedConfig;
  let authManager: AuthManager;

  beforeEach(() => {
    config = resolveConfig({
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      baseUrl: 'https://testcompany.halopsa.com',
    });
    authManager = new AuthManager(config);
  });

  describe('OAuth scope fallback', () => {
    function recordScopes(respond: (scope: string | null) => Response) {
      const scopes: (string | null)[] = [];
      server.use(
        http.post(`${config.baseUrl}/auth/token`, async ({ request }) => {
          const scope = new URLSearchParams(await request.text()).get('scope');
          scopes.push(scope);
          return respond(scope);
        })
      );
      return scopes;
    }

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it.each([307, 308])('rejects %i without forwarding credentials', async (status) => {
      const tokenUrl = `${config.baseUrl}/auth/token`;
      const location = 'https://other.example/auth/token';
      const redirect = Response.json({ error: 'invalid_scope' }, { status, headers: { location } });
      const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
        if (url === location) return Response.json(tokenSuccess);
        if (init?.redirect !== 'manual' && init?.redirect !== 'error') {
          return fetch(location, init);
        }
        return redirect;
      });
      vi.stubGlobal('fetch', fetchMock);

      const error = await authManager.getToken().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(HaloPsaAuthenticationError);
      expect(error).toMatchObject({ message: `Failed to acquire token: ${status}` });
      expect(redirect.bodyUsed).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        tokenUrl,
        expect.objectContaining({ redirect: 'manual' })
      );
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([tokenUrl]);
    });

    it('rejects an opaque redirect on the fallback request', async () => {
      const redirect = Object.defineProperty(Response.error(), 'type', { value: 'opaqueredirect' });
      const readBody = vi.spyOn(redirect, 'text');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(Response.json({ error: 'invalid_scope' }, { status: 400 }))
        .mockResolvedValueOnce(redirect);
      vi.stubGlobal('fetch', fetchMock);

      await expect(authManager.getToken()).rejects.toThrow(HaloPsaAuthenticationError);
      expect(readBody).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1]?.[1].redirect).toBe('manual');
    });

    it('reports the requested standard scope even if the response says all', async () => {
      const scopes = recordScopes(() => HttpResponse.json(tokenSuccess));

      expect(authManager.getGrantedScope()).toBeNull();
      await authManager.getToken();
      expect(scopes).toEqual(['all:standard']);
      expect(authManager.getGrantedScope()).toBe('all:standard');
    });

    it.each([400, 401])('shares one fallback after %i invalid_scope', async (status) => {
      const scopes = recordScopes((scope) =>
        scope === 'all:standard'
          ? HttpResponse.json({ error: 'invalid_scope' }, { status })
          : HttpResponse.json(tokenSuccess)
      );

      const tokens = await Promise.all([authManager.getToken(), authManager.getToken()]);
      expect(tokens).toEqual([tokenSuccess.access_token, tokenSuccess.access_token]);
      expect(scopes).toEqual(['all:standard', 'all']);
      expect(authManager.getGrantedScope()).toBe('all');

      await authManager.refreshToken();
      expect(scopes).toEqual(['all:standard', 'all', 'all']);
    });

    it('throws the fallback error without a third attempt', async () => {
      const scopes = recordScopes((scope) =>
        HttpResponse.json({ error: 'invalid_scope' }, { status: scope === 'all' ? 401 : 400 })
      );

      await expect(authManager.getToken()).rejects.toMatchObject({ statusCode: 401 });
      expect(scopes).toEqual(['all:standard', 'all']);
      expect(authManager.getGrantedScope()).toBeNull();
    });

    it.each([
      [400, '{"error":"invalid_client"}'],
      [401, '{"error":"invalid_client"}'],
      [400, '{"error":"invalid_grant"}'],
      [401, ''],
      [401, '<html>Unauthorized</html>'],
      [400, 'Error: invalid_scope'],
      [400, 'null'],
      [400, '"invalid_scope"'],
      [403, '{"error":"invalid_scope"}'],
      [500, '{"error":"invalid_scope"}'],
      [503, '{"error":"invalid_scope"}'],
    ] as const)('does not retry %i with body %s', async (status, body) => {
      const scopes = recordScopes(() => HttpResponse.text(body, { status }));

      await expect(authManager.getToken()).rejects.toThrow(HaloPsaAuthenticationError);
      expect(scopes).toEqual(['all:standard']);
    });

    it('requires the defaulted flag to retry', async () => {
      const manager = new AuthManager({ ...config, scopeDefaulted: undefined });
      const scopes = recordScopes(() =>
        HttpResponse.json({ error: 'invalid_scope' }, { status: 400 })
      );

      await expect(manager.getToken()).rejects.toThrow(HaloPsaAuthenticationError);
      expect(scopes).toEqual(['all:standard']);
    });

    it.each(['all', 'edit:tickets'])('does not retry explicit scope %s', async (scope) => {
      const manager = new AuthManager({ ...config, scope });
      const scopes = recordScopes(() =>
        HttpResponse.json({ error: 'invalid_scope' }, { status: 400 })
      );

      await expect(manager.getToken()).rejects.toThrow(HaloPsaAuthenticationError);
      expect(scopes).toEqual([scope]);
    });

    it.each([
      new TypeError('fetch failed'),
      new DOMException('Request timed out', 'TimeoutError'),
      new DOMException('Request aborted', 'AbortError'),
    ])('does not retry a fetch rejection with $name', async (error) => {
      const fetchMock = vi.fn().mockRejectedValue(error);
      vi.stubGlobal('fetch', fetchMock);

      await expect(authManager.getToken()).rejects.toThrow(HaloPsaAuthenticationError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('does not retry when the error body cannot be read', async () => {
      const response = new Response(null, { status: 400 });
      vi.spyOn(response, 'text').mockRejectedValue(new Error('Read failed'));
      const fetchMock = vi.fn().mockResolvedValue(response);
      vi.stubGlobal('fetch', fetchMock);

      await expect(authManager.getToken()).rejects.toMatchObject({ statusCode: 400 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('getToken', () => {
    it('should acquire a new token successfully', async () => {
      const token = await authManager.getToken();

      expect(token).toBe('mock-jwt-token-for-testing');
    });

    it('should return cached token on subsequent calls', async () => {
      const token1 = await authManager.getToken();
      const token2 = await authManager.getToken();

      expect(token1).toBe('mock-jwt-token-for-testing');
      expect(token2).toBe('mock-jwt-token-for-testing');
    });

    it('reports only the status and safe OAuth code for bad credentials', async () => {
      const description = 'Bad credentials';
      const token = 'private-access-token';
      server.use(
        http.post(`${config.baseUrl}/auth/token`, () =>
          HttpResponse.json(
            {
              error: 'invalid_client',
              error_description: `${description} ${config.clientSecret}`,
              access_token: token,
            },
            { status: 400, statusText: description }
          )
        )
      );

      const error = await authManager.getToken().catch((e: unknown) => e);
      if (!(error instanceof HaloPsaAuthenticationError)) throw error;
      expect(error.message).toBe('Failed to acquire token: 400 invalid_client');
      expect(error.response).toEqual({ error: 'invalid_client' });
      for (const value of [description, config.clientSecret, token]) {
        expect(JSON.stringify([error, error.response, error.stack])).not.toContain(value);
      }
    });

    it.each([
      [500, '<html>private data</html>'],
      [400, '{"error":"private_data"}'],
      [200, 'private data {'],
    ] as const)('omits unsafe response details for %i', async (status, body) => {
      server.use(
        http.post(`${config.baseUrl}/auth/token`, () => HttpResponse.text(body, { status }))
      );

      const error = await authManager.getToken().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(HaloPsaAuthenticationError);
      expect(error).toMatchObject({
        message: `Failed to acquire token: ${status}`,
        statusCode: status,
        response: undefined,
      });
      expect(JSON.stringify(error)).not.toContain('private');
    });

    it('omits an allowed code that matches the secret', async () => {
      const manager = new AuthManager({ ...config, clientSecret: 'invalid_client' });
      server.use(
        http.post(`${config.baseUrl}/auth/token`, () =>
          HttpResponse.json({ error: 'invalid_client' }, { status: 400 })
        )
      );

      await expect(manager.getToken()).rejects.toMatchObject({
        message: 'Failed to acquire token: 400',
        response: undefined,
      });
    });

    // `fetch` rejects with a bare `TypeError: fetch failed` for every
    // network-layer problem — bad DNS, TLS mismatch, refused connection,
    // timeout. The diagnosis lives in `error.cause`, so dropping it leaves
    // the caller with an error that names no cause at all.
    describe('network-level failures', () => {
      afterEach(() => {
        vi.unstubAllGlobals();
      });

      /** Reject like undici does: a bare `fetch failed` wrapping the real reason. */
      function stubFetchFailure(causeMessage: string): void {
        vi.stubGlobal('fetch', () =>
          Promise.reject(
            Object.assign(new TypeError('fetch failed'), {
              cause: new Error(causeMessage),
            })
          )
        );
      }

      it('should surface the underlying cause of a fetch failure', async () => {
        stubFetchFailure(
          "Hostname/IP does not match certificate's altnames: Host: bogus.halopsa.com.halopsa.com"
        );

        await expect(authManager.getToken()).rejects.toThrow(
          /does not match certificate's altnames/
        );
      });

      it('redacts the secret from network diagnostics', async () => {
        stubFetchFailure(`ENOTFOUND ${config.clientSecret}`);

        await expect(authManager.getToken()).rejects.toMatchObject({
          message: 'Failed to acquire token: fetch failed (ENOTFOUND [redacted])',
          response: undefined,
        });
      });

      it('should surface a DNS failure cause', async () => {
        stubFetchFailure('getaddrinfo ENOTFOUND nosuchtenant.halopsa.com');

        await expect(authManager.getToken()).rejects.toThrow(/ENOTFOUND/);
      });

      it('should still report a fetch failure when there is no cause', async () => {
        vi.stubGlobal('fetch', () => Promise.reject(new TypeError('fetch failed')));

        await expect(authManager.getToken()).rejects.toThrow(
          /Failed to acquire token: fetch failed/
        );
      });
    });
  });

  describe('refreshToken', () => {
    it('should get a new token', async () => {
      const token1 = await authManager.getToken();
      authManager.invalidateToken();
      const token2 = await authManager.refreshToken();

      expect(token1).toBe('mock-jwt-token-for-testing');
      expect(token2).toBe('mock-jwt-token-for-testing');
    });
  });

  describe('invalidateToken', () => {
    it('should clear the cached token', async () => {
      await authManager.getToken();
      expect(authManager.hasValidToken()).toBe(true);

      authManager.invalidateToken();
      expect(authManager.hasValidToken()).toBe(false);
    });
  });

  describe('hasValidToken', () => {
    it('should return false when no token', () => {
      expect(authManager.hasValidToken()).toBe(false);
    });

    it('should return true after token acquisition', async () => {
      await authManager.getToken();
      expect(authManager.hasValidToken()).toBe(true);
    });

    it('should return false after invalidation', async () => {
      await authManager.getToken();
      authManager.invalidateToken();
      expect(authManager.hasValidToken()).toBe(false);
    });
  });

  describe('concurrent token requests', () => {
    it('should handle concurrent getToken calls', async () => {
      // Make concurrent calls - they should all get the same token
      const [token1, token2, token3] = await Promise.all([
        authManager.getToken(),
        authManager.getToken(),
        authManager.getToken(),
      ]);

      expect(token1).toBe('mock-jwt-token-for-testing');
      expect(token2).toBe('mock-jwt-token-for-testing');
      expect(token3).toBe('mock-jwt-token-for-testing');
    });
  });
});
