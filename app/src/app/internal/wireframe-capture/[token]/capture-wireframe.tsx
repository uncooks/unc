import { WireframeSurface } from "@/components/wireframe/wireframe-surface";
import type { WireframeDocument } from "@/lib/wireframe/model";

export function CaptureWireframe({ document }: { document: WireframeDocument }) {
  return (
    <WireframeSurface
      elements={document.elements}
      theme={document.theme}
      mode="viewer"
      data-wireframe-ready="true"
    />
  );
}
