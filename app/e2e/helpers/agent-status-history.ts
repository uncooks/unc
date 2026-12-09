import type { Page } from "@playwright/test";

/** Capture committed status text, including short-lived states between locator polls. */
export async function observeAgentStatusHistory(page: Page) {
  const observer = await page.evaluateHandle(() => {
    const history: string[] = [];
    const record = () => {
      const text = document.querySelector('[data-testid="agent-status-line"]')?.textContent;
      if (text && history.at(-1) !== text) history.push(text);
    };
    const mutation = new MutationObserver(record);
    mutation.observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    record();
    return {
      history,
      stop: () => {
        mutation.disconnect();
      },
    };
  });
  return {
    history: () => observer.evaluate(({ history }) => history),
    dispose: async () => {
      await observer.evaluate(({ stop }) => {
        stop();
      });
      await observer.dispose();
    },
  };
}
