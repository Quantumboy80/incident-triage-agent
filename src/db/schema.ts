import {
  index,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
  vector,
  integer,
  numeric,
} from 'drizzle-orm/pg-core';

export const incidentStatusEnum = pgEnum('incident_status', [
  'PENDING_APPROVAL',
  'APPROVED',
  'REJECTED',
  'RESOLVED',
]);

export const incidentSeverityEnum = pgEnum('incident_severity', [
  'SEV1',
  'SEV2',
  'SEV3',
  'SEV4',
]);

export const triageRunStatusEnum = pgEnum('triage_run_status', [
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
]);

export const incidents = pgTable(
  'incidents',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: text('tenant_id').notNull(),
    title: text('title').notNull(),
    rootCause: text('root_cause').notNull(),
    severity: incidentSeverityEnum('severity').notNull(),
    proposedFix: text('proposed_fix').notNull(),
    status: incidentStatusEnum('status').notNull().default('PENDING_APPROVAL'),
    source: text('source').notNull().default('mcp:draftIncidentTicket'),
    embedding: vector('embedding', { dimensions: 1536 }),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('incidents_tenant_created_at_idx').on(table.tenantId, table.createdAt),
    index('incidents_status_created_at_idx').on(table.status, table.createdAt),
    index('incidents_severity_created_at_idx').on(table.severity, table.createdAt),
    index('incidents_embedding_hnsw_idx').using('hnsw', table.embedding.op('vector_cosine_ops')),
  ],
);

export const triageRuns = pgTable(
  'triage_runs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: text('tenant_id').notNull(),
    actor: text('actor').notNull(),
    status: triageRunStatusEnum('status').notNull().default('RUNNING'),
    phase: text('phase').notNull().default('queued'),
    request: jsonb('request').$type<Record<string, unknown>>().notNull(),
    state: jsonb('state').$type<Record<string, unknown>>().notNull().default({}),
    report: jsonb('report').$type<Record<string, unknown>>(),
    error: text('error'),
    incidentId: uuid('incident_id').references(() => incidents.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('triage_runs_tenant_created_at_idx').on(table.tenantId, table.createdAt),
    index('triage_runs_status_updated_at_idx').on(table.status, table.updatedAt),
    index('triage_runs_created_at_idx').on(table.createdAt),
  ],
);

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: text('tenant_id').notNull(),
    incidentId: uuid('incident_id').references(() => incidents.id, { onDelete: 'set null' }),
    actor: text('actor').notNull(),
    action: text('action').notNull(),
    outcome: text('outcome').notNull(),
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('audit_logs_tenant_created_at_idx').on(table.tenantId, table.createdAt),
    index('audit_logs_incident_created_at_idx').on(table.incidentId, table.createdAt),
    index('audit_logs_action_created_at_idx').on(table.action, table.createdAt),
  ],
);

export const telemetryLogs = pgTable(
  'telemetry_logs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    traceId: uuid('trace_id').defaultRandom().notNull(),
    source: text('source').notNull(),
    operation: text('operation').notNull(),
    status: text('status').notNull(),
    latencyMs: integer('latency_ms').notNull(),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    estimatedCostUsd: numeric('estimated_cost_usd', { precision: 12, scale: 8 }),
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('telemetry_logs_operation_created_at_idx').on(table.operation, table.createdAt),
    index('telemetry_logs_status_created_at_idx').on(table.status, table.createdAt),
    index('telemetry_logs_trace_id_idx').on(table.traceId),
  ],
);
