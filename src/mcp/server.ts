import 'dotenv/config';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';
import { db, isDatabaseConfigured } from '../db/client.js';
import { auditLogs, incidents, telemetryLogs } from '../db/schema.js';

const levels = ['debug', 'info', 'warn', 'error'] as const;
const severities = ['SEV1', 'SEV2', 'SEV3', 'SEV4'] as const;
const timeWindows = ['15m', '1h', '24h', '7d'] as const;

const SearchLogsInput = z.object({
  service: z.string().trim().min(1).max(80).describe('Service name, such as payments-api or checkout-worker'),
  level: z.enum(levels).describe('Log severity to match exactly'),
  timeWindow: z.enum(timeWindows).describe('Relative lookback window: 15m, 1h, 24h, or 7d'),
});

const RecentCommitsInput = z.object({
  repo: z.string().trim().min(1).max(120).describe('Repository name or owner/repository slug'),
  limit: z.number().int().min(1).max(20).describe('Maximum number of recent commits to return (1-20)'),
});

const OpenIssuesInput = z.object({
  query: z.string().trim().min(1).max(120).describe('Words or phrase to search across open issue titles and descriptions'),
});

const DraftIncidentTicketInput = z.object({
  title: z.string().trim().min(8).max(160),
  rootCause: z.string().trim().min(20).max(4_000),
  severity: z.enum(severities),
  proposedFix: z.string().trim().min(20).max(4_000),
});

export type McpOwnership = {
  tenantId: string;
  actor: string;
};

type LogEntry = {
  service: string;
  level: (typeof levels)[number];
  minutesAgo: number;
  message: string;
  traceId: string;
};

const mockLogs: LogEntry[] = [
  { service: 'payments-api', level: 'error', minutesAgo: 4, message: 'POST /v1/charge returned 503: upstream connection pool exhausted', traceId: 'trc-pay-8f19' },
  { service: 'payments-api', level: 'error', minutesAgo: 6, message: 'PrismaClientKnownRequestError: remaining connection slots are reserved for superuser connections', traceId: 'trc-pay-8f20' },
  { service: 'payments-api', level: 'warn', minutesAgo: 9, message: 'Database checkout wait exceeded 2000ms (pool max=12, active=12, idle=0)', traceId: 'trc-pay-8f21' },
  { service: 'payments-api', level: 'info', minutesAgo: 16, message: 'Deployment payments-api@2026.12.04.3 completed in us-east-1', traceId: 'trc-pay-8f22' },
  { service: 'checkout-worker', level: 'error', minutesAgo: 12, message: 'Retry budget exhausted for order ord_7d2; payment authorization timed out', traceId: 'trc-chk-a102' },
  { service: 'checkout-worker', level: 'warn', minutesAgo: 20, message: 'Queue consumer lag is 1840 messages (threshold=1000)', traceId: 'trc-chk-a103' },
  { service: 'catalog-api', level: 'error', minutesAgo: 42, message: 'Redis read timeout for key product:SKU-942; serving stale cache entry', traceId: 'trc-cat-2bb1' },
  { service: 'catalog-api', level: 'info', minutesAgo: 50, message: 'Cache hit ratio fell to 61% over the last five minutes', traceId: 'trc-cat-2bb2' },
  { service: 'identity-api', level: 'debug', minutesAgo: 75, message: 'JWT keyset cache refreshed successfully (kid=key-2026-11)', traceId: 'trc-id-309a' },
  { service: 'payments-api', level: 'debug', minutesAgo: 180, message: 'Health check passed; database pool active=2 idle=10', traceId: 'trc-pay-8f02' },
  { service: 'checkout-worker', level: 'info', minutesAgo: 720, message: 'Worker autoscaled from 4 to 8 replicas after queue depth exceeded 500', traceId: 'trc-chk-9ea0' },
  { service: 'payments-api', level: 'error', minutesAgo: 2_800, message: 'TLS certificate renewal failed: ACME endpoint returned 429', traceId: 'trc-pay-c771' },
];

const mockCommits = [
  { repo: 'acme/payments-api', sha: 'c91a7de', author: 'Mira Chen', date: '2026-12-04T23:42:11.000Z', message: 'feat(db): add per-request transaction wrapper for charge flow' },
  { repo: 'acme/payments-api', sha: '8d40bc2', author: 'Jon Bell', date: '2026-12-04T21:18:44.000Z', message: 'perf(pool): tune connection pool defaults for regional workers' },
  { repo: 'acme/payments-api', sha: 'f17e109', author: 'Mira Chen', date: '2026-12-04T18:06:02.000Z', message: 'fix(retry): preserve idempotency key after gateway timeout' },
  { repo: 'acme/payments-api', sha: '1a5e60f', author: 'A. Patel', date: '2026-12-03T16:29:30.000Z', message: 'chore(config): reduce database pool max from 24 to 12' },
  { repo: 'acme/checkout-worker', sha: 'be725c1', author: 'Jon Bell', date: '2026-12-04T22:15:40.000Z', message: 'fix(queue): back off on payment gateway 503 responses' },
  { repo: 'acme/checkout-worker', sha: '7c90df3', author: 'A. Patel', date: '2026-12-04T15:08:13.000Z', message: 'feat(metrics): export consumer lag histogram' },
  { repo: 'acme/catalog-api', sha: '5a98011', author: 'Eli Wong', date: '2026-12-04T20:31:29.000Z', message: 'fix(cache): fall back to stale product data on Redis timeout' },
];

const mockIssues = [
  { id: 'INC-4821', title: 'Payment API elevated 5xx after pool limit change', body: 'Reports of charge requests failing with database connection exhaustion after pool max was reduced to 12.', labels: ['payments', 'database', 'SEV2'], updatedAt: '2026-12-05T00:48:00.000Z' },
  { id: 'INC-4818', title: 'Checkout worker retry backlog increasing', body: 'Gateway 503s and timeout retries have increased queue consumer lag above the alert threshold.', labels: ['checkout', 'queue', 'SEV2'], updatedAt: '2026-12-05T00:35:00.000Z' },
  { id: 'INC-4799', title: 'Catalog Redis timeout and stale responses', body: 'Intermittent Redis latency causes catalog cache misses; stale-if-error behavior is active.', labels: ['catalog', 'redis', 'SEV3'], updatedAt: '2026-12-04T21:10:00.000Z' },
  { id: 'INC-4760', title: 'Database connection pool saturation during deploy', body: 'Investigate connection lifetime settings and aggregate pool sizing across all replicas.', labels: ['database', 'platform'], updatedAt: '2026-12-03T11:22:00.000Z' },
  { id: 'INC-4702', title: 'Idempotency key missing on gateway retry path', body: 'A prior retry regression may duplicate authorization attempts when an upstream timeout occurs.', labels: ['payments', 'retry'], updatedAt: '2026-11-30T14:05:00.000Z' },
];

const windowToMinutes: Record<(typeof timeWindows)[number], number> = {
  '15m': 15,
  '1h': 60,
  '24h': 1_440,
  '7d': 10_080,
};

function safeRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return { value };
}

async function writeTelemetry(
  operation: string,
  input: unknown,
  status: 'success' | 'error',
  latencyMs: number,
): Promise<void> {
  if (!isDatabaseConfigured) return;
  await db.insert(telemetryLogs).values({
    source: 'mcp',
    operation,
    status,
    latencyMs,
    details: { inputFields: Object.keys(safeRecord(input)) },
  });
}

async function instrument<T>(
  operation: string,
  input: unknown,
  execute: () => Promise<T>,
): Promise<T | { content: [{ type: 'text'; text: string }]; isError: true }> {
  const startedAt = performance.now();
  let status: 'success' | 'error' = 'success';
  try {
    const result = await execute();
    if (typeof result === 'object' && result !== null && 'isError' in result && result.isError === true) {
      status = 'error';
    }
    return result;
  } catch (error) {
    status = 'error';
    const message = error instanceof Error ? error.message : 'Unexpected tool failure';
    return { content: [{ type: 'text', text: message }], isError: true };
  } finally {
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    try {
      await writeTelemetry(operation, input, status, latencyMs);
    } catch (error) {
      // Never corrupt MCP stdout or turn an otherwise successful read-only lookup into a failure.
      console.error('Failed to persist MCP telemetry:', error instanceof Error ? error.message : error);
    }
  }
}

export function createMcpServer(ownership?: McpOwnership): McpServer {
  const server = new McpServer({ name: 'incident-triage', version: '0.1.0' });

  server.registerTool(
    'searchLogs',
    {
      title: 'Search service logs',
      description: 'Search recent mock operational logs by service, exact severity, and relative time window.',
      inputSchema: SearchLogsInput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (input) => instrument('searchLogs', input, async () => {
      const maxAge = windowToMinutes[input.timeWindow];
      const now = Date.now();
      const matches = mockLogs
        .filter((log) => log.service.toLowerCase() === input.service.toLowerCase())
        .filter((log) => log.level === input.level)
        .filter((log) => log.minutesAgo <= maxAge)
        .map((log) => ({
          service: log.service,
          level: log.level,
          timestamp: new Date(now - log.minutesAgo * 60_000).toISOString(),
          message: log.message,
          traceId: log.traceId,
        }));
      return { content: [{ type: 'text' as const, text: JSON.stringify({ count: matches.length, logs: matches }, null, 2) }] };
    }),
  );

  server.registerTool(
    'getRecentCommits',
    {
      title: 'Get recent repository commits',
      description: 'Return mock recent git commits for a repository. Matches either the full slug or its repository name.',
      inputSchema: RecentCommitsInput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (input) => instrument('getRecentCommits', input, async () => {
      const normalizedRepo = input.repo.toLowerCase();
      const matches = mockCommits
        .filter((commit) => commit.repo.toLowerCase() === normalizedRepo || commit.repo.split('/').at(-1) === normalizedRepo)
        .slice(0, input.limit);
      return { content: [{ type: 'text' as const, text: JSON.stringify({ repo: input.repo, count: matches.length, commits: matches }, null, 2) }] };
    }),
  );

  server.registerTool(
    'getOpenIssues',
    {
      title: 'Search open issues',
      description: 'Search mock open incident/issues by matching query terms against titles, descriptions, and labels.',
      inputSchema: OpenIssuesInput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (input) => instrument('getOpenIssues', input, async () => {
      const terms = input.query.toLowerCase().split(/\s+/).filter(Boolean);
      const matches = mockIssues.filter((issue) => {
        const searchable = `${issue.id} ${issue.title} ${issue.body} ${issue.labels.join(' ')}`.toLowerCase();
        return terms.some((term) => searchable.includes(term));
      });
      return { content: [{ type: 'text' as const, text: JSON.stringify({ query: input.query, count: matches.length, issues: matches }, null, 2) }] };
    }),
  );

  server.registerTool(
    'draftIncidentTicket',
    {
      title: 'Draft incident ticket for approval',
      description: 'Create a PENDING_APPROVAL incident record and audit entry. This tool never executes a live fix, deployment, or infrastructure change.',
      inputSchema: DraftIncidentTicketInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (input) => instrument('draftIncidentTicket', input, async () => {
      if (!isDatabaseConfigured) {
        throw new Error('DATABASE_URL is not configured. Start PostgreSQL with `docker compose up -d postgres` before drafting a ticket.');
      }
      if (!ownership?.tenantId || !ownership.actor) {
        throw new Error('Authenticated tenant and actor context is required to draft an incident ticket.');
      }
      const incidentId = await db.transaction(async (tx) => {
        const [created] = await tx.insert(incidents).values({
          tenantId: ownership.tenantId,
          title: input.title,
          rootCause: input.rootCause,
          severity: input.severity,
          proposedFix: input.proposedFix,
          status: 'PENDING_APPROVAL',
          source: 'mcp:draftIncidentTicket',
        }).returning({ id: incidents.id });
        if (!created) throw new Error('Incident insert completed without returning an id');
        await tx.insert(auditLogs).values({
          tenantId: ownership.tenantId,
          incidentId: created.id,
          actor: ownership.actor,
          action: 'incident.ticket.drafted',
          outcome: 'PENDING_APPROVAL',
          details: { title: input.title, severity: input.severity, approvalRequired: true, tenantId: ownership.tenantId },
        });
        return created.id;
      });
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            id: incidentId,
            status: 'PENDING_APPROVAL',
            message: 'Incident ticket drafted. No live changes were performed; human approval is required.',
          }, null, 2),
        }],
      };
    }),
  );

  return server;
}

async function main(): Promise<void> {
  const tenantId = process.env['MCP_TENANT_ID'];
  const actor = process.env['MCP_ACTOR_ID'];
  await serveStdio(() => createMcpServer(tenantId && actor ? { tenantId, actor } : undefined));
  console.error('Incident triage MCP server stopped.');
}

const isExecutedDirectly = process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isExecutedDirectly) {
  main().catch((error: unknown) => {
    console.error('Incident triage MCP server failed:', error);
    process.exitCode = 1;
  });
}
