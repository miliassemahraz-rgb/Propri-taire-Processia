CREATE TABLE "app_recette_corrections" (
	"id" uuid PRIMARY KEY DEFAULT uuid_v7() NOT NULL,
	"mission_id" uuid NOT NULL,
	"recette_id" uuid NOT NULL,
	"scenario_row_id" uuid NOT NULL,
	"message" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"handled_by" uuid,
	"handled_at" timestamp with time zone,
	"resolved_in_recette_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app_recette_scenarios" (
	"id" uuid PRIMARY KEY DEFAULT uuid_v7() NOT NULL,
	"mission_id" uuid NOT NULL,
	"recette_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"scenario_id" text NOT NULL,
	"kind" text NOT NULL,
	"definition" jsonb NOT NULL,
	"status" text DEFAULT 'todo' NOT NULL,
	"comment" text,
	"decided_by" uuid,
	"decided_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "app_recettes" (
	"id" uuid PRIMARY KEY DEFAULT uuid_v7() NOT NULL,
	"mission_id" uuid NOT NULL,
	"generation_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"revision" text NOT NULL,
	"model_version" integer NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"env_status" text NOT NULL,
	"datasets" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"testdata_call_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	"closed_by" uuid,
	"closure_comment" text
);
--> statement-breakpoint
ALTER TABLE "app_recette_corrections" ADD CONSTRAINT "app_recette_corrections_mission_id_missions_id_fk" FOREIGN KEY ("mission_id") REFERENCES "public"."missions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_recette_corrections" ADD CONSTRAINT "app_recette_corrections_recette_id_app_recettes_id_fk" FOREIGN KEY ("recette_id") REFERENCES "public"."app_recettes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_recette_corrections" ADD CONSTRAINT "app_recette_corrections_scenario_row_id_app_recette_scenarios_id_fk" FOREIGN KEY ("scenario_row_id") REFERENCES "public"."app_recette_scenarios"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_recette_corrections" ADD CONSTRAINT "app_recette_corrections_handled_by_users_id_fk" FOREIGN KEY ("handled_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_recette_corrections" ADD CONSTRAINT "app_recette_corrections_resolved_in_recette_id_app_recettes_id_fk" FOREIGN KEY ("resolved_in_recette_id") REFERENCES "public"."app_recettes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_recette_corrections" ADD CONSTRAINT "app_recette_corrections_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_recette_scenarios" ADD CONSTRAINT "app_recette_scenarios_mission_id_missions_id_fk" FOREIGN KEY ("mission_id") REFERENCES "public"."missions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_recette_scenarios" ADD CONSTRAINT "app_recette_scenarios_recette_id_app_recettes_id_fk" FOREIGN KEY ("recette_id") REFERENCES "public"."app_recettes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_recette_scenarios" ADD CONSTRAINT "app_recette_scenarios_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_recettes" ADD CONSTRAINT "app_recettes_mission_id_missions_id_fk" FOREIGN KEY ("mission_id") REFERENCES "public"."missions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_recettes" ADD CONSTRAINT "app_recettes_generation_id_app_generations_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."app_generations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_recettes" ADD CONSTRAINT "app_recettes_testdata_call_id_ai_calls_id_fk" FOREIGN KEY ("testdata_call_id") REFERENCES "public"."ai_calls"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_recettes" ADD CONSTRAINT "app_recettes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_recettes" ADD CONSTRAINT "app_recettes_closed_by_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "app_recette_corrections_idx" ON "app_recette_corrections" USING btree ("recette_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "app_recette_scenarios_uq" ON "app_recette_scenarios" USING btree ("recette_id","scenario_id");--> statement-breakpoint
CREATE UNIQUE INDEX "app_recettes_version_uq" ON "app_recettes" USING btree ("mission_id","version");
-- ===== Contraintes des valeurs et cloisonnement par mission (RLS), comme 0010 =====
ALTER TABLE "app_recettes" ADD CONSTRAINT "app_recettes_status_chk" CHECK ("status" IN ('open', 'closed', 'superseded'));
--> statement-breakpoint
ALTER TABLE "app_recettes" ADD CONSTRAINT "app_recettes_env_status_chk" CHECK ("env_status" IN ('simulated', 'unavailable', 'stopped'));
--> statement-breakpoint
ALTER TABLE "app_recette_scenarios" ADD CONSTRAINT "app_recette_scenarios_kind_chk" CHECK ("kind" IN ('path', 'exception'));
--> statement-breakpoint
ALTER TABLE "app_recette_scenarios" ADD CONSTRAINT "app_recette_scenarios_status_chk" CHECK ("status" IN ('todo', 'passed', 'failed', 'blocked', 'accepted_with_reserve'));
--> statement-breakpoint
ALTER TABLE "app_recette_corrections" ADD CONSTRAINT "app_recette_corrections_status_chk" CHECK ("status" IN ('open', 'in_progress', 'resolved', 'dismissed'));
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['app_recettes', 'app_recette_scenarios', 'app_recette_corrections'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY mission_isolation ON %I USING (mission_id = app_mission_id()) WITH CHECK (mission_id = app_mission_id())',
      t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO processia_app', t);
  END LOOP;
END $$;
