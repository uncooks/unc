import { Children, isValidElement, type ReactElement, type ReactNode } from "react";

/** Walk JSX without mounting unrelated renderers, popovers or portals. */
export function jsxNodes<P extends { children?: ReactNode }>(node: ReactNode): ReactElement<P>[] {
  if (!isValidElement<P>(node)) return [];
  return [node, ...Children.toArray(node.props.children).flatMap(jsxNodes<P>)];
}

/** The text a shallow JSX node renders: its strings and numbers, in order. */
export function jsxText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!isValidElement<{ children?: ReactNode; text?: ReactNode }>(node)) return "";
  // A component given its sentence as `text` (no children) renders that text.
  if (node.props.children === undefined && typeof node.props.text === "string") {
    return node.props.text;
  }
  return Children.toArray(node.props.children).map(jsxText).join("");
}

export function callChild<P>(node: ReactElement<P>): ReactNode {
  if (typeof node.type !== "function") throw new Error("Expected a function child");
  return (node.type as (props: P) => ReactNode)(node.props);
}
