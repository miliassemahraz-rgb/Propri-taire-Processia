CREATE TABLE "app_model_versions" (
	"mission_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"parent_version" integer,
	"snapshot" jsonb NOT NULL,
	"change_set" jsonb,
	"diff" jsonb,
	"cause" text NOT NULL,
	"summary" text,
	"author_id" uuid,
	"ai_call_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_model_versions_mission_id_version_pk" PRIMARY KEY("mission_id","version")
);
--> statement-breakpoint
CREATE TABLE "app_models" (
	"mission_id" uuid PRIMARY KEY NOT NULL,
	"head_version" integer DEFAULT 0 NOT NULL,
	"to_be_version" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app_model_versions" ADD CONSTRAINT "app_model_versions_mission_id_app_models_mission_id_fk" FOREIGN KEY ("mission_id") REFERENCES "public"."app_models"("mission_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_model_versions" ADD CONSTRAINT "app_model_versions_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_model_versions" ADD CONSTRAINT "app_model_versions_ai_call_id_ai_calls_id_fk" FOREIGN KEY ("ai_call_id") REFERENCES "public"."ai_calls"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_models" ADD CONSTRAINT "app_models_mission_id_missions_id_fk" FOREIGN KEY ("mission_id") REFERENCES "public"."missions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

-- ===== Phase `application` (après la clôture du TO-BE) et contraintes des nouvelles tables =====
ALTER TABLE "missions" DROP CONSTRAINT "missions_phase_chk";
--> statement-breakpoint
ALTER TABLE "missions" ADD CONSTRAINT "missions_phase_chk" CHECK ("phase" IN ('analysis', 'mapping', 'transformation', 'application', 'generation'));
--> statement-breakpoint
ALTER TABLE "app_model_versions" ADD CONSTRAINT "app_model_versions_cause_chk" CHECK ("cause" IN ('proposal', 'hypothesis_decision', 'dialogue_edit', 'manual_edit', 'to_be_sync', 'validation', 'rollback'));
--> statement-breakpoint

-- ===== Cloisonnement par mission (RLS), comme les autres tables cloisonnées (0002) =====
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['app_models', 'app_model_versions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY mission_isolation ON %I USING (mission_id = app_mission_id()) WITH CHECK (mission_id = app_mission_id())',
      t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO processia_app', t);
  END LOOP;
END $$;