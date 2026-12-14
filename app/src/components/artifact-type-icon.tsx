import {
  BookOpen,
  BookPlus,
  BookX,
  Camera,
  Code2,
  FileDiff,
  FileDown,
  FileText,
  FileTypeCorner,
  Film,
  GitBranch,
  GitCommit,
  GitPullRequest,
  ListChecks,
  Music,
} from "lucide-react";
import type { ArtifactType } from "@/server/db/schema";

/**
 * The one icon per artifact type. The dialog, the transcript chip and row, and
 * the right sidebar all draw from this switch.
 */
export function ArtifactTypeIcon({ type, className }: { type: ArtifactType; className: string }) {
  switch (type) {
    case "commit":
      return <GitCommit className={className} />;
    case "branch-pushed":
      return <GitBranch className={className} />;
    case "pr":
      return <GitPullRequest className={className} />;
    case "memory-created":
      return <BookPlus className={className} />;
    case "memory-updated":
      return <BookOpen className={className} />;
    case "memory-deleted":
      return <BookX className={className} />;
    case "task":
      return <ListChecks className={className} />;
    case "screenshot":
      return <Camera className={className} />;
    case "html-snippet":
      return <Code2 className={className} />;
    case "diff":
      return <FileDiff className={className} />;
    case "markdown":
    case "text":
      return <FileText className={className} />;
    case "pdf":
      return <FileTypeCorner className={className} />;
    case "video":
      return <Film className={className} />;
    case "audio":
      return <Music className={className} />;
    case "file":
      return <FileDown className={className} />;
  }
}
