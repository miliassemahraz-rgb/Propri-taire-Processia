CREATE TABLE "app_mockups" (
	"id" uuid PRIMARY KEY DEFAULT uuid_v7() NOT NULL,
	"mission_id" uuid NOT NULL,
	"model_version" integer NOT NULL,
	"screen_id" text NOT NULL,
	"screen_code" text NOT NULL,
	"digest" text NOT NULL,
	"content" jsonb NOT NULL,
	"html" text NOT NULL,
	"ai_call_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app_mockups" ADD CONSTRAINT "app_mockups_mission_id_missions_id_fk" FOREIGN KEY ("mission_id") REFERENCES "public"."missions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_mockups" ADD CONSTRAINT "app_mockups_ai_call_id_ai_calls_id_fk" FOREIGN KEY ("ai_call_id") REFERENCES "public"."ai_calls"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_mockups" ADD CONSTRAINT "app_mockups_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "app_mockups_screen_uq" ON "app_mockups" USING btree ("mission_id","model_version","screen_id");--> statement-breakpoint
CREATE INDEX "app_mockups_digest_idx" ON "app_mockups" USING btree ("mission_id","screen_id","digest");
--> statement-breakpoint

-- ===== Soumission de la conception de l'application (type `app_design`, refus du validateur) =====
ALTER TABLE "validation_submissions" DROP CONSTRAINT "validation_submissions_kind_chk";
--> statement-breakpoint
ALTER TABLE "validation_submissions" ADD CONSTRAINT "validation_submissions_kind_chk" CHECK ("kind" IN ('analysis_dossier', 'as_is', 'to_be', 'app_design'));
--> statement-breakpoint
ALTER TABLE "validation_submissions" DROP CONSTRAINT "validation_submissions_status_chk";
--> statement-breakpoint
ALTER TABLE "validation_submissions" ADD CONSTRAINT "validation_submissions_status_chk" CHECK ("status" IN ('submitted', 'validated', 'superseded', 'withdrawn', 'closed', 'refused'));
--> statement-breakpoint

-- ===== Cloisonnement par mission (RLS), comme les autres tables cloisonnées (0002) =====
DO $$
BEGIN
  ALTER TABLE app_mockups ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app_mockups FORCE ROW LEVEL SECURITY;
  CREATE POLICY mission_isolation ON app_mockups USING (mission_id = app_mission_id()) WITH CHECK (mission_id = app_mission_id());
  GRANT SELECT, INSERT, UPDATE, DELETE ON app_mockups TO processia_app;
END $$;
