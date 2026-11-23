CREATE TABLE `checkpoint_snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text,
	`project_id` text NOT NULL,
	`source_run_id` text NOT NULL,
	`predecessor_id` text,
	`evidence_json` text NOT NULL,
	`evidence_digest` text NOT NULL,
	`omissions_json` text DEFAULT '{}' NOT NULL,
	`status` text DEFAULT 'issued' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`attempt_id` text,
	`last_request_at` integer,
	`context_pack_id` text,
	`pack_content_digest` text,
	`author_run_id` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`resolved_at` integer,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`source_run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `checkpoint_snapshots_run_created_idx` ON `checkpoint_snapshots` (`source_run_id`,`created_at`);