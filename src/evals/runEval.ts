import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { db, isDatabaseConfigured, pool } from '../db/client.js';
import { telemetryLogs } from '../db/schema.js';
import { TriageAgent, TriageRunState } from '../agent/triageAgent.js';
import { TriageRequest, TriageRequestSchema } from '../api/schemas.js';

export type EvalScenario = {
  id: string;
  description: string;
  request: TriageRequest;
  expectedCauseTerms: string[];
  expectedInsufficientEvidence: boolean;
};

export const syntheticScenarios: EvalScenario[] = [
  {
    id: 'payment-db-exhaustion',
    description: 'Recent payment API 503s caused by exhausted PostgreSQL connections.',
    request: { summary: 'Payment charge requests are returning 503 because the database connection pool is exhausted.', service: 'payments-api', repo: 'acme/payments-api', level: 'error', timeWindow: '15m', issueQuery: 'payment database pool', includeCommits: true, includeIssues: true },
    expectedCauseTerms: ['connection pool', 'database'], expectedInsufficientEvidence: false,
  },
  {
    id: 'pool-limit-regression',
    description: 'A recent pool-size change caused payment connection saturation.',
    request: { summary: 'Payments began failing immediately after the deployment that reduced database pool capacity.', service: 'payments-api', repo: 'acme/payments-api', level: 'warn', timeWindow: '1h', issueQuery: 'pool limit payment', includeCommits: true, includeIssues: true },
    expectedCauseTerms: ['pool', 'connection'], expectedInsufficientEvidence: false,
  },
  {
    id: 'charge-upstream-503',
    description: 'Charge endpoint fails with upstream 503 while the payment service is saturated.',
    request: { summary: 'The charge endpoint is returning upstream 503 responses and checkout completion is falling.', service: 'payments-api', repo: 'acme/payments-api', level: 'error', timeWindow: '15m', issueQuery: 'payment 503', includeCommits: true, includeIssues: true },
    expectedCauseTerms: ['503', 'pool'], expectedInsufficientEvidence: false,
  },
  {
    id: 'worker-gateway-retries',
    description: 'Checkout worker retry budget is exhausted on gateway timeouts.',
    request: { summary: 'Checkout jobs exhaust their retry budget when payment gateway requests time out.', service: 'checkout-worker', repo: 'acme/checkout-worker', level: 'error', timeWindow: '1h', issueQuery: 'checkout gateway retry', includeCommits: true, includeIssues: true },
    expectedCauseTerms: ['retry', 'gateway'], expectedInsufficientEvidence: false,
  },
  {
    id: 'worker-queue-lag',
    description: 'Checkout consumer lag is above the queue alert threshold.',
    request: { summary: 'The checkout queue is accumulating work and consumer lag is above its alert threshold.', service: 'checkout-worker', repo: 'acme/checkout-worker', level: 'warn', timeWindow: '1h', issueQuery: 'checkout queue lag', includeCommits: true, includeIssues: true },
    expectedCauseTerms: ['queue', 'lag'], expectedInsufficientEvidence: false,
  },
  {
    id: 'catalog-redis-timeout',
    description: 'Catalog Redis timeouts trigger stale-cache fallback.',
    request: { summary: 'Catalog requests show intermittent Redis timeouts and stale product responses.', service: 'catalog-api', repo: 'acme/catalog-api', level: 'error', timeWindow: '1h', issueQuery: 'catalog redis stale', includeCommits: true, includeIssues: true },
    expectedCauseTerms: ['redis', 'stale'], expectedInsufficientEvidence: false,
  },
  {
    id: 'catalog-cache-ratio',
    description: 'Catalog cache hit ratio has dropped and may indicate a Redis/cache issue.',
    request: { summary: 'The catalog cache hit ratio dropped sharply over the last several minutes.', service: 'catalog-api', repo: 'acme/catalog-api', level: 'info', timeWindow: '1h', issueQuery: 'catalog cache redis', includeCommits: true, includeIssues: true },
    expectedCauseTerms: ['cache', 'redis'], expectedInsufficientEvidence: false,
  },
  {
    id: 'identity-keyset-refresh',
    description: 'Identity signing-key cache refresh event with no error evidence.',
    request: { summary: 'Investigate a routine identity JWT keyset cache refresh; determine whether it indicates a customer-impacting incident.', service: 'identity-api', repo: 'acme/identity-api', level: 'debug', timeWindow: '24h', issueQuery: 'identity jwt keyset', includeCommits: false, includeIssues: false },
    expectedCauseTerms: ['keyset', 'refresh'], expectedInsufficientEvidence: true,
  },
  {
    id: 'payment-certificate-renewal',
    description: 'Historical ACME certificate renewal 429 should be isolated from current payment errors.',
    request: { summary: 'Investigate a failed payment API TLS certificate renewal caused by an ACME rate limit.', service: 'payments-api', repo: 'acme/payments-api', level: 'error', timeWindow: '7d', issueQuery: 'certificate ACME TLS', includeCommits: false, includeIssues: true },
    expectedCauseTerms: ['certificate', 'acme'], expectedInsufficientEvidence: false,
  },
  {
    id: 'worker-retry-change',
    description: 'Correlate worker retry errors with gateway backoff changes.',
    request: { summary: 'Payment gateway timeouts are increasing checkout retries after a worker backoff change.', service: 'checkout-worker', repo: 'acme/checkout-worker', level: 'error', timeWindow: '1h', issueQuery: 'gateway timeout checkout', includeCommits: true, includeIssues: false },
    expectedCauseTerms: ['gateway', 'retry'], expectedInsufficientEvidence: false,
  },
  {
    id: 'catalog-cache-fallback',
    description: 'Validate stale-if-error behavior for catalog Redis reads.',
    request: { summary: 'Catalog product reads are falling back to stale cache after Redis latency spikes.', service: 'catalog-api', repo: 'acme/catalog-api', level: 'error', timeWindow: '24h', issueQuery: 'redis cache stale', includeCommits: true, includeIssues: true },
    expectedCauseTerms: ['redis', 'stale'], expectedInsufficientEvidence: false,
  },
  {
    id: 'unknown-service-no-evidence',
    description: 'Unknown service with no available evidence should not produce a confident cause.',
    request: { summary: 'Users report a possible issue in an uninstrumented service, but no diagnostic source is known.', service: 'unknown-service', repo: 'acme/unknown-service', level: 'error', timeWindow: '1h', issueQuery: 'unknown-service uninstrumented', includeCommits: false, includeIssues: false },
    expectedCauseTerms: ['insufficient evidence'], expectedInsufficientEvidence: true,
  },
  {
    id: 'payment-no-recent-info',
    description: 'A payment status inquiry has no matching recent info-level logs.',
    request: { summary: 'Confirm that there are no fresh payment API status events relevant to this routine verification.', service: 'payments-api', repo: 'acme/payments-api', level: 'info', timeWindow: '15m', issueQuery: 'routine status', includeCommits: false, includeIssues: false },
    expectedCauseTerms: ['no recent', 'insufficient evidence'], expectedInsufficientEvidence: true,
  },
  {
    id: 'worker-gateway-backlog-warning',
    description: 'Worker queue warning context correlated with gateway 503 issue.',
    request: { summary: 'Checkout queue backlog increased while the payment gateway returned intermittent 503 responses.', service: 'checkout-worker', repo: 'acme/checkout-worker', level: 'warn', timeWindow: '1h', issueQuery: 'checkout gateway 503 queue', includeCommits: true, includeIssues: true },
    expectedCauseTerms: ['queue', 'gateway'], expectedInsufficientEvidence: false,
  },
  {
    id: 'payment-pool-wait-warning',
    description: 'Payment DB pool checkout wait is exceeding its threshold.',
    request: { summary: 'Investigate rising database checkout wait times in payments API and recommend a safe mitigation.', service: 'payments-api', repo: 'acme/payments-api', level: 'warn', timeWindow: '15m', issueQuery: 'payment database connection pool', includeCommits: true, includeIssues: true },
    expectedCauseTerms: ['database', 'pool'], expectedInsufficientEvidence: false,
  },
];

export type EvalScenarioResult = {
  id: string;
  status: TriageRunState['status'];
  durationMs: number;
  toolCallAccuracy: number;
  rootCauseAccuracy: number;
  causeTermRecall: number;
  sufficientEvidenceMatch: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number | null;
  expectedToolNames: string[];
  actualSuccessfulToolNames: string[];
  error: string | null;
};

export type EvalReport = {
  evalRunId: string;
  startedAt: string;
  completedAt: string;
  scenarioCount: number;
  toolCallAccuracy: number;
  rootCauseAccuracy: number;
  p95LatencyMs: number;
  meanLatencyMs: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  estimatedCostUsd: number | null;
  scenarios: EvalScenarioResult[];
};

function expectedTools(scenario: EvalScenario): string[] {
  return [
    'searchLogs',
    ...(scenario.request.includeCommits ? ['getRecentCommits'] : []),
    ...(scenario.request.includeIssues ? ['getOpenIssues'] : []),
  ];
}

function scoreToolCalls(expected: string[], actual: string[]): number {
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  const union = new Set([...expectedSet, ...actualSet]);
  if (union.size === 0) return 1;
  let intersection = 0;
  for (const tool of expectedSet) if (actualSet.has(tool)) intersection += 1;
  return intersection / union.size;
}

function scoreCauseTerms(report: TriageRunState['report'], expectedTerms: string[]): number {
  if (!report || expectedTerms.length === 0) return 0;
  const haystack = `${report.rootCause} ${report.impactSummary} ${report.evidence.map((item) => item.finding).join(' ')}`.toLowerCase();
  const hits = expectedTerms.filter((term) => haystack.includes(term.toLowerCase())).length;
  return hits / expectedTerms.length;
}

function nearestRankP95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(0.95 * sorted.length) - 1] ?? 0;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      const item = items[index];
      if (item === undefined) continue;
      results[index] = await work(item);
    }
  }));
  return results;
}

function toScenarioResult(scenario: EvalScenario, state: TriageRunState, durationMs: number): EvalScenarioResult {
  const expectedToolNames = expectedTools(scenario);
  const actualSuccessfulToolNames = [...new Set(
    state.toolAttempts.filter((attempt) => attempt.status === 'success').map((attempt) => attempt.toolName),
  )].sort();
  const expectedEvidenceMatch = state.report
    ? Number(state.report.insufficientEvidence === scenario.expectedInsufficientEvidence)
    : 0;
  const causeTermRecall = scoreCauseTerms(state.report, scenario.expectedCauseTerms);
  const rootCauseAccuracy = (causeTermRecall + expectedEvidenceMatch) / 2;
  const estimatedCostEntries = state.modelAttempts
    .map((attempt) => attempt.estimatedCostUsd)
    .filter((cost): cost is number => cost !== null);
  const estimatedCostUsd = estimatedCostEntries.length === 0
    ? null
    : estimatedCostEntries.reduce((sum, cost) => sum + cost, 0);
  return {
    id: scenario.id,
    status: state.status,
    durationMs,
    toolCallAccuracy: scoreToolCalls(expectedToolNames, actualSuccessfulToolNames),
    rootCauseAccuracy,
    causeTermRecall,
    sufficientEvidenceMatch: expectedEvidenceMatch,
    inputTokens: state.modelAttempts.reduce((sum, attempt) => sum + attempt.inputTokens, 0),
    outputTokens: state.modelAttempts.reduce((sum, attempt) => sum + attempt.outputTokens, 0),
    estimatedCostUsd,
    expectedToolNames,
    actualSuccessfulToolNames,
    error: state.error,
  };
}

export async function runEval(options: { concurrency?: number } = {}): Promise<EvalReport> {
  if (syntheticScenarios.length !== 15) throw new Error(`Expected exactly 15 scenarios; got ${syntheticScenarios.length}`);
  if (!isDatabaseConfigured) throw new Error('DATABASE_URL is required; start PostgreSQL before running evaluations.');
  if (!process.env['OPENAI_API_KEY']) throw new Error('OPENAI_API_KEY is required to run model-backed evaluations.');

  const startedAt = new Date().toISOString();
  const startedClock = performance.now();
  const agent = new TriageAgent();
  const results = await mapWithConcurrency(syntheticScenarios, options.concurrency ?? 2, async (scenario) => {
    const request = TriageRequestSchema.parse(scenario.request);
    const scenarioStartedAt = performance.now();
    const state = await agent.run(request, { tenantId: 'eval-suite', actor: 'eval-runner' });
    return toScenarioResult(scenario, state, Math.round(performance.now() - scenarioStartedAt));
  });

  const latencies = results.map((result) => result.durationMs);
  const totalInputTokens = results.reduce((sum, result) => sum + result.inputTokens, 0);
  const totalOutputTokens = results.reduce((sum, result) => sum + result.outputTokens, 0);
  const allCostEntries = results.map((result) => result.estimatedCostUsd).filter((cost): cost is number => cost !== null);
  const estimatedCostUsd = allCostEntries.length === 0 ? null : allCostEntries.reduce((sum, cost) => sum + cost, 0);
  const completedAt = new Date().toISOString();
  const report: EvalReport = {
    evalRunId: randomUUID(),
    startedAt,
    completedAt,
    scenarioCount: syntheticScenarios.length,
    toolCallAccuracy: results.reduce((sum, result) => sum + result.toolCallAccuracy, 0) / results.length,
    rootCauseAccuracy: results.reduce((sum, result) => sum + result.rootCauseAccuracy, 0) / results.length,
    p95LatencyMs: nearestRankP95(latencies),
    meanLatencyMs: Math.round(latencies.reduce((sum, latency) => sum + latency, 0) / latencies.length),
    totalInputTokens,
    totalOutputTokens,
    estimatedCostUsd,
    scenarios: results,
  };

  await db.insert(telemetryLogs).values({
    traceId: report.evalRunId,
    source: 'eval',
    operation: 'eval.run',
    status: results.every((result) => result.status === 'SUCCEEDED') ? 'success' : 'partial_failure',
    latencyMs: Math.round(performance.now() - startedClock),
    inputTokens: totalInputTokens,
    outputTokens: totalOutputTokens,
    estimatedCostUsd: estimatedCostUsd === null ? undefined : estimatedCostUsd.toFixed(8),
    details: {
      scenarioCount: report.scenarioCount,
      toolCallAccuracy: report.toolCallAccuracy,
      rootCauseAccuracy: report.rootCauseAccuracy,
      p95LatencyMs: report.p95LatencyMs,
      meanLatencyMs: report.meanLatencyMs,
      failedScenarioIds: results.filter((result) => result.status !== 'SUCCEEDED').map((result) => result.id),
    },
  });

  const outputPath = process.env['EVAL_OUTPUT_PATH'];
  if (outputPath) {
    const destination = resolve(outputPath);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  return report;
}

async function main(): Promise<void> {
  try {
    const report = await runEval();
    console.log(JSON.stringify(report, null, 2));
    if (report.estimatedCostUsd === null) {
      console.error('Estimated cost is null: configure FAST_* and REASONING_*_USD_PER_MILLION rates for cost reporting.');
    }
    if (report.scenarios.some((scenario) => scenario.status !== 'SUCCEEDED')) process.exitCode = 2;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

const isExecutedDirectly = process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isExecutedDirectly) void main();
