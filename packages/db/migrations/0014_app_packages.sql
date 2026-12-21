CREATE TABLE "app_packages" (
	"id" uuid PRIMARY KEY DEFAULT uuid_v7() NOT NULL,
	"mission_id" uuid NOT NULL,
	"generation_id" uuid NOT NULL,
	"version" text NOT NULL,
	"model_version" integer NOT NULL,
	"revision" text NOT NULL,
	"status" text DEFAULT 'building' NOT NULL,
	"images_included" boolean DEFAULT false NOT NULL,
	"sha256" text,
	"size_bytes" bigint,
	"storage_key" text,
	"signer_key_id" text,
	"error_code" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "app_packages" ADD CONSTRAINT "app_packages_mission_id_missions_id_fk" FOREIGN KEY ("mission_id") REFERENCES "public"."missions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_packages" ADD CONSTRAINT "app_packages_generation_id_app_generations_id_fk" FOREIGN KEY ("generation_id") REFERENCES "public"."app_generations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_packages" ADD CONSTRAINT "app_packages_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "app_packages_version_uq" ON "app_packages" USING btree ("mission_id","version");
-- ===== Contraintes des valeurs et cloisonnement par mission (RLS), comme 0013 =====
--> statement-breakpoint
ALTER TABLE "app_packages" ADD CONSTRAINT "app_packages_status_chk" CHECK ("status" IN ('building', 'ready', 'failed'));
--> statement-breakpoint
ALTER TABLE "app_packages" ADD CONSTRAINT "app_packages_version_chk" CHECK ("version" ~ '^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$');
--> statement-breakpoint
ALTER TABLE "app_packages" ADD CONSTRAINT "app_packages_ready_chk" CHECK ("status" <> 'ready' OR ("sha256" IS NOT NULL AND "size_bytes" IS NOT NULL AND "storage_key" IS NOT NULL));
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['app_packages'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY mission_isolation ON %I USING (mission_id = app_mission_id()) WITH CHECK (mission_id = app_mission_id())',
      t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO processia_app', t);
  END LOOP;
END $$;
