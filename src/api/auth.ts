import 'dotenv/config';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import type { FastifyReply, FastifyRequest } from 'fastify';
import * as z from 'zod/v4';

/**
 * Authenticated caller identity derived only from a validated access token.
 * Never accept tenant, actor, or scope values from the request body.
 */
export type Principal = {
  subject: string;
  tenantId: string;
  scopes: string[];
  issuer: string;
  clientId: string | null;
};

declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal;
  }
}

const AuthConfigSchema = z.object({
  issuer: z.url(),
  audience: z.string().trim().min(1),
  jwksUri: z.url().optional(),
  algorithms: z.array(z.string().trim().min(1)).min(1),
  tenantClaim: z.string().trim().min(1),
  scopeClaim: z.string().trim().min(1),
  clockToleranceSeconds: z.number().int().min(0).max(300),
  maxTokenAgeSeconds: z.number().int().min(60).max(86_400),
  discoveryTimeoutMs: z.number().int().min(500).max(30_000),
});

export type AuthConfig = z.infer<typeof AuthConfigSchema>;

const ALLOWED_PUBLIC_KEY_ALGORITHMS = new Set([
  'RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512',
  'ES256', 'ES384', 'ES512', 'EdDSA',
]);

function parseAlgorithmList(raw: string | undefined): string[] {
  const value = raw?.trim();
  if (!value) return ['RS256'];
  return value.split(',').map((entry) => entry.trim()).filter(Boolean);
}

/**
 * Build configuration from the environment. Missing required values throw so the
 * API fails closed at startup rather than serving unauthenticated traffic.
 */
export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const parsed = AuthConfigSchema.safeParse({
    issuer: env['OIDC_ISSUER'],
    audience: env['OIDC_AUDIENCE'],
    jwksUri: env['OIDC_JWKS_URI'] || undefined,
    algorithms: parseAlgorithmList(env['OIDC_ALLOWED_ALGORITHMS']),
    tenantClaim: env['OIDC_TENANT_CLAIM'] ?? 'tenant_id',
    scopeClaim: env['OIDC_SCOPE_CLAIM'] ?? 'scope',
    clockToleranceSeconds: Number(env['OIDC_CLOCK_TOLERANCE_SECONDS'] ?? 60),
    maxTokenAgeSeconds: Number(env['OIDC_MAX_TOKEN_AGE_SECONDS'] ?? 3_600),
    discoveryTimeoutMs: Number(env['OIDC_DISCOVERY_TIMEOUT_MS'] ?? 5_000),
  });
  if (!parsed.success) {
    throw new Error(
      `Invalid OIDC configuration: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
    );
  }
  if (parsed.data.algorithms.includes('none')) {
    throw new Error('OIDC_ALLOWED_ALGORITHMS must not include "none".');
  }
  if (parsed.data.algorithms.some((algorithm) => !ALLOWED_PUBLIC_KEY_ALGORITHMS.has(algorithm))) {
    throw new Error('OIDC_ALLOWED_ALGORITHMS contains an unsupported or non-asymmetric algorithm.');
  }
  const issuer = new URL(parsed.data.issuer);
  const loopback = issuer.hostname === 'localhost' || issuer.hostname === '127.0.0.1' || issuer.hostname === '[::1]';
  if (process.env['NODE_ENV'] === 'production' && issuer.protocol !== 'https:') {
    throw new Error('OIDC_ISSUER must use HTTPS in production.');
  }
  if (parsed.data.jwksUri) {
    const jwks = new URL(parsed.data.jwksUri);
    if (process.env['NODE_ENV'] === 'production' && jwks.protocol !== 'https:') {
      throw new Error('OIDC_JWKS_URI must use HTTPS in production.');
    }
    if (jwks.protocol !== 'https:' && !loopback) {
      throw new Error('OIDC_JWKS_URI must use HTTPS except for local development.');
    }
  }
  return parsed.data;
}

const DiscoverySchema = z.object({
  issuer: z.url(),
  jwks_uri: z.url(),
});

async function discoverJwksUri(config: AuthConfig): Promise<string> {
  if (config.jwksUri) return config.jwksUri;
  const discoveryUrl = `${config.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
  const response = await fetch(discoveryUrl, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(config.discoveryTimeoutMs),
  });
  if (!response.ok) {
    throw new Error(`OIDC discovery failed with HTTP ${response.status} at ${discoveryUrl}`);
  }
  const discovery = DiscoverySchema.parse(await response.json());
  // The metadata document must describe the issuer we already trust.
  if (discovery.issuer !== config.issuer) {
    throw new Error(`OIDC discovery issuer mismatch: expected ${config.issuer}, received ${discovery.issuer}`);
  }
  const jwks = new URL(discovery.jwks_uri);
  const issuer = new URL(config.issuer);
  const loopback = issuer.hostname === 'localhost' || issuer.hostname === '127.0.0.1' || issuer.hostname === '[::1]';
  if (jwks.protocol !== 'https:' && !(loopback && process.env['NODE_ENV'] !== 'production')) {
    throw new Error('Discovered OIDC JWKS URI must use HTTPS except for local development.');
  }
  return discovery.jwks_uri;
}

export type TokenVerifier = {
  verify: (token: string) => Promise<Principal>;
};

/**
 * Create a verifier bound to one trusted issuer. Keys are fetched only from the
 * discovered/pinned JWKS URI, so a token cannot redirect key lookup via `jku`/`x5u`.
 */
export async function createTokenVerifier(config: AuthConfig = loadAuthConfig()): Promise<TokenVerifier> {
  const jwksUri = await discoverJwksUri(config);
  const jwks = createRemoteJWKSet(new URL(jwksUri), {
    timeoutDuration: config.discoveryTimeoutMs,
    cooldownDuration: 30_000,
    cacheMaxAge: 10 * 60_000,
  });

  return {
    async verify(token: string): Promise<Principal> {
      const { payload, protectedHeader } = await jwtVerify(token, jwks, {
        issuer: config.issuer,
        audience: config.audience,
        algorithms: config.algorithms,
        clockTolerance: config.clockToleranceSeconds,
        requiredClaims: ['iss', 'sub', 'aud', 'exp', 'iat', 'jti', 'client_id'],
      });

      // RFC 9068 requires the explicit access-token type. Both registered
      // spellings are accepted; an ID token ("JWT") or missing type is rejected.
      const tokenType = protectedHeader.typ;
      const normalizedType = typeof tokenType === 'string' ? tokenType.toLowerCase() : '';
      if (normalizedType !== 'at+jwt' && normalizedType !== 'application/at+jwt') {
        throw new Error(`Unexpected token type: ${tokenType ?? 'missing'}`);
      }

      if (typeof payload['iat'] !== 'number' || !Number.isInteger(payload['iat'])) {
        throw new Error('Token has an invalid "iat" claim');
      }
      const now = Math.floor(Date.now() / 1_000);
      if (payload['iat'] > now + config.clockToleranceSeconds) {
        throw new Error('Token was issued in the future');
      }
      if (now - payload['iat'] > config.maxTokenAgeSeconds + config.clockToleranceSeconds) {
        throw new Error('Token exceeds the configured maximum age');
      }

      const subject = requireStringClaim(payload, 'sub');
      const clientId = requireStringClaim(payload, 'client_id');
      requireStringClaim(payload, 'jti');
      const tenantId = requireStringClaim(payload, config.tenantClaim);
      const scopes = readScopes(payload, config.scopeClaim);

      return { subject, tenantId, scopes, issuer: config.issuer, clientId };
    },
  };
}

function requireStringClaim(payload: JWTPayload, claim: string): string {
  const value = payload[claim];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Token is missing a usable "${claim}" claim`);
  }
  return value;
}

function readScopes(payload: JWTPayload, scopeClaim: string): string[] {
  const raw = payload[scopeClaim];
  if (typeof raw === 'string') return raw.split(/\s+/).filter(Boolean);
  if (Array.isArray(raw)) return raw.filter((entry): entry is string => typeof entry === 'string');
  return [];
}

export function hasScope(principal: Principal, requiredScope: string): boolean {
  return principal.scopes.includes(requiredScope);
}

type AuthGuardOptions = {
  verifier: TokenVerifier;
  requiredScope: string;
  onDenied?: (request: FastifyRequest, reason: string) => void;
};

/**
 * Fastify preHandler that authenticates a bearer access token and enforces one
 * route scope. Returns 401 for an unusable credential and 403 for a valid
 * identity without the required permission.
 */
export function createAuthGuard(options: AuthGuardOptions) {
  return async function authGuard(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const header = request.headers.authorization;
    const match = typeof header === 'string' ? /^Bearer ([^\s]+)$/i.exec(header) : null;
    if (!match) {
      reply.header('www-authenticate', 'Bearer realm="incident-triage"');
      await reply.code(401).send({ error: 'authentication_required' });
      return;
    }

    const token = match[1];
    if (!token || token.length > 8_192) {
      reply.header('www-authenticate', 'Bearer error="invalid_token"');
      await reply.code(401).send({ error: 'invalid_token' });
      return;
    }

    let principal: Principal;
    try {
      principal = await options.verifier.verify(token);
    } catch (error) {
      options.onDenied?.(request, error instanceof Error ? error.message : 'token verification failed');
      reply.header('www-authenticate', 'Bearer error="invalid_token"');
      await reply.code(401).send({ error: 'invalid_token' });
      return;
    }

    if (!hasScope(principal, options.requiredScope)) {
      options.onDenied?.(request, `missing scope ${options.requiredScope}`);
      await reply.code(403).send({ error: 'insufficient_scope', requiredScope: options.requiredScope });
      return;
    }

    request.principal = principal;
  };
}

export function getPrincipal(request: FastifyRequest): Principal {
  const principal = request.principal;
  if (!principal) throw new Error('Authenticated principal is required for this operation.');
  return principal;
}
