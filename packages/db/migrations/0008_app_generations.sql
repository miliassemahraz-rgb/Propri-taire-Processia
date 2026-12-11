CREATE TABLE "app_generation_checks" (
	"id" uuid PRIMARY KEY DEFAULT uuid_v7() NOT NULL,
	"mission_id" uuid NOT NULL,
	"generation_id" uuid NOT NULL,
	"round" integer NOT NULL,
	"status" text NOT NULL,
	"revision" text NOT NULL,
	"report" jsonb NOT NULL,
	"report_key" text,
	"simulated" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app_generation_tasks" (
	"id" uuid PRIMARY KEY DEFAULT uuid_v7() NOT NULL,
	"mission_id" uuid NOT NULL,
	"generation_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"key" text NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"plan" jsonb,
	"commit_sha" text,
	"cost_eur" numeric(12, 6) DEFAULT '0' NOT NULL,
	"ai_call_id" uuid,
	"changed_paths" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"missing_dependencies" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app_generations" (
	"id" uuid PRIMARY KEY DEFAULT uuid_v7() NOT NULL,
	"mission_id" uuid NOT NULL,
	"model_version" integer NOT NULL,
	"previous_model_version" integer DEFAULT 0 NOT NULL,
	"resumes_id" uuid,
	"status" text DEFAULT 'planning' NOT NULL,
	"cap_eur" numeric(12, 4) NOT NULL,
	"spent_eur" numeric(12, 6) DEFAULT '0' NOT NULL,
	"estimate_eur" numeric(12, 4),
	"branch" text NOT NULL,
	"plan_summary" text,
	"fix_rounds" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"checks_due" boolean DEFAULT false NOT NULL,
	"error_code" text,
	"error_detail" text,
	"job_id" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app_generation_checks" ADD CONSTRAINT "app_generation_checks_mission_id_missions_id_fk" FOREIGN KEY ("mission_id") REFERENCES "public"."missions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_generation_checks" ADD CONSTRAINT "app_generation_checks_generation_id_app_generations_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."app_generations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_generation_tasks" ADD CONSTRAINT "app_generation_tasks_mission_id_missions_id_fk" FOREIGN KEY ("mission_id") REFERENCES "public"."missions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_generation_tasks" ADD CONSTRAINT "app_generation_tasks_generation_id_app_generations_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."app_generations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_generation_tasks" ADD CONSTRAINT "app_generation_tasks_ai_call_id_ai_calls_id_fk" FOREIGN KEY ("ai_call_id") REFERENCES "public"."ai_calls"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_generations" ADD CONSTRAINT "app_generations_mission_id_missions_id_fk" FOREIGN KEY ("mission_id") REFERENCES "public"."missions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_generations" ADD CONSTRAINT "app_generations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_generations" ADD CONSTRAINT "app_generations_resumes_id_app_generations_id_fk" FOREIGN KEY ("resumes_id") REFERENCES "public"."app_generations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "app_generation_checks_idx" ON "app_generation_checks" USING btree ("generation_id","round");--> statement-breakpoint
CREATE UNIQUE INDEX "app_generation_tasks_seq_uq" ON "app_generation_tasks" USING btree ("generation_id","seq");--> statement-breakpoint
CREATE INDEX "app_generations_mission_idx" ON "app_generations" USING btree ("mission_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "app_generations_active_uq" ON "app_generations" USING btree ("mission_id") WHERE "app_generations"."status" in ('planning', 'plan_ready', 'writing', 'checking', 'fixing');

-- ===== Contraintes des valeurs et cloisonnement par mission (RLS), comme 0002 et 0006 =====
ALTER TABLE "app_generations" ADD CONSTRAINT "app_generations_status_chk" CHECK ("status" IN ('planning', 'plan_ready', 'writing', 'checking', 'fixing', 'paused_budget', 'failed', 'completed', 'cancelled'));
--> statement-breakpoint
ALTER TABLE "app_generations" ADD CONSTRAINT "app_generations_cap_chk" CHECK ("cap_eur" > 0);
--> statement-breakpoint
ALTER TABLE "app_generation_tasks" ADD CONSTRAINT "app_generation_tasks_kind_chk" CHECK ("kind" IN ('write', 'fix'));
--> statement-breakpoint
ALTER TABLE "app_generation_tasks" ADD CONSTRAINT "app_generation_tasks_status_chk" CHECK ("status" IN ('pending', 'running', 'done', 'failed'));
--> statement-breakpoint
ALTER TABLE "app_generation_checks" ADD CONSTRAINT "app_generation_checks_status_chk" CHECK ("status" IN ('passed', 'failed', 'timeout', 'refused', 'error'));
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['app_generations', 'app_generation_tasks', 'app_generation_checks'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY mission_isolation ON %I USING (mission_id = app_mission_id()) WITH CHECK (mission_id = app_mission_id())',
      t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO processia_app', t);
  END LOOP;
END $$;
