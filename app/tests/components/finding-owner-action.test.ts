import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ComposerUploadOwnership } from "@/lib/composer-upload-ownership";
import {
  UPLOAD_A,
  UPLOAD_B,
  flushMicrotasks,
  memoryOwnership,
  uploadPill,
} from "../helpers/upload-ownership";

const mocks = vi.hoisted(() => {
  const invalidate = () => vi.fn(() => Promise.resolve());
  return {
    confirmed: true,
    open: false,
    text: "",
    sentAction: null as "comment" | "reject" | null,
    pending: false,
    error: null as Error | null,
    mutateAsync: vi.fn((_input: object) => Promise.resolve({ ok: true })),
    ownership: null as ComposerUploadOwnership | null,
    mutationOptions: null as null | {
      onSuccess: (data: { ok: true }, variables: { action: "comment" | "reject" }) => Promise<void>;
      onError: (error: Error) => Promise<void>;
    },
    // open, text, uploading, sent action
    setters: [vi.fn(), vi.fn(), vi.fn(), vi.fn()],
    onOpenChange: vi.fn(),
    // The text field's composer handle: what Cmd/Ctrl+Enter and the buttons read.
    textNode: { getMarkdown: vi.fn(() => "") },
    commandRef: { current: null as { key: string; commandId: string } | null },
    invalidations: {
      getValidationTarget: invalidate(),
      validationSlice: invalidate(),
      findingDecisionCards: invalidate(),
      list: invalidate(),
    },
    toastSuccess: vi.fn(),
    toastError: vi.fn(),
  };
});

let stateIndex = 0;
let refIndex = 0;

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useEffect: vi.fn(),
    useId: () => "instance",
    useState: <T>(initial: T) => {
      const index = stateIndex++;
      const values = [mocks.open, mocks.text, false, mocks.sentAction];
      return [values[index] ?? initial, mocks.setters[index]];
    },
    useRef: <T>(initial: T) => {
      const values = [{ current: mocks.textNode }, mocks.commandRef];
      return (values[refIndex++] ?? { current: initial }) as { current: T };
    },
  };
});

// The real field pulls the whole Milkdown graph; the dialog only hands it props.
vi.mock("@/components/prose-input", () => ({
  ProseInput: function ProseInput() {
    return null;
  },
}));

vi.mock("@/hooks/use-composer-upload-ownership", () => ({
  useComposerUploadOwnership: () => mocks.ownership,
}));

vi.mock("@/contexts/finding-readiness", () => ({ useFindingReadiness: () => mocks.confirmed }));

vi.mock("sonner", () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}));

vi.mock("@/components/providers", () => ({
  trpc: {
    useUtils: () => ({
      task: {
        getValidationTarget: { invalidate: mocks.invalidations.getValidationTarget },
        validationSlice: { invalidate: mocks.invalidations.validationSlice },
        findingDecisionCards: { invalidate: mocks.invalidations.findingDecisionCards },
        list: { invalidate: mocks.invalidations.list },
      },
    }),
    task: {
      actOnValidationFinding: {
        useMutation: (options: typeof mocks.mutationOptions) => {
          mocks.mutationOptions = options;
          return {
            mutateAsync: mocks.mutateAsync,
            isPending: mocks.pending,
            error: mocks.error,
          };
        },
      },
    },
  },
}));

import { FindingOwnerAction } from "@/components/finding-owner-action";
import { DialogDescription } from "@/components/ui/dialog";

type TestElement = ReactElement<{
  children?: ReactNode;
  "data-testid"?: string;
  disabled?: boolean;
  onClick?: () => void;
}>;

interface SearchableProps {
  children?: ReactNode;
  required?: boolean;
  role?: string;
  initialFocus?: () => object | null;
}

/** Walks `children`, and a base-ui `render` element: the tooltip trigger
 *  carries its button there. */
function findByTestId(node: ReactNode, testId: string): TestElement | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement(child)) continue;
    const element = child as ReactElement<{
      children?: ReactNode;
      render?: ReactNode;
      "data-testid"?: string;
    }>;
    if (element.props["data-testid"] === testId) return element;
    const nested =
      findByTestId(element.props.render, testId) ?? findByTestId(element.props.children, testId);
    if (nested) return nested;
  }
  return undefined;
}

function findByProp(
  node: ReactNode,
  name: "required" | "role" | "initialFocus",
): ReactElement<SearchableProps> | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement(child)) continue;
    const element = child as ReactElement<SearchableProps>;
    if (name in element.props) return element;
    const nested = findByProp(element.props.children, name);
    if (nested) return nested;
  }
  return undefined;
}

function findByType(node: ReactNode, type: ReactElement["type"]): TestElement | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement(child)) continue;
    const element = child as TestElement;
    if (element.type === type) return element;
    const nested = findByType(element.props.children, type);
    if (nested) return nested;
  }
  return undefined;
}

function textOf(node: ReactNode): string {
  return Children.toArray(node)
    .map((child) =>
      typeof child === "string"
        ? child
        : isValidElement(child)
          ? textOf((child as TestElement).props.children)
          : "",
    )
    .join("");
}

function render(
  options: {
    text?: string;
    open?: boolean;
    sentAction?: "comment" | "reject" | null;
    pending?: boolean;
    error?: Error | null;
    enabled?: boolean;
  } = {},
) {
  mocks.text = options.text ?? "";
  mocks.open = options.open ?? false;
  mocks.sentAction = options.sentAction ?? null;
  mocks.pending = options.pending ?? false;
  mocks.error = options.error ?? null;
  mocks.textNode.getMarkdown.mockReturnValue(mocks.text);
  stateIndex = 0;
  refIndex = 0;
  return FindingOwnerAction({
    projectId: "project-1",
    taskId: "task-1",
    findingRef: "unc://proj/validation/12/3",
    findingLabel: "12/3: Retry forever",
    enabled: options.enabled ?? true,
    onOpenChange: mocks.onOpenChange,
  });
}

function click(tree: ReactNode, testId: string) {
  const control = findByTestId(tree, testId);
  if (!control?.props.onClick) throw new Error(`${testId} control missing`);
  control.props.onClick();
}

describe("FindingOwnerAction", () => {
  beforeEach(() => {
    mocks.confirmed = true;
    mocks.mutateAsync.mockReset();
    mocks.mutateAsync.mockImplementation(() => Promise.resolve({ ok: true }));
    mocks.ownership = null;
    mocks.mutationOptions = null;
    mocks.commandRef.current = null;
    mocks.setters.forEach((setter) => setter.mockReset());
    mocks.onOpenChange.mockReset();
    Object.values(mocks.invalidations).forEach((invalidate) => invalidate.mockClear());
    mocks.toastSuccess.mockReset();
    mocks.toastError.mockReset();
    vi.spyOn(crypto, "randomUUID").mockReturnValue("11111111-1111-4111-8111-111111111111");
  });

  it("renders an accessible required-text dialog and opens it", () => {
    const tree = render();
    const trigger = findByTestId(tree, "finding-owner-action-trigger");
    const comment = findByTestId(tree, "finding-owner-action-comment");
    const reject = findByTestId(tree, "finding-owner-action-reject");
    const field = findByProp(tree, "required");
    const dialogContent = findByProp(tree, "initialFocus");
    if (!trigger || !comment || !reject || !field || !dialogContent)
      throw new Error("dialog control missing");

    expect(trigger.props).toMatchObject({
      "aria-label": "Comment on or reject finding 12/3: Retry forever",
      disabled: false,
    });
    (trigger.props as { onClick: () => void }).onClick();
    expect(mocks.setters[0]).toHaveBeenCalledWith(true);
    // The host pins the row while the dialog is open.
    expect(mocks.onOpenChange).toHaveBeenCalledWith(true);
    expect(field.props).toMatchObject({
      ariaLabel: "Comment or rejection reason for finding 12/3: Retry forever",
      id: "finding-owner-action-text",
      required: true,
      disabled: false,
      uploadScope: { type: "task", taskId: "task-1" },
    });
    const getElementById = vi.fn(() => mocks.textNode);
    vi.stubGlobal("document", { getElementById });
    try {
      expect((dialogContent.props as { initialFocus: () => object | null }).initialFocus()).toBe(
        mocks.textNode,
      );
      expect(getElementById).toHaveBeenCalledWith("finding-owner-action-text");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(comment.props).toMatchObject({ disabled: true });
    expect(reject.props).toMatchObject({ disabled: true });
  });

  it("enables a standalone drawer after its target confirms, and guards submission before then", () => {
    mocks.confirmed = false;
    const held = render({ text: "Because." });
    expect(findByTestId(held, "finding-owner-action-trigger")?.props.disabled).toBe(true);
    expect(findByTestId(held, "finding-owner-action-comment")?.props.disabled).toBe(true);
    click(held, "finding-owner-action-reject");
    expect(mocks.mutateAsync).not.toHaveBeenCalled();
    mocks.confirmed = true;
    const fresh = render({ text: "Because." });
    expect(findByTestId(fresh, "finding-owner-action-trigger")?.props.disabled).toBe(false);
    expect(findByTestId(fresh, "finding-owner-action-comment")?.props.disabled).toBe(false);
    click(fresh, "finding-owner-action-comment");
    expect(mocks.mutateAsync).toHaveBeenCalledOnce();
  });

  it.each(["comment", "reject"] as const)(
    "submits %s with the exact ref and trimmed text, then reuses its command witness on retry",
    (action) => {
      const tree = render({ text: "  The runtime owns retry.  " });
      click(tree, `finding-owner-action-${action}`);
      click(tree, `finding-owner-action-${action}`);
      expect(mocks.mutateAsync).toHaveBeenCalledTimes(2);
      expect(mocks.mutateAsync).toHaveBeenNthCalledWith(1, {
        projectId: "project-1",
        taskId: "task-1",
        findingRef: "unc://proj/validation/12/3",
        action,
        text: "The runtime owns retry.",
        commandId: "11111111-1111-4111-8111-111111111111",
      });
      expect(mocks.mutateAsync.mock.calls[1]).toEqual(mocks.mutateAsync.mock.calls[0]);
    },
  );

  it("mints a new command when the same text switches from comment to reject", () => {
    const tree = render({ text: "Because." });
    click(tree, "finding-owner-action-comment");
    const first = mocks.commandRef.current;
    vi.spyOn(crypto, "randomUUID").mockReturnValue("22222222-2222-4222-8222-222222222222");
    click(tree, "finding-owner-action-reject");
    expect(first?.commandId).toBe("11111111-1111-4111-8111-111111111111");
    expect(mocks.mutateAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: "reject",
        commandId: "22222222-2222-4222-8222-222222222222",
      }),
    );
  });

  it("comments with the field as typed on Cmd/Ctrl+Enter, ahead of the debounced state", () => {
    const tree = render({ text: "Bec" });
    const field = findByProp(tree, "required") as
      | ReactElement<{ onSubmit: (markdown: string) => void }>
      | undefined;
    if (!field) throw new Error("text field missing");
    field.props.onSubmit("Because the runtime owns retry.\n");
    expect(mocks.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ action: "comment", text: "Because the runtime owns retry." }),
    );
  });

  it("does not submit blank text from the keyboard", () => {
    const field = findByProp(render(), "required") as
      | ReactElement<{ onSubmit: (markdown: string) => void }>
      | undefined;
    field?.props.onSubmit("  ");
    expect(mocks.mutateAsync).not.toHaveBeenCalled();
  });

  it("keeps an open dialog and its draft when a refresh closes the row", () => {
    // The row closed under the open dialog: no new trigger, the same draft.
    const tree = render({ open: true, enabled: false, text: "Keep this draft." });
    expect(findByTestId(tree, "finding-owner-action-trigger")).toBeUndefined();
    const field = findByProp(tree, "required");
    expect(field?.props).toMatchObject({ value: "Keep this draft." });
    expect(findByTestId(tree, "finding-owner-action-reject")?.props.disabled).toBe(false);
    click(tree, "finding-owner-action-reject");
    expect(mocks.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ action: "reject", text: "Keep this draft." }),
    );
  });

  it("locks the dialog while pending and exposes the mutation error for retry", () => {
    const pending = render({ text: "Because.", pending: true, sentAction: "reject" });
    expect(findByTestId(pending, "finding-owner-action-reject")?.props).toMatchObject({
      disabled: true,
    });
    expect(findByTestId(pending, "finding-owner-action-comment")?.props).toMatchObject({
      disabled: true,
    });
    const failed = render({ text: "Because.", error: new Error("recipient changed") });
    const alert = findByProp(failed, "role");
    expect(alert?.props).toMatchObject({ role: "alert", children: "recipient changed" });
    expect(findByTestId(failed, "finding-owner-action-reject")?.props).toMatchObject({
      disabled: false,
    });
  });

  it.each([
    ["comment", "Comment sent"],
    ["reject", "Finding rejected"],
  ] as const)(
    "invalidates every live host after a %s and every report host after failure",
    async (action, toast) => {
      render({ text: "Because." });
      if (!mocks.mutationOptions) throw new Error("mutation options missing");
      await mocks.mutationOptions.onSuccess({ ok: true }, { action });
      expect(mocks.invalidations.getValidationTarget).toHaveBeenCalledOnce();
      expect(mocks.invalidations.validationSlice).toHaveBeenCalledWith({
        projectId: "project-1",
        taskId: "task-1",
      });
      expect(mocks.invalidations.findingDecisionCards).toHaveBeenCalledWith({
        projectId: "project-1",
        taskId: "task-1",
      });
      expect(mocks.invalidations.list).toHaveBeenCalledWith({ projectId: "project-1" });
      expect(mocks.setters[0]).toHaveBeenCalledWith(false);
      expect(mocks.onOpenChange).toHaveBeenCalledWith(false);
      expect(mocks.setters[1]).toHaveBeenCalledWith("");
      expect(mocks.toastSuccess).toHaveBeenCalledWith(toast);

      Object.values(mocks.invalidations).forEach((invalidate) => invalidate.mockClear());
      await mocks.mutationOptions.onError(new Error("finding is closed"));
      expect(mocks.invalidations.getValidationTarget).toHaveBeenCalledOnce();
      expect(mocks.invalidations.findingDecisionCards).toHaveBeenCalledOnce();
      expect(mocks.invalidations.validationSlice).toHaveBeenCalledWith({
        projectId: "project-1",
        taskId: "task-1",
      });
      expect(mocks.invalidations.list).not.toHaveBeenCalled();
      expect(mocks.toastError).toHaveBeenCalledWith("finding is closed");
    },
  );

  it("deletes an upload whose pill left the text once the comment commits", async () => {
    const { ownership, deleted } = memoryOwnership();
    mocks.ownership = ownership;
    const field = findByProp(render(), "required") as
      | ReactElement<{ onUploaded: (ids: string[]) => void; onSubmit: (text: string) => void }>
      | undefined;
    if (!field) throw new Error("text field missing");
    field.props.onUploaded([UPLOAD_A, UPLOAD_B]);
    field.props.onSubmit(`Because ${uploadPill(UPLOAD_A)}`);
    await flushMicrotasks();
    expect(deleted()).toEqual([UPLOAD_B]);
    expect(ownership.owned()).toEqual([]);
  });

  it("deletes nothing when the action fails, and never deletes its uploads later", async () => {
    const { ownership, deleted } = memoryOwnership();
    mocks.ownership = ownership;
    mocks.mutateAsync.mockImplementationOnce(() => Promise.reject(new Error("server error")));
    const field = findByProp(render(), "required") as
      | ReactElement<{ onUploaded: (ids: string[]) => void; onSubmit: (text: string) => void }>
      | undefined;
    if (!field) throw new Error("text field missing");
    field.props.onUploaded([UPLOAD_A, UPLOAD_B]);
    field.props.onSubmit(`Because ${uploadPill(UPLOAD_A)}`);
    await flushMicrotasks();
    expect(deleted()).toEqual([]);
    expect(ownership.owned()).toEqual([UPLOAD_B]);
    // The retry drops the pill: the failed attempt's upload may be delivered.
    field.props.onSubmit("Because.");
    await flushMicrotasks();
    expect(deleted()).toEqual([UPLOAD_B]);
  });

  it("says who receives the text and what each button does", () => {
    const description = findByType(render(), DialogDescription);
    if (!description) throw new Error("dialog description missing");
    expect(textOf(description.props.children).replace(/\s+/g, " ").trim()).toBe(
      "A comment goes to the coordinator, and to the validator if it is reviewing, as your " +
        "input. The finding stays open. Reject closes the finding with your text as the reason.",
    );
  });
});
