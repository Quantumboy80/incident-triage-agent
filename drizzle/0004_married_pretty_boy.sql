ALTER TABLE "audit_logs" ADD COLUMN "tenant_id" text NOT NULL DEFAULT 'legacy:unowned';--> statement-breakpoint
ALTER TABLE "incidents" ADD COLUMN "tenant_id" text NOT NULL DEFAULT 'legacy:unowned';--> statement-breakpoint
ALTER TABLE "audit_logs" ALTER COLUMN "tenant_id" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "incidents" ALTER COLUMN "tenant_id" DROP DEFAULT;--> statement-breakpoint
CREATE INDEX "audit_logs_tenant_created_at_idx" ON "audit_logs" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "incidents_tenant_created_at_idx" ON "incidents" USING btree ("tenant_id","created_at");
