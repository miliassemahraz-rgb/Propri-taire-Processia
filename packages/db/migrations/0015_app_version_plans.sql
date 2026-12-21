CREATE TABLE "app_version_plans" (
	"id" uuid PRIMARY KEY DEFAULT uuid_v7() NOT NULL,
	"mission_id" uuid NOT NULL,
	"from_package_id" uuid NOT NULL,
	"to_model_version" integer NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"map" jsonb NOT NULL,
	"script" text,
	"script_sha256" text,
	"test" jsonb,
	"tables" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"validated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"validated_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "app_version_plans" ADD CONSTRAINT "app_version_plans_mission_id_missions_id_fk" FOREIGN KEY ("mission_id") REFERENCES "public"."missions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_version_plans" ADD CONSTRAINT "app_version_plans_from_package_id_app_packages_id_fk" FOREIGN KEY ("from_package_id") REFERENCES "public"."app_packages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_version_plans" ADD CONSTRAINT "app_version_plans_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_version_plans" ADD CONSTRAINT "app_version_plans_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_version_plans" ADD CONSTRAINT "app_version_plans_validated_by_users_id_fk" FOREIGN KEY ("validated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "app_version_plans_target_uq" ON "app_version_plans" USING btree ("mission_id","to_model_version");--> statement-breakpoint
-- ===== Contraintes des valeurs et cloisonnement par mission (RLS), comme 0014 =====
ALTER TABLE "app_version_plans" ADD CONSTRAINT "app_version_plans_status_chk" CHECK ("status" IN ('draft', 'validated'));
--> statement-breakpoint
ALTER TABLE "app_version_plans" ADD CONSTRAINT "app_version_plans_validated_chk" CHECK ("status" <> 'validated' OR ("script_sha256" IS NOT NULL AND "validated_at" IS NOT NULL AND "test" IS NOT NULL));
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['app_version_plans'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY mission_isolation ON %I USING (mission_id = app_mission_id()) WITH CHECK (mission_id = app_mission_id())',
      t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO processia_app', t);
  END LOOP;
END $$;
