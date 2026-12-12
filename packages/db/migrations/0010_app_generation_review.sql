CREATE TABLE "app_generation_approvals" (
	"id" uuid PRIMARY KEY DEFAULT uuid_v7() NOT NULL,
	"mission_id" uuid NOT NULL,
	"generation_id" uuid NOT NULL,
	"revision" text NOT NULL,
	"decision" text NOT NULL,
	"message" text,
	"acknowledged_findings" boolean DEFAULT false NOT NULL,
	"decided_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app_generation_reviews" (
	"id" uuid PRIMARY KEY DEFAULT uuid_v7() NOT NULL,
	"mission_id" uuid NOT NULL,
	"generation_id" uuid NOT NULL,
	"revision" text NOT NULL,
	"verdict" text NOT NULL,
	"summary" text NOT NULL,
	"findings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"cost_eur" numeric(12, 6) DEFAULT '0' NOT NULL,
	"ai_call_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "app_generations_active_uq";--> statement-breakpoint
ALTER TABLE "app_generation_approvals" ADD CONSTRAINT "app_generation_approvals_mission_id_missions_id_fk" FOREIGN KEY ("mission_id") REFERENCES "public"."missions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_generation_approvals" ADD CONSTRAINT "app_generation_approvals_generation_id_app_generations_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."app_generations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_generation_approvals" ADD CONSTRAINT "app_generation_approvals_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_generation_reviews" ADD CONSTRAINT "app_generation_reviews_mission_id_missions_id_fk" FOREIGN KEY ("mission_id") REFERENCES "public"."missions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_generation_reviews" ADD CONSTRAINT "app_generation_reviews_generation_id_app_generations_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."app_generations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_generation_reviews" ADD CONSTRAINT "app_generation_reviews_ai_call_id_ai_calls_id_fk" FOREIGN KEY ("ai_call_id") REFERENCES "public"."ai_calls"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "app_generation_approvals_idx" ON "app_generation_approvals" USING btree ("generation_id","created_at");--> statement-breakpoint
CREATE INDEX "app_generation_reviews_idx" ON "app_generation_reviews" USING btree ("generation_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "app_generations_active_uq" ON "app_generations" USING btree ("mission_id") WHERE "app_generations"."status" in ('planning', 'plan_ready', 'writing', 'checking', 'fixing', 'reviewing');

-- ===== Contraintes des valeurs et cloisonnement par mission (RLS), comme 0008 =====
ALTER TABLE "app_generations" DROP CONSTRAINT "app_generations_status_chk";
--> statement-breakpoint
ALTER TABLE "app_generations" ADD CONSTRAINT "app_generations_status_chk" CHECK ("status" IN ('planning', 'plan_ready', 'writing', 'checking', 'fixing', 'reviewing', 'paused_budget', 'failed', 'completed', 'cancelled'));
--> statement-breakpoint
ALTER TABLE "app_generation_reviews" ADD CONSTRAINT "app_generation_reviews_verdict_chk" CHECK ("verdict" IN ('ok', 'concerns', 'blocking'));
--> statement-breakpoint
ALTER TABLE "app_generation_approvals" ADD CONSTRAINT "app_generation_approvals_decision_chk" CHECK ("decision" IN ('approved', 'correction_requested'));
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['app_generation_reviews', 'app_generation_approvals'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY mission_isolation ON %I USING (mission_id = app_mission_id()) WITH CHECK (mission_id = app_mission_id())',
      t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO processia_app', t);
  END LOOP;
END $$;
