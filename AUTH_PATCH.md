# OIDC/JWT authentication patch

This patch adds bearer access-token verification, per-route scopes, and tenant-scoped data access to the Fastify API. It is applied in the working tree; the files below are the review surface.

## Files changed

| File | Change |
|---|---|
| `src/api/auth.ts` | New. Configuration loader, issuer-bound JWKS discovery, access-token verification, scope guard, principal type. |
| `src/api/server.ts` | Routes now require authentication and scopes; lookups filter by tenant; rate limiting keys on identity plus IP; trust-proxy and body-limit configuration; generic client errors. |
| `src/agent/triageAgent.ts` | `run()` and `draftPendingTicket()` accept tenant/actor ownership; run creation stores it; draft lookup filters on it. |
| `src/mcp/server.ts` | Ticket draft requires tenant/actor context and writes them to `incidents` and `audit_logs`. |
| `src/db/schema.ts` | `tenant_id` on `triage_runs`, `incidents`, `audit_logs`, with tenant indexes; `actor` on `triage_runs`. |
| `drizzle/0003_abandoned_nextwave.sql` | Adds run tenant/actor columns, backfilling `legacy:unowned` / `legacy:unknown` before dropping defaults. |
| `drizzle/0004_married_pretty_boy.sql` | Adds incident and audit tenant columns with the same backfill pattern. |
| `src/evals/runEval.ts` | Eval runs are tagged `eval-suite` / `eval-runner`. |
| `.env.example`, `docker-compose.yml`, `README.md` | New configuration, local-only demo token, and documentation. |
| `package.json`, `package-lock.json` | Adds `jose` for JWT/JWKS verification. |

## Verification flow

1. Parse `Authorization: Bearer <token>`; reject anything else with `401` and a `WWW-Authenticate` challenge.
2. Verify the JWS with keys from the configured JWKS only: issuer-bound discovery or `OIDC_JWKS_URI`, fixed `OIDC_ALLOWED_ALGORITHMS`, no `none`, no HMAC, no `jku`/`x5u` following.
3. Require `typ` of `at+jwt` or `application/at+jwt`. An OIDC ID token (`typ: JWT`) is rejected so an authentication artifact cannot be replayed as an API credential.
4. Require `iss`, `sub`, `aud`, `exp`, `iat`, `jti`, `client_id`. Match `iss` exactly and require `aud` to contain the configured API audience. Enforce `exp` with a small clock tolerance, reject future `iat`, and cap total token age.
5. Require the route scope: `triage:run`, `triage:read`, or `triage:ticket` (configurable). Missing scope is `403`, not `401`.
6. Derive tenant and actor from claims only. Run lookup and ticket draft filter on `tenant_id`; a cross-tenant ID returns `404` so it cannot be used to probe existence.

Startup fails closed when `OIDC_ISSUER` or `OIDC_AUDIENCE` is missing. `AUTH_MODE=dev-insecure` is the only bypass; it is rejected when `NODE_ENV=production` and accepts a fake token of the form `subject:tenant`.

## Configuration added

`OIDC_ISSUER`, `OIDC_AUDIENCE`, `OIDC_JWKS_URI`, `OIDC_ALLOWED_ALGORITHMS`, `OIDC_TENANT_CLAIM`, `OIDC_SCOPE_CLAIM`, `OIDC_CLOCK_TOLERANCE_SECONDS`, `OIDC_MAX_TOKEN_AGE_SECONDS`, `OIDC_DISCOVERY_TIMEOUT_MS`, `TRIAGE_SCOPE_RUN`, `TRIAGE_SCOPE_READ`, `TRIAGE_SCOPE_TICKET`, `READ_RATE_LIMIT_PER_MINUTE`, `TRUST_PROXY`, `HTTP_BODY_LIMIT_BYTES`, `AUTH_MODE`.

## Checks run

- `npm run typecheck` and `npm run build` pass under the project's strict settings.
- A local RS256 issuer served discovery and JWKS. A correctly signed access token verified and yielded tenant `acme`. Wrong audience, `typ: JWT`, and a missing tenant claim were each rejected.
- Fastify `inject` against the guard returned `401` with no header, `401` for an invalid token, and `403` when the required scope was absent.

Not run here: a live PostgreSQL migration, a full container start, and an end-to-end request against a real identity provider. The migration SQL is written to be safe on existing rows, but it should be applied to a copy of production data before rollout.

## Known limits

- Scopes are checked, but there is no role model beyond them; map roles to scopes at the identity provider.
- Revocation is not checked per request. Token age is capped instead; shorten the cap or add introspection if revocation latency matters.
- The MCP `draftIncidentTicket` tool trusts the tenant/actor passed by the agent process. The stdio entrypoint takes `MCP_TENANT_ID` and `MCP_ACTOR_ID` from the environment, which is suitable for a single-tenant local server but not for multi-tenant use without an authenticated transport.
- Rate limiting remains a fixed window and fails closed with `503` when Redis is unavailable.
