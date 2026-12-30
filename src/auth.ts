/**
 * OAuth 2.0 Client Credentials token management for HaloPSA API
 */

import { HALOPSA_SCOPE_LEGACY, HALOPSA_SCOPE_STANDARD, type ResolvedConfig } from './config.js';
import { HaloPsaAuthenticationError } from './errors.js';

type HaloOAuthScope = typeof HALOPSA_SCOPE_STANDARD | typeof HALOPSA_SCOPE_LEGACY;

function isHaloInvalidScopeRejection(status: number, body: string | undefined): boolean {
  if (status !== 400 && status !== 401) return false;
  const trimmed = body?.trim();
  if (!trimmed) return false;

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      'error' in parsed &&
      parsed.error === 'invalid_scope'
    );
  } catch {
    return false;
  }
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
  private preferredScope: HaloOAuthScope = HALOPSA_SCOPE_STANDARD;
  private token: TokenInfo | null = null;
  private refreshPromise: Promise<TokenInfo> | null = null;

  constructor(config: ResolvedConfig) {
    this.config = config;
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
    const scope =
      this.config.scope === HALOPSA_SCOPE_STANDARD ? this.preferredScope : this.config.scope;
    this.refreshPromise = this.doAcquireToken(scope);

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
    const tokenUrl = `${this.config.baseUrl}/auth/token`;

    // Build the request body for client credentials flow
    const bodyParams = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      scope,
    });

    // Add tenant ID if provided (for multi-tenant applications)
    if (this.config.tenantId) {
      bodyParams.append('tenant', this.config.tenantId);
    }

    try {
      const response = await fetch(tokenUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: bodyParams.toString(),
      });

      if (!response.ok) {
        const errorBody = await response.text().catch(() => undefined);
        if (
          scope === HALOPSA_SCOPE_STANDARD &&
          isHaloInvalidScopeRejection(response.status, errorBody)
        ) {
          const token = await this.doAcquireToken(HALOPSA_SCOPE_LEGACY);
          this.preferredScope = HALOPSA_SCOPE_LEGACY;
          return token;
        }

        throw new HaloPsaAuthenticationError(
          `Failed to acquire token: ${response.status} ${response.statusText}`,
          response.status,
          errorBody
        );
      }

      const data = (await response.json()) as OAuthTokenResponse;

      // Calculate expiry time (expires_in is in seconds)
      const expiresAt = Date.now() + data.expires_in * 1000;

      return {
        accessToken: data.access_token,
        tokenType: data.token_type,
        expiresAt,
        scope,
      };
    } catch (error) {
      if (error instanceof HaloPsaAuthenticationError) {
        throw error;
      }
      throw new HaloPsaAuthenticationError(
        `Failed to acquire token: ${describeRequestError(error)}`,
        0,
        error
      );
    }
  }

  /**
   * Check if a token is within the expiry buffer
   */
  private isTokenNearExpiry(token: TokenInfo): boolean {
    return Date.now() >= token.expiresAt - EXPIRY_BUFFER_MS;
  }
}
