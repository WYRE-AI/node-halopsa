/**
 * OAuth 2.0 Client Credentials token management for HaloPSA API
 */

import { HALOPSA_SCOPE_LEGACY, HALOPSA_SCOPE_STANDARD, type ResolvedConfig } from './config.js';
import { HaloPsaAuthenticationError } from './errors.js';

const OAUTH_ERROR_CODES = new Set([
  'invalid_request',
  'invalid_client',
  'invalid_grant',
  'unauthorized_client',
  'unsupported_grant_type',
  'invalid_scope',
  'invalid_token',
  'insufficient_scope',
  'access_denied',
  'server_error',
  'temporarily_unavailable',
]);

function parseOAuthError(body: string | undefined): string | undefined {
  if (!body) return undefined;

  try {
    const parsed = JSON.parse(body) as unknown;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'error' in parsed &&
      typeof parsed.error === 'string' &&
      OAUTH_ERROR_CODES.has(parsed.error)
    ) {
      return parsed.error;
    }
  } catch {
    // Ignore non-JSON error bodies.
  }
  return undefined;
}

function tokenError(status: number, code?: string): HaloPsaAuthenticationError {
  return new HaloPsaAuthenticationError(
    `Failed to acquire token: ${status}${code ? ` ${code}` : ''}`,
    status,
    code ? { error: code } : undefined
  );
}

/**
 * Describe a thrown request error in a way that names the actual problem.
 *
 * `fetch` collapses every network-layer failure — bad DNS, TLS certificate
 * mismatch, refused connection, timeout — into a bare `TypeError: fetch
 * failed`. The detail that identifies which one it was is only ever on
 * `error.cause`, so report it alongside the message.
 */
function describeRequestError(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'Unknown error';
  }

  return error.cause instanceof Error
    ? `${error.message} (${error.cause.message})`
    : error.message;
}

/**
 * Token information
 */
export interface TokenInfo {
  /** Access token */
  accessToken: string;
  /** Token type (usually 'Bearer') */
  tokenType: string;
  /** Unix timestamp (milliseconds) when the token expires */
  expiresAt: number;
  /** Scope granted */
  scope: string;
}

/**
 * OAuth token response from the API
 */
interface OAuthTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
}

/**
 * Buffer time before expiry to trigger refresh (2 minutes in milliseconds)
 */
const EXPIRY_BUFFER_MS = 2 * 60 * 1000;

/**
 * Manages OAuth 2.0 Client Credentials token lifecycle for the HaloPSA API
 */
export class AuthManager {
  private readonly config: ResolvedConfig;
  private preferredScope: string;
  private token: TokenInfo | null = null;
  private refreshPromise: Promise<TokenInfo> | null = null;

  constructor(config: ResolvedConfig) {
    this.config = config;
    this.preferredScope = config.scope;
  }

  /**
   * Get a valid access token, acquiring or refreshing as needed
   */
  async getToken(): Promise<string> {
    // If we have a valid token that's not near expiry, return it
    if (this.token && !this.isTokenNearExpiry(this.token)) {
      return this.token.accessToken;
    }

    // If a refresh is already in progress, wait for it
    if (this.refreshPromise) {
      const token = await this.refreshPromise;
      return token.accessToken;
    }

    // Acquire a new token
    const token = await this.acquireToken();
    return token.accessToken;
  }

  /**
   * Force a token refresh (e.g., after a 401 response)
   */
  async refreshToken(): Promise<string> {
    // Clear the current token
    this.token = null;

    // If a refresh is already in progress, wait for it
    if (this.refreshPromise) {
      const token = await this.refreshPromise;
      return token.accessToken;
    }

    // Acquire a new token
    const token = await this.acquireToken();
    return token.accessToken;
  }

  /** Scope requested for the current token, or null before acquisition or after invalidation. */
  getGrantedScope(): string | null {
    return this.token?.scope ?? null;
  }

  /**
   * Invalidate the current token
   */
  invalidateToken(): void {
    this.token = null;
  }

  /**
   * Check if the token is valid and not near expiry
   */
  hasValidToken(): boolean {
    return this.token !== null && !this.isTokenNearExpiry(this.token);
  }

  /**
   * Acquire a new token from the API
   */
  private async acquireToken(): Promise<TokenInfo> {
    // Set up the promise to prevent concurrent requests
    this.refreshPromise = this.doAcquireToken(this.preferredScope);

    try {
      const token = await this.refreshPromise;
      this.token = token;
      return token;
    } finally {
      this.refreshPromise = null;
    }
  }

  /**
   * Perform the actual token acquisition using Client Credentials flow
   */
  private async doAcquireToken(scope: string): Promise<TokenInfo> {
    const { clientSecret } = this.config;
    const tokenUrl = `${this.config.baseUrl}/auth/token`;

    // Build the request body for client credentials flow
    const bodyParams = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.config.clientId,
      client_secret: clientSecret,
      scope,
    });

    // Add tenant ID if provided (for multi-tenant applications)
    if (this.config.tenantId) {
      bodyParams.append('tenant', this.config.tenantId);
    }

    let response: Response;
    try {
      response = await fetch(tokenUrl, {
        redirect: 'manual',
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: bodyParams.toString(),
      });
    } catch (error) {
      const message = describeRequestError(error);
      const detail = clientSecret ? message.replaceAll(clientSecret, '[redacted]') : message;
      throw new HaloPsaAuthenticationError(`Failed to acquire token: ${detail}`, 0);
    }

    const { status } = response;
    if ((status >= 300 && status < 400) || response.type === 'opaqueredirect') {
      throw tokenError(status);
    }

    if (!response.ok) {
      const code = parseOAuthError(await response.text().catch(() => undefined));
      if (
        this.config.scopeDefaulted === true &&
        scope === HALOPSA_SCOPE_STANDARD &&
        (status === 400 || status === 401) &&
        code === 'invalid_scope'
      ) {
        const token = await this.doAcquireToken(HALOPSA_SCOPE_LEGACY);
        this.preferredScope = HALOPSA_SCOPE_LEGACY;
        return token;
      }

      throw tokenError(status, clientSecret && code?.includes(clientSecret) ? undefined : code);
    }

    let data: OAuthTokenResponse;
    try {
      data = (await response.json()) as OAuthTokenResponse;
      if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        throw tokenError(status);
      }
    } catch {
      throw tokenError(status);
    }

    // Calculate expiry time (expires_in is in seconds)
    const expiresAt = Date.now() + data.expires_in * 1000;

    return {
      accessToken: data.access_token,
      tokenType: data.token_type,
      expiresAt,
      scope,
    };
  }

  /**
   * Check if a token is within the expiry buffer
   */
  private isTokenNearExpiry(token: TokenInfo): boolean {
    return Date.now() >= token.expiresAt - EXPIRY_BUFFER_MS;
  }
}
