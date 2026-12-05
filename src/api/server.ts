import 'dotenv/config';
import { createHash } from 'node:crypto';
import Fastify, { FastifyReply, FastifyRequest } from 'fastify';
import { Redis } from 'ioredis';
import { and, eq, sql } from 'drizzle-orm';
import { db, pool } from '../db/client.js';
import { triageRuns } from '../db/schema.js';
import { TriageAgent, type RunOwnership } from '../agent/triageAgent.js';
import { createAuthGuard, createTokenVerifier, getPrincipal, type Principal, type TokenVerifier } from './auth.js';
import {
  DraftTicketConfirmationSchema,
  TriageRequestSchema,
  TriageRunParamsSchema,
} from './schemas.js';

const isProduction = process.env['NODE_ENV'] === 'production';

function trustProxySetting(): boolean | string[] {
  const raw = process.env['TRUST_PROXY']?.trim();
  if (!raw) return false;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return raw.split(',').map((entry) => entry.trim()).filter(Boolean);
}

const app = Fastify({
  logger: { level: process.env['LOG_LEVEL'] ?? 'info' },
  trustProxy: trustProxySetting(),
  bodyLimit: Number(process.env['HTTP_BODY_LIMIT_BYTES'] ?? 64 * 1024),
});
const redis = new Redis(process.env['REDIS_URL'] ?? 'redis://localhost:6379', {
  lazyConnect: true,
  maxRetriesPerRequest: 1,
  connectTimeout: 3_000,
});
const triageAgent = new TriageAgent();

const SCOPES = {
  run: process.env['TRIAGE_SCOPE_RUN'] ?? 'triage:run',
  read: process.env['TRIAGE_SCOPE_READ'] ?? 'triage:read',
  ticket: process.env['TRIAGE_SCOPE_TICKET'] ?? 'triage:ticket',
} as const;

app.get('/health/live', async () => ({ status: 'ok' }));

app.get('/health/ready', async (_request, reply) => {
  const checks: Record<string, 'ok' | 'error'> = { postgres: 'error', redis: 'error' };
  try {
    await db.execute(sql`select 1`);
    checks['postgres'] = 'ok';
  } catch (error) {
    app.log.error({ err: error }, 'PostgreSQL readiness check failed');
  }
  try {
    if (redis.status === 'wait') await redis.connect();
    await redis.ping();
    checks['redis'] = 'ok';
  } catch (error) {
    app.log.error({ err: error }, 'Redis readiness check failed');
  }
  const ready = Object.values(checks).every((check) => check === 'ok');
  return reply.code(ready ? 200 : 503).send({ status: ready ? 'ready' : 'not_ready', checks });
});

/**
 * Two counters per request: one bound to the authenticated tenant+subject and
 * one bound to the client IP. The identity counter stops one tenant consuming
 * the model budget; the IP counter still limits unauthenticated retry floods.
 */
async function enforceRateLimit(
  request: FastifyRequest,
  reply: FastifyReply,
  options: { bucket: string; perMinute: number },
): Promise<void> {
  const windowSeconds = 60;
  const window = Math.floor(Date.now() / (windowSeconds * 1_000));
  const principal = request.principal;
  const identityDigest = principal
    ? createHash('sha256').update(`${principal.tenantId}\u0000${principal.subject}`).digest('hex')
    : null;
  const identityKey = identityDigest
    ? `rate:${options.bucket}:identity:${identityDigest}:${window}`
    : `rate:${options.bucket}:ip:${request.ip}:${window}`;
  const ipKey = `rate:${options.bucket}:ip:${request.ip}:${window}`;
  const keys = identityKey === ipKey ? [identityKey] : [identityKey, ipKey];

  try {
    if (redis.status === 'wait') await redis.connect();
    const counts = await redis.eval(
      "local out={} for i,k in ipairs(KEYS) do local n=redis.call('INCR',k) if n==1 then redis.call('EXPIRE',k,ARGV[1]) end out[i]=n end return out",
      keys.length,
      ...keys,
      String(windowSeconds),
    ) as number[];
    const exceeded = counts.some((count) => Number(count) > options.perMinute);
    if (exceeded) {
      const retryAfter = windowSeconds - Math.floor((Date.now() / 1_000) % windowSeconds);
      return reply.header('retry-after', String(retryAfter)).code(429).send({
        error: 'rate_limit_exceeded',
        message: `Limit is ${options.perMinute} requests per minute for this client.`,
        retryAfterSeconds: retryAfter,
      });
    }
  } catch (error) {
    request.log.error({ err: error }, 'Redis rate limiter unavailable');
    return reply.code(503).send({ error: 'rate_limiter_unavailable' });
  }
}

function ownershipOf(principal: Principal): RunOwnership {
  return { tenantId: principal.tenantId, actor: `${principal.issuer}#${principal.subject}` };
}

function scopedRateLimit(bucket: string, envKey: string, fallback: number) {
  return (request: FastifyRequest, reply: FastifyReply): Promise<void> =>
    enforceRateLimit(request, reply, {
      bucket,
      perMinute: Number(process.env[envKey] ?? fallback),
    });
}

function buildVerifier(): Promise<TokenVerifier> {
  if (process.env['AUTH_MODE'] === 'dev-insecure') {
    if (isProduction) {
      throw new Error('AUTH_MODE=dev-insecure is forbidden when NODE_ENV=production.');
    }
    app.log.warn('AUTH_MODE=dev-insecure: bearer tokens are NOT verified. Local development only.');
    return Promise.resolve({
      async verify(token: string): Promise<Principal> {
        const [subject = 'local-dev', tenantId = 'local-dev'] = token.split(':');
        return { subject, tenantId, scopes: Object.values(SCOPES), issuer: 'dev-insecure', clientId: null };
      },
    });
  }
  return createTokenVerifier();
}

const start = async (): Promise<void> => {
  const verifier = await buildVerifier();
  const runGuard = createAuthGuard({
    verifier,
    requiredScope: SCOPES.run,
    onDenied: (request, reason) => request.log.warn({ reason }, 'Triage request denied'),
  });
  const readGuard = createAuthGuard({
    verifier,
    requiredScope: SCOPES.read,
    onDenied: (request, reason) => request.log.warn({ reason }, 'Run lookup denied'),
  });
  const ticketGuard = createAuthGuard({
    verifier,
    requiredScope: SCOPES.ticket,
    onDenied: (request, reason) => request.log.warn({ reason }, 'Ticket draft denied'),
  });

  app.post('/api/v1/triage', {
    preHandler: [runGuard, scopedRateLimit('triage', 'TRIAGE_RATE_LIMIT_PER_MINUTE', 10)],
  }, async (request, reply) => {
    const parsed = TriageRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'invalid_request',
        issues: parsed.error.issues.map((issue) => ({ path: issue.path, code: issue.code, message: issue.message })),
      });
    }
    try {
      const principal = getPrincipal(request);
      const run = await triageAgent.run(parsed.data, ownershipOf(principal));
      return reply.code(run.status === 'SUCCEEDED' ? 201 : 502).send(run);
    } catch (error) {
      request.log.error({ err: error }, 'Unable to start triage run');
      return reply.code(503).send({ error: 'triage_unavailable', requestId: request.id });
    }
  });

  app.get('/api/v1/triage/:runId', {
    preHandler: [readGuard, scopedRateLimit('read', 'READ_RATE_LIMIT_PER_MINUTE', 60)],
  }, async (request, reply) => {
    const params = TriageRunParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: 'invalid_path', issues: params.error.issues });
    }
    try {
      const principal = getPrincipal(request);
      const [run] = await db.select().from(triageRuns)
        .where(and(eq(triageRuns.id, params.data.runId), eq(triageRuns.tenantId, principal.tenantId)))
        .limit(1);
      if (!run) return reply.code(404).send({ error: 'triage_run_not_found' });
      return reply.send(run);
    } catch (error) {
      request.log.error({ err: error }, 'Unable to read triage run');
      return reply.code(503).send({ error: 'database_unavailable', requestId: request.id });
    }
  });

  app.post('/api/v1/triage/:runId/draft-ticket', {
    preHandler: [ticketGuard, scopedRateLimit('ticket', 'TRIAGE_RATE_LIMIT_PER_MINUTE', 10)],
  }, async (request, reply) => {
    const params = TriageRunParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: 'invalid_path', issues: params.error.issues });
    }
    const confirmation = DraftTicketConfirmationSchema.safeParse(request.body);
    if (!confirmation.success) {
      return reply.code(400).send({
        error: 'explicit_confirmation_required',
        message: 'Send { "confirmPendingApproval": true } to create a PENDING_APPROVAL ticket. This does not approve or execute a fix.',
        issues: confirmation.error.issues,
      });
    }
    try {
      const principal = getPrincipal(request);
      const ticket = await triageAgent.draftPendingTicket(params.data.runId, ownershipOf(principal));
      request.log.info({ runId: params.data.runId, actor: principal.subject, tenantId: principal.tenantId }, 'Pending ticket drafted');
      return reply.code(201).send(ticket);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to draft ticket.';
      request.log.error({ err: error, runId: params.data.runId }, 'Ticket draft failed');
      if (message.includes('required before drafting')) return reply.code(409).send({ error: 'triage_report_required' });
      if (message.includes('not found')) return reply.code(404).send({ error: 'triage_run_not_found' });
      return reply.code(503).send({ error: 'ticket_draft_unavailable', requestId: request.id });
    }
  });

  const port = Number(process.env['PORT'] ?? 3000);
  const host = process.env['HOST'] ?? '0.0.0.0';
  await app.listen({ port, host });
};

const close = async (): Promise<void> => {
  await app.close();
  if (redis.status !== 'end') await redis.quit().catch(() => undefined);
  await pool.end();
};

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void close().finally(() => process.exit(0));
  });
}

start().catch((error: unknown) => {
  app.log.error({ err: error }, 'API startup failed');
  process.exitCode = 1;
});
