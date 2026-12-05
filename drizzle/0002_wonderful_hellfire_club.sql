CREATE TYPE "public"."triage_run_status" AS ENUM('RUNNING', 'SUCCEEDED', 'FAILED');--> statement-breakpoint
CREATE TABLE "triage_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"status" "triage_run_status" DEFAULT 'RUNNING' NOT NULL,
	"phase" text DEFAULT 'queued' NOT NULL,
	"request" jsonb NOT NULL,
	"state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"report" jsonb,
	"error" text,
	"incident_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "triage_runs" ADD CONSTRAINT "triage_runs_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "triage_runs_status_updated_at_idx" ON "triage_runs" USING btree ("status","updated_at");--> statement-breakpoint
CREATE INDEX "triage_runs_created_at_idx" ON "triage_runs" USING btree ("created_at");