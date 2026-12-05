CREATE EXTENSION IF NOT EXISTS vector;--> statement-breakpoint
CREATE TYPE "public"."incident_severity" AS ENUM('SEV1', 'SEV2', 'SEV3', 'SEV4');--> statement-breakpoint
CREATE TYPE "public"."incident_status" AS ENUM('PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'RESOLVED');--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"outcome" text NOT NULL,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "incidents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"root_cause" text NOT NULL,
	"severity" "incident_severity" NOT NULL,
	"proposed_fix" text NOT NULL,
	"status" "incident_status" DEFAULT 'PENDING_APPROVAL' NOT NULL,
	"source" text DEFAULT 'mcp:draftIncidentTicket' NOT NULL,
	"embedding" vector(1536),
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "telemetry_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trace_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"source" text NOT NULL,
	"operation" text NOT NULL,
	"status" text NOT NULL,
	"latency_ms" integer NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"estimated_cost_usd" numeric(12, 8),
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_logs_incident_created_at_idx" ON "audit_logs" USING btree ("incident_id","created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_action_created_at_idx" ON "audit_logs" USING btree ("action","created_at");--> statement-breakpoint
CREATE INDEX "incidents_status_created_at_idx" ON "incidents" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "incidents_severity_created_at_idx" ON "incidents" USING btree ("severity","created_at");--> statement-breakpoint
CREATE INDEX "telemetry_logs_operation_created_at_idx" ON "telemetry_logs" USING btree ("operation","created_at");--> statement-breakpoint
CREATE INDEX "telemetry_logs_status_created_at_idx" ON "telemetry_logs" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "telemetry_logs_trace_id_idx" ON "telemetry_logs" USING btree ("trace_id");
