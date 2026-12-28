import {
  Children,
  isValidElement,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from "react";
import { ControlHint } from "@/components/ui/control-hint";

/** Walk JSX without mounting unrelated renderers, popovers or portals. */
export function jsxNodes<P extends { children?: ReactNode }>(node: ReactNode): ReactElement<P>[] {
  if (!isValidElement<P>(node)) return [];
  return [node, ...Children.toArray(childrenOf(node)).flatMap(jsxNodes<P>)];
}

/** `ControlHint` hands its control the id of its reason, so its child is a function. */
export function childrenOf(node: ReactElement<{ children?: ReactNode }>): ReactNode {
  if (!isControlHint(node)) return node.props.children;
  const { hint, children } = node.props;
  return children(hint ? "hint" : undefined);
}

function isControlHint(
  node: ReactElement,
): node is ReactElement<ComponentProps<typeof ControlHint>> {
  return node.type === ControlHint;
}

/** The text a shallow JSX node renders: its strings and numbers, in order. */
export function jsxText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!isValidElement<{ children?: ReactNode; text?: ReactNode }>(node)) return "";
  // A component given its sentence as `text` (no children) renders that text.
  if (node.props.children === undefined && typeof node.props.text === "string") {
    return node.props.text;
  }
  return Children.toArray(childrenOf(node)).map(jsxText).join("");
}

export function callChild<P>(node: ReactElement<P>): ReactNode {
  if (typeof node.type !== "function") throw new Error("Expected a function child");
  return (node.type as (props: P) => ReactNode)(node.props);
}
