import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationCard } from "@/lib/notifications";
import { TenantHostProvider } from "@/contexts/tenant-host";
import { NotificationCards } from "@/components/notification-cards";
import { must } from "../helpers/assert";

interface LinkProps {
  href: string;
  prefetch: boolean;
  className: string;
  children: ReactNode;
  onNavigate?: (event: { preventDefault(): void }) => void;
}
interface MutationCallbacks {
  onSuccess(): void;
  onError(error: Error): void;
}
const controls = vi.hoisted(() => ({
  cards: [] as NotificationCard[],
  mobile: false,
  links: [] as LinkProps[],
  setOpenMobile: vi.fn<(open: boolean) => void>(),
  ack: {
    mutate: vi.fn<(input: { taskId: string }) => void>(),
    isPending: false,
    variables: { taskId: "" },
  },
  ackAll: { mutate: vi.fn<() => void>(), isPending: false },
  ackCallbacks: null as MutationCallbacks | null,
  ackAllCallbacks: null as MutationCallbacks | null,
  invalidate: vi.fn<() => Promise<void>>(() => Promise.resolve()),
  push: vi.fn<(href: string) => void>(),
  error: vi.fn<(message: string) => void>(),
}));
vi.mock("@/contexts/notification-cards", () => ({
  useVisibleNotificationCards: () => controls.cards,
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => controls.mobile }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: controls.push }) }));
vi.mock("next/link", () => ({
  default: (props: LinkProps) => {
    controls.links.push(props);
    return createElement("a", { href: props.href, className: props.className }, props.children);
  },
}));
vi.mock("sonner", () => ({ toast: { error: controls.error } }));
vi.mock("@/components/providers", () => ({
  trpc: {
    useUtils: () => ({ notifications: { list: { invalidate: controls.invalidate } } }),
    notifications: {
      ack: {
        useMutation: (callbacks: MutationCallbacks) => {
          controls.ackCallbacks = callbacks;
          return controls.ack;
        },
      },
      ackAll: {
        useMutation: (callbacks: MutationCallbacks) => {
          controls.ackAllCallbacks = callbacks;
          return controls.ackAll;
        },
      },
    },
  },
}));
vi.mock("@/components/ui/sidebar", () => ({
  useSidebar: () => ({ setOpenMobile: controls.setOpenMobile }),
}));
function card(changes: Partial<NotificationCard> = {}): NotificationCard {
  return {
    id: "card-a",
    taskId: "task-a",
    accountSlug: "acme",
    taskNumber: 42,
    taskTitle: "Choose pricing",
    title: "Question title",
    body: "Which tier?",
    url: "/acme/proj/42?view=result",
    category: "question",
    severity: "amber",
    createdAt: new Date(1),
    ...changes,
  };
}
function render(tenantSlug: string | null = null) {
  return renderToStaticMarkup(
    createElement(
      TenantHostProvider,
      {
        policy: { canonicalOrigin: "https://unc.test", subdomains: tenantSlug !== null },
        tenantSlug,
      },
      createElement(NotificationCards),
    ),
  );
}
function decode(value: string) {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}
function textOf(html: string) {
  return decode(html.replace(/<[^>]*>/g, ""));
}
function buttons(html: string) {
  return [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map((match) => ({
    attrs: match[1] ?? "",
    text: textOf(match[2] ?? ""),
  }));
}
function containerAttrs(html: string) {
  return must(/<section\b([^>]*)>/.exec(html)?.[1], "notification section");
}
beforeEach(() => {
  controls.cards = [];
  controls.mobile = false;
  controls.links = [];
  controls.ack.isPending = false;
  controls.ack.variables = { taskId: "" };
  controls.ackAll.isPending = false;
  vi.clearAllMocks();
});

describe("NotificationCards markup", () => {
  it.each([false, true])("has no stack when no card is pending, mobile=%s", (mobile) => {
    controls.mobile = mobile;
    expect(render()).toBe("");
    expect(controls.links).toEqual([]);
  });
  it.each([
    ["question", "Question"],
    ["planApproval", "Plan approval"],
    ["taskReview", "Task ready for review"],
    ["taskErrored", "Task errored"],
    ["goalReached", "Goal reached"],
    ["goalInput", "Goal needs your input"],
    ["goalMilestone", "Goal progress"],
  ] as const)(
    "falls back to the %s label when the card title repeats the task, with identity, body and dismiss",
    (category, label) => {
      controls.cards = [card({ category, title: "Choose pricing" })];
      const html = render();
      const anchor = must([...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)][0], "task link");
      expect(textOf(anchor[2] ?? "")).toBe(`${label}#42Choose pricingWhich tier?`);
      expect(decode(anchor[1] ?? "")).toContain('href="/acme/proj/42?view=result&unc_ack=card-a"');
      expect(anchor[2]).not.toContain("<button");
      expect(html.match(/data-testid="notification-card"/g)).toHaveLength(1);
      expect(html).toContain('data-notification-id="card-a"');
      const dismiss = must(buttons(html)[0], "dismiss button");
      expect(decode(dismiss.attrs)).toContain(`aria-label="Dismiss ${label} for task 42"`);
      expect(dismiss.attrs).toContain('type="button"');
      expect(buttons(html)).toHaveLength(1);
      expect(textOf(html)).not.toContain("Dismiss all");
    },
  );
  it("shows the card title as eyebrow and never repeats the task title in the body", () => {
    controls.cards = [
      card({ title: "Plan needs a decision", body: "Choose pricing: validator flagged scope" }),
      card({ id: "card-b", taskId: "task-b", taskNumber: 43, body: "Choose pricing" }),
    ];
    const anchors = [...render().matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/g)].map((m) =>
      textOf(m[1] ?? ""),
    );
    expect(anchors).toEqual([
      "Plan needs a decision#42Choose pricingvalidator flagged scope",
      "Question title#43Choose pricing",
    ]);
  });
  it.each([
    ["amber", "--tone-attention"],
    ["green", "--tone-active"],
    ["red", "--tone-error"],
  ] as const)("tints a %s card with a muted fill and border, no shadow", (severity, tone) => {
    controls.cards = [card({ severity })];
    const html = render();
    expect(html).toContain(`background:color-mix(in srgb, var(${tone}) 12%, transparent)`);
    expect(html).toContain(`border-color:color-mix(in srgb, var(${tone}) 25%, transparent)`);
    expect(html).toContain(`color:var(${tone})`);
    expect(html).toContain(`data-severity="${severity}"`);
    expect(html).not.toContain("shadow");
    expect(html).toContain("text-sm text-t2");
  });
  it.each([false, true])("shows Dismiss all only for multiple cards, mobile=%s", (mobile) => {
    controls.mobile = mobile;
    controls.cards = [card(), card({ id: "card-b", taskId: "task-b", taskNumber: 43 })];
    const html = render();
    const header = must(
      buttons(html).find((button) => button.text === "Dismiss all"),
      "bulk dismiss button",
    );
    expect(header.attrs).toContain("btn btn-ghost");
    expect(html).toContain("h-9");
    expect(textOf(html)).toContain("2 notificationsDismiss all");
    expect(buttons(html)).toHaveLength(3);
    const attrs = containerAttrs(html);
    expect(attrs).toContain('aria-label="Notifications"');
    expect(attrs).toContain('data-testid="notification-sidebar-stack"');
    for (const token of ["absolute", "inset-x-0", "top-2", "z-20", "overflow-y-auto"])
      expect(attrs).toContain(token);
    expect(attrs).toContain(mobile ? "bg-[var(--content)]" : "bg-[var(--shell)]");
    expect(html).not.toContain('role="dialog"');
  });
  it("disables only the in-flight task's dismiss control and an in-flight bulk action", () => {
    controls.cards = [card(), card({ id: "card-b", taskId: "task-b", taskNumber: 43 })];
    controls.ack.isPending = true;
    controls.ack.variables = { taskId: "task-a" };
    controls.ackAll.isPending = true;
    const rendered = buttons(render());
    expect(rendered[0]?.attrs).toContain("disabled");
    expect(rendered[1]?.attrs).toContain("disabled");
    expect(rendered[2]?.attrs).not.toContain("disabled");
  });
  it("escapes task and body text without creating injected markup", () => {
    controls.cards = [card({ taskTitle: "<script>title</script>", body: "<b>Pick & confirm</b>" })];
    const html = render();
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>");
    expect(textOf(html)).toContain("#42<script>title</script><b>Pick & confirm</b>");
  });
});

describe("NotificationCards navigation and acknowledgement callbacks", () => {
  it("uses a real task href without prefetch and acknowledges that exact task on SPA navigation", () => {
    controls.cards = [card()];
    render();
    const link = must(controls.links[0], "task link props");
    expect(link.href).toBe("/acme/proj/42?view=result&unc_ack=card-a");
    expect(link.prefetch).toBe(false);
    const preventDefault = vi.fn();
    must(link.onNavigate, "local SPA handler")({ preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(controls.push).toHaveBeenCalledExactlyOnceWith("/acme/proj/42?view=result");
    expect(controls.ack.mutate).toHaveBeenCalledExactlyOnceWith({ taskId: "task-a" });
    expect(controls.ackAll.mutate).not.toHaveBeenCalled();
    expect(controls.setOpenMobile).not.toHaveBeenCalled();
  });
  it("closes the mobile drawer when a card navigates", () => {
    controls.mobile = true;
    controls.cards = [card()];
    render();
    must(controls.links[0]?.onNavigate, "local SPA handler")({ preventDefault: vi.fn() });
    expect(controls.setOpenMobile).toHaveBeenCalledExactlyOnceWith(false);
  });
  it("leaves a cross-account card click to the browser with the acknowledgement token", () => {
    controls.cards = [card({ accountSlug: "beta", url: "/beta/proj/42?view=result#answer" })];
    const html = render("acme");
    const link = must(controls.links[0], "cross-account link");
    // Native navigation is responsible for sending unc_ack to the destination.
    expect(decode(html)).toContain(
      'href="https://beta.unc.test/proj/42?view=result&unc_ack=card-a#answer"',
    );
    expect(link.onNavigate).toBeUndefined();
    expect(controls.push).not.toHaveBeenCalled();
    expect(controls.ack.mutate).not.toHaveBeenCalled();
  });

  it("preserves the task query and fragment in the native acknowledgement link", () => {
    controls.cards = [card({ id: "card/with space", url: "/acme/proj/42?view=result#answer" })];
    render();
    expect(controls.links[0]?.href).toBe(
      "/acme/proj/42?view=result&unc_ack=card%2Fwith+space#answer",
    );
  });
  it("refreshes the authoritative list on success and reports failed acknowledgements", () => {
    controls.cards = [card()];
    render();
    for (const callback of [controls.ackCallbacks, controls.ackAllCallbacks]) {
      const handlers = must(callback, "mutation callbacks");
      handlers.onSuccess();
      handlers.onError(new Error("Acknowledge failed"));
    }
    expect(controls.invalidate).toHaveBeenCalledTimes(2);
    expect(controls.error).toHaveBeenCalledTimes(2);
    expect(controls.error).toHaveBeenCalledWith("Acknowledge failed");
    expect(textOf(render())).toContain("Which tier?");
  });
});
