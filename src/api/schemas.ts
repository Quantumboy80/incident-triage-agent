import * as z from 'zod/v4';

export const LogLevelSchema = z.enum(['debug', 'info', 'warn', 'error']);
export const TimeWindowSchema = z.enum(['15m', '1h', '24h', '7d']);

export const TriageRequestSchema = z.object({
  summary: z.string().trim().min(10).max(2_000),
  service: z.string().trim().min(1).max(80),
  repo: z.string().trim().min(1).max(120),
  level: LogLevelSchema.default('error'),
  timeWindow: TimeWindowSchema.default('1h'),
  issueQuery: z.string().trim().min(1).max(120).optional(),
  includeCommits: z.boolean().default(true),
  includeIssues: z.boolean().default(true),
}).strict();

export const TriageRunParamsSchema = z.object({
  runId: z.uuid(),
}).strict();

export const DraftTicketConfirmationSchema = z.object({
  confirmPendingApproval: z.literal(true),
}).strict();

export type TriageRequest = z.infer<typeof TriageRequestSchema>;
