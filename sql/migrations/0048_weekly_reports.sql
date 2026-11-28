CREATE TABLE "weekly_reports" (
	"report_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"target_id" uuid NOT NULL,
	"week_from" date NOT NULL,
	"week_to" date NOT NULL,
	"report_no" integer NOT NULL,
	"report_status" "daily_core_generation_status" DEFAULT 'processing' NOT NULL,
	"language" "language" NOT NULL,
	"subject" text,
	"markdown" text,
	"html" text,
	"source_generations_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"agent_conversation_id" text,
	"agent_output_json" jsonb,
	"format_version" text NOT NULL,
	"prompt_version" text,
	"model_provider" text,
	"model_name" text,
	"token_usage_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"processing_metrics_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"validation_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error_code" text,
	"error_message" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "weekly_reports" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "weekly_reports" ADD CONSTRAINT "weekly_reports_workspace_id_workspace_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weekly_reports" ADD CONSTRAINT "weekly_reports_target_id_targets_target_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."targets"("target_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_weekly_reports_no" ON "weekly_reports" USING btree ("target_id","week_from","week_to","report_no");--> statement-breakpoint
CREATE INDEX "idx_weekly_reports_target_week_created" ON "weekly_reports" USING btree ("target_id","week_from","week_to","created_at");--> statement-breakpoint
CREATE POLICY "wr_select" ON "weekly_reports" AS PERMISSIVE FOR SELECT TO "authenticated" USING (exists (select 1 from workspace_member m where m.workspace_id =  "weekly_reports"."workspace_id"  and m.user_id = auth.uid()));--> statement-breakpoint
CREATE POLICY "wr_insert" ON "weekly_reports" AS PERMISSIVE FOR INSERT TO "service_role" WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "wr_update" ON "weekly_reports" AS PERMISSIVE FOR UPDATE TO "service_role" USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "wr_delete" ON "weekly_reports" AS PERMISSIVE FOR DELETE TO "service_role" USING (true);