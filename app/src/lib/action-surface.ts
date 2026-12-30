/** Whether an action still has a visible host for its asynchronous refusal. */
export function actionSurfaceIsVisible(element: HTMLElement | null | undefined): boolean {
  return (
    !!element?.isConnected &&
    element.closest('[hidden], [inert], [aria-hidden="true"], [data-ending-style]') === null &&
    element.getClientRects().length > 0
  );
}
