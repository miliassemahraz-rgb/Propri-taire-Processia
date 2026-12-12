ALTER TABLE "app_generations" ADD COLUMN "completed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app_generations" ADD COLUMN "correction_id" uuid;--> statement-breakpoint
-- Les générations déjà terminées gardent leur marqueur d'achèvement.
UPDATE "app_generations" SET "completed_at" = "updated_at" WHERE "status" = 'completed';
