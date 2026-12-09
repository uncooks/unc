"use client";

// Wrapper around ForceGraph2D that accepts `fgRef` as a plain prop.
//
// The parents load this file through `lazyComponent`, so ForceGraph2D is
// evaluated client-side only. They pass the graph ref as `fgRef`, and this
// wrapper hands it to ForceGraph2D's `ref`, the maintainer-recommended pattern
// for a lazily loaded graph.
//
// See: https://github.com/vasturiano/react-force-graph/issues/357
//      https://github.com/vasturiano/react-force-graph/issues/324

import type { RefObject } from "react";
import ForceGraph2D, { type ForceGraphMethods, type ForceGraphProps } from "react-force-graph-2d";

interface WrapperProps extends ForceGraphProps {
  fgRef?: RefObject<ForceGraphMethods | undefined>;
}

export default function MemoryMindmapInner({ fgRef, ...props }: WrapperProps) {
  return <ForceGraph2D ref={fgRef} {...props} />;
}
