ALTER TABLE "triage_runs" ADD COLUMN "tenant_id" text NOT NULL DEFAULT 'legacy:unowned';--> statement-breakpoint
ALTER TABLE "triage_runs" ADD COLUMN "actor" text NOT NULL DEFAULT 'legacy:unknown';--> statement-breakpoint
ALTER TABLE "triage_runs" ALTER COLUMN "tenant_id" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "triage_runs" ALTER COLUMN "actor" DROP DEFAULT;--> statement-breakpoint
CREATE INDEX "triage_runs_tenant_created_at_idx" ON "triage_runs" USING btree ("tenant_id","created_at");
