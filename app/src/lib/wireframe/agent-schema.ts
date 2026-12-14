import { z } from "zod";
import { wireframeDocumentSchema } from "./document-schema";

export function wireframeAgentSchemaFile(projectSlug: string): {
  path: string;
  content: string;
} {
  return {
    path: `${projectSlug}/wireframe/schema.json`,
    content: JSON.stringify(z.toJSONSchema(wireframeDocumentSchema), null, 2),
  };
}
