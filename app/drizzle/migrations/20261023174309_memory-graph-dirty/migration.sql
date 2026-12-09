CREATE SEQUENCE "public"."memory_graph_dirty_revision_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "memory_graph_dirty" (
	"project_id" text,
	"memory_id" text,
	"revision" bigint DEFAULT nextval('memory_graph_dirty_revision_seq') NOT NULL,
	CONSTRAINT "memory_graph_dirty_pkey" PRIMARY KEY("project_id","memory_id")
);
--> statement-breakpoint
ALTER TABLE "memory_graph_dirty" ADD CONSTRAINT "memory_graph_dirty_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;