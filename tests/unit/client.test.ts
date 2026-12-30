/**
 * Client tests
 */

import { describe, it, expect } from 'vitest';
import { http, HttpResponse } from 'msw';
import { server } from '../mocks/server.js';
import { tokenSuccess } from '../fixtures/auth/index.js';
import { HaloPsaAuthenticationError } from '../../src/errors.js';
import { HaloPsaClient } from '../../src/client.js';

describe('HaloPsaClient', () => {
  const createClient = (options: { scope?: string } = {}) =>
    new HaloPsaClient({
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      tenant: 'testcompany',
      ...options,
    });

  describe('constructor', () => {
    it('should create client with tenant', () => {
      const client = createClient();

      expect(client.getConfig().baseUrl).toBe('https://testcompany.halopsa.com');
    });

    it('should create client with explicit baseUrl', () => {
      const client = new HaloPsaClient({
        clientId: 'test-id',
        clientSecret: 'test-secret',
        baseUrl: 'https://custom.halopsa.com',
      });

      expect(client.getConfig().baseUrl).toBe('https://custom.halopsa.com');
    });

    it('should throw without tenant or baseUrl', () => {
      expect(
        () =>
          new HaloPsaClient({
            clientId: 'test-id',
            clientSecret: 'test-secret',
          })
      ).toThrow('Either tenant or baseUrl must be provided');
    });
  });

  it.each([
    { options: {}, expected: 'all:standard' },
    { options: { scope: 'edit:tickets' }, expected: 'edit:tickets' },
  ])('requests exactly $expected in the client credentials grant', async ({ options, expected }) => {
    const client = createClient(options);
    let body = new URLSearchParams();
    server.use(
      http.post(`${client.getConfig().baseUrl}/auth/token`, async ({ request }) => {
        body = new URLSearchParams(await request.text());
        return HttpResponse.json({ ...tokenSuccess, scope: expected });
      })
    );

    expect(client.getGrantedScope()).toBeNull();
    await client.tickets.list();
    expect(client.getGrantedScope()).toBe(expected);
    client.invalidateToken();
    expect(client.getGrantedScope()).toBeNull();

    expect(body.get('grant_type')).toBe('client_credentials');
    expect(body.getAll('scope')).toEqual([expected]);
  });

  describe('OAuth scope fallback', () => {
    function recordScopes(status: number, succeedOn: number = 0) {
      const scopes: (string | null)[] = [];
      server.use(
        http.post('https://testcompany.halopsa.com/auth/token', async ({ request }) => {
          scopes.push(new URLSearchParams(await request.text()).get('scope'));
          return scopes.length === succeedOn
            ? HttpResponse.json(tokenSuccess)
            : HttpResponse.json({ error: 'invalid_scope' }, { status });
        })
      );
      return scopes;
    }

    it.each([{}, { scope: undefined }])('falls back once with options %j', async (options) => {
      const client = createClient(options);
      const scopes = recordScopes(400, 2);

      await client.clients.list();
      expect(scopes).toEqual(['all:standard', 'all']);
      expect(client.getConfig().scope).toBe('all:standard');
      expect(client.getGrantedScope()).toBe('all');
    });

    describe.each([400, 401])('on %i invalid_scope', (status) => {
      it.each(['all:standard', 'all', 'read:clients'])('keeps explicit %s', async (scope) => {
        const client = createClient({ scope });
        const scopes = recordScopes(status);

        await expect(client.clients.list()).rejects.toThrow(HaloPsaAuthenticationError);
        expect(scopes).toEqual([scope]);
      });
    });

    it('keeps explicit all:standard on renewal', async () => {
      const client = createClient({ scope: 'all:standard' });
      const scopes = recordScopes(401, 1);

      await client.clients.list();
      client.invalidateToken();
      await expect(client.clients.list()).rejects.toThrow(HaloPsaAuthenticationError);
      expect(scopes).toEqual(['all:standard', 'all:standard']);
    });
  });

  describe('resource initialization', () => {
    it('should have all resources initialized', () => {
      const client = createClient();

      expect(client.tickets).toBeDefined();
      expect(client.clients).toBeDefined();
      expect(client.sites).toBeDefined();
      expect(client.assets).toBeDefined();
      expect(client.assetTypes).toBeDefined();
      expect(client.contacts).toBeDefined();
      expect(client.items).toBeDefined();
      expect(client.contracts).toBeDefined();
      expect(client.invoices).toBeDefined();
      expect(client.quotes).toBeDefined();
      expect(client.projects).toBeDefined();
      expect(client.actions).toBeDefined();
      expect(client.appointments).toBeDefined();
      expect(client.opportunities).toBeDefined();
      expect(client.suppliers).toBeDefined();
      expect(client.agents).toBeDefined();
      expect(client.teams).toBeDefined();
      expect(client.ticketTypes).toBeDefined();
      expect(client.statuses).toBeDefined();
      expect(client.priorities).toBeDefined();
      expect(client.categories).toBeDefined();
      expect(client.slas).toBeDefined();
      expect(client.customFields).toBeDefined();
      expect(client.userRoles).toBeDefined();
      expect(client.knowledgeBase).toBeDefined();
      expect(client.recurringInvoices).toBeDefined();
      expect(client.reports).toBeDefined();
      expect(client.softwareLicences).toBeDefined();
    });
  });

  describe('getRateLimitStatus', () => {
    it('should return rate limit status', () => {
      const client = createClient();
      const status = client.getRateLimitStatus();

      expect(status.remaining).toBe(500);
      expect(status.rate).toBe(0);
    });
  });

  describe('invalidateToken', () => {
    it('should not throw', () => {
      const client = createClient();

      expect(() => client.invalidateToken()).not.toThrow();
    });
  });
});
