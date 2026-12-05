# MCP-Enabled Incident Triage & Workflow Agent

A strict TypeScript / Node.js 22+ incident triage service. It connects a Fastify API to a PostgreSQL 16 + pgvector database, Redis rate limiting, a local MCP tool server, and a two-stage Vercel AI SDK workflow. Incident tickets are only drafted as `PENDING_APPROVAL`; proposed remediations are never executed.

<p align="center">
  <a href="https://skillicons.dev">
    <img src="https://skillicons.dev/icons?i=ts,nodejs,fastify,openai,postgres,redis,docker,git,github&perline=5&theme=dark" />
  </a>
</p>

## Project layout

```text
src/
  agent/triageAgent.ts     Stateful orchestration, retries, Zod model outputs, telemetry
  api/server.ts           Fastify health, triage, run lookup, and guarded ticket routes
  api/schemas.ts          Strict Zod HTTP request and confirmation schemas
  db/client.ts            Typed Drizzle client and PostgreSQL pool
  db/schema.ts            incidents, audit_logs, telemetry_logs, triage_runs, pgvector
  evals/runEval.ts        15 synthetic scenarios and aggregate evaluation metrics
  mcp/server.ts           Four MCP tools plus realistic mock logs, commits, and issues
drizzle/                  Committed SQL migrations
Dockerfile
docker-compose.yml
package.json
tsconfig.json
```

## Start the service

```bash
cp .env.example .env
# Set OPENAI_API_KEY in .env before submitting triage requests.
docker compose up --build
```

Compose starts the API, PostgreSQL with pgvector, and Redis. The app applies committed Drizzle migrations before serving requests. The API exposes liveness at `http://localhost:3000/health/live` and readiness at `http://localhost:3000/health/ready`. The sample database credentials are for local development only.

The standalone MCP server can also be launched over stdio for MCP Inspector or an MCP host:

```bash
npm install
npm run dev:mcp
```

The API agent uses the official MCP client and the existing MCP server through an in-process transport, so tool calls follow the same schema-validated MCP boundary without spawning a child process per request.

## HTTP API

`POST /api/v1/triage` validates a strict JSON body, runs the log-filter and diagnosis stages, persists run state, and returns the structured report. Example:

```bash
curl -X POST http://localhost:3000/api/v1/triage \
  -H 'authorization: Bearer local-dev:local-dev' \
  -H 'content-type: application/json' \
  -d '{
    "summary": "Payment charge requests are returning 503 due to database connection exhaustion.",
    "service": "payments-api",
    "repo": "acme/payments-api",
    "level": "error",
    "timeWindow": "15m",
    "issueQuery": "payment database pool",
    "includeCommits": true,
    "includeIssues": true
  }'
```

All three routes require a bearer **access token** issued by the configured OIDC provider. The token must have `typ` `at+jwt` (or `application/at+jwt`), the configured `OIDC_ISSUER`, this API's `OIDC_AUDIENCE`, valid `exp`/`iat`, `sub`, `client_id`, `jti`, and a tenant claim named by `OIDC_TENANT_CLAIM` (default `tenant_id`). Token age is capped by `OIDC_MAX_TOKEN_AGE_SECONDS` (default one hour). Routes also require a scope: `triage:run`, `triage:read`, and `triage:ticket` by default.

```bash
# Production: use an OIDC access token issued for incident-triage-api.
curl -X POST http://localhost:3000/api/v1/triage \
  -H "authorization: Bearer $ACCESS_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"summary":"Payment charge requests are returning 503 due to database connection exhaustion.","service":"payments-api","repo":"acme/payments-api"}'

# Local-only demo when AUTH_MODE=dev-insecure and NODE_ENV=development:
# use `-H 'authorization: Bearer local-dev:local-dev'` instead.
```

`GET /api/v1/triage/:runId` retrieves the persisted run, phase, evidence, model/tool metrics, and report. `POST /api/v1/triage/:runId/draft-ticket` requires the explicit body `{"confirmPendingApproval":true}`. It creates only a pending approval record and an audit entry; it does not approve or execute a fix.

Runs are stored with the authenticated `tenant_id` and actor. Lookups and ticket drafts filter on both the run ID and the caller's tenant, so a valid token from one tenant cannot read or draft against another tenant's run; a cross-tenant ID returns `404`. Rate limits use two Redis counters per request: one keyed by tenant and subject, and one keyed by client IP (`TRIAGE_RATE_LIMIT_PER_MINUTE` for triage and ticket drafts, `READ_RATE_LIMIT_PER_MINUTE` for run lookups). Missing or invalid credentials return `401`; a valid token without the required scope returns `403`.

Invalid JSON fields, invalid UUIDs, and absent ticket confirmation are rejected by Zod validation. Triage requests return HTTP 201 on success, 502 for a completed-but-failed run, and 503 when a required service or model credential is unavailable.

### Authentication configuration

The API fails closed: startup throws if `OIDC_ISSUER` or `OIDC_AUDIENCE` is missing, unless `AUTH_MODE=dev-insecure` is set for local development (rejected when `NODE_ENV=production`). Set `OIDC_JWKS_URI` to pin key lookup, or leave it blank to use OIDC discovery; discovery must return the same issuer. Signing keys are cached from that JWKS only, so token `jku`/`x5u` headers are never followed. `OIDC_ALLOWED_ALGORITHMS` defaults to `RS256` and accepts only configured asymmetric algorithms; `none` and HMAC algorithms are rejected.

If the API sits behind a load balancer, set `TRUST_PROXY` to that proxy's address list so `request.ip` is trustworthy; do not enable it for arbitrary clients. Client responses no longer echo dependency exception text; use the returned `requestId` with server logs.

## Agent stages and observability

The agent first calls `searchLogs`, then routes candidates to the fast model configured by `OPENAI_MODEL_FAST`. It can call `getRecentCommits` and `getOpenIssues` according to the request flags, then sends selected evidence to the reasoning model configured by `OPENAI_MODEL_REASONING`. Both stages use Vercel AI SDK structured generation with Zod schemas. MCP tool calls and model attempts use bounded exponential backoff. Every model attempt records latency and token counts in `telemetry_logs`; the MCP server records tool operation, result status, and latency. Cost is reported only when per-million-token rates are configured in `.env`.

Triage requests, phase checkpoints, results, and errors are stored in `triage_runs`, so a completed run can be retrieved after the request. The report includes source references for evidence and recommends fixes without applying them.

## Run the evaluation suite

Set `OPENAI_API_KEY` and `DATABASE_URL`, ensure PostgreSQL/Redis are running and migrations have been applied, then run:

```bash
npm install
npm run evals
```

The runner executes exactly 15 synthetic scenarios with bounded concurrency. It reports tool-call set accuracy, rubric-based root-cause accuracy, nearest-rank p95 and mean latency, total input/output tokens, and estimated token cost. Root-cause accuracy is a deterministic keyword/evidence rubric proxy, not an independent semantic judge. Each scenario also persists a normal triage run; aggregate metrics are recorded in `telemetry_logs` as `eval.run`. Set `EVAL_OUTPUT_PATH=reports/latest-eval.json` to save the detailed JSON report. This performs real model calls and may incur provider charges.

## Database workflow

```bash
npm install
npm run db:generate
npm run db:migrate
npm run typecheck
npm run build
```

Use `db:push` only for disposable local prototyping. Commit generated SQL and apply it through `db:migrate` in deployment. `incidents.embedding` is a nullable 1536-dimensional pgvector column with an HNSW cosine-similarity index. The first migration enables the `vector` extension; `triage_runs` is an additional durable checkpoint table for stateful orchestration.
