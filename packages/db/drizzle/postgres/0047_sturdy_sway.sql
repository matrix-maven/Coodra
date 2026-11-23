CREATE TABLE "checkpoint_snapshots" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text,
	"project_id" text NOT NULL,
	"source_run_id" text NOT NULL,
	"predecessor_id" text,
	"evidence_json" text NOT NULL,
	"evidence_digest" text NOT NULL,
	"omissions_json" text DEFAULT '{}' NOT NULL,
	"status" text DEFAULT 'issued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"attempt_id" text,
	"last_request_at" bigint,
	"context_pack_id" text,
	"pack_content_digest" text,
	"author_run_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "checkpoint_snapshots" ADD CONSTRAINT "checkpoint_snapshots_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkpoint_snapshots" ADD CONSTRAINT "checkpoint_snapshots_source_run_id_runs_id_fk" FOREIGN KEY ("source_run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "checkpoint_snapshots_run_created_idx" ON "checkpoint_snapshots" USING btree ("source_run_id","created_at");