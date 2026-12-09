import { Children, isValidElement, type ReactElement, type ReactNode } from "react";

/** Walk JSX without mounting unrelated renderers, popovers or portals. */
export function jsxNodes<P extends { children?: ReactNode }>(node: ReactNode): ReactElement<P>[] {
  if (!isValidElement<P>(node)) return [];
  return [node, ...Children.toArray(node.props.children).flatMap(jsxNodes<P>)];
}

export function callChild<P>(node: ReactElement<P>): ReactNode {
  if (typeof node.type !== "function") throw new Error("Expected a function child");
  return (node.type as (props: P) => ReactNode)(node.props);
}
