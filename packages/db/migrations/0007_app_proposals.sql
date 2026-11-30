CREATE TABLE "app_dialogue_messages" (
	"id" uuid PRIMARY KEY DEFAULT uuid_v7() NOT NULL,
	"mission_id" uuid NOT NULL,
	"author_id" uuid,
	"role" text NOT NULL,
	"content" text NOT NULL,
	"proposal_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app_proposals" (
	"id" uuid PRIMARY KEY DEFAULT uuid_v7() NOT NULL,
	"mission_id" uuid NOT NULL,
	"base_version" integer NOT NULL,
	"instruction" text NOT NULL,
	"change_set" jsonb NOT NULL,
	"explanation" text,
	"diff" jsonb,
	"warnings" jsonb,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_by" uuid,
	"ai_call_id" uuid,
	"applied_version" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app_dialogue_messages" ADD CONSTRAINT "app_dialogue_messages_mission_id_missions_id_fk" FOREIGN KEY ("mission_id") REFERENCES "public"."missions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_dialogue_messages" ADD CONSTRAINT "app_dialogue_messages_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_dialogue_messages" ADD CONSTRAINT "app_dialogue_messages_proposal_id_app_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."app_proposals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_proposals" ADD CONSTRAINT "app_proposals_mission_id_missions_id_fk" FOREIGN KEY ("mission_id") REFERENCES "public"."missions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_proposals" ADD CONSTRAINT "app_proposals_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_proposals" ADD CONSTRAINT "app_proposals_ai_call_id_ai_calls_id_fk" FOREIGN KEY ("ai_call_id") REFERENCES "public"."ai_calls"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "app_dialogue_messages_mission_idx" ON "app_dialogue_messages" USING btree ("mission_id","created_at");--> statement-breakpoint
CREATE INDEX "app_proposals_mission_idx" ON "app_proposals" USING btree ("mission_id","status");--> statement-breakpoint

-- ===== Contraintes des nouvelles tables =====
ALTER TABLE "app_proposals" ADD CONSTRAINT "app_proposals_status_chk" CHECK ("status" IN ('pending', 'applied', 'discarded', 'stale'));
--> statement-breakpoint
ALTER TABLE "app_dialogue_messages" ADD CONSTRAINT "app_dialogue_messages_role_chk" CHECK ("role" IN ('user', 'assistant', 'system'));
--> statement-breakpoint

-- ===== Cloisonnement par mission (RLS), comme les autres tables cloisonnées (0002) =====
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['app_proposals', 'app_dialogue_messages'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY mission_isolation ON %I USING (mission_id = app_mission_id()) WITH CHECK (mission_id = app_mission_id())',
      t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO processia_app', t);
  END LOOP;
END $$;