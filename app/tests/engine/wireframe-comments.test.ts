import { describe, expect, it } from "vitest";
import { formatWireframeCommentsMessage } from "@/server/engine/messages";

describe("wireframe comment delivery", () => {
  it("formats exact element-local geometry and the revision follow-up", () => {
    expect(
      formatWireframeCommentsMessage({
        ref: "unc://demo/wireframe/7-3",
        comments: [
          {
            elementId: "nested-button",
            elementName: "Save changes",
            offsetX: 14,
            offsetY: 9,
            body: "Align this with the pinned input.",
          },
        ],
      }),
    ).toBe(
      [
        "Wireframe comments on unc://demo/wireframe/7-3:",
        "- Save changes [nested-button] at (14, 9) px within the element: Align this with the pinned input.",
        "Read unc://demo/wireframe/7-3 and inspect its PNG before revising, if needed.",
      ].join("\n"),
    );
  });

  it("formats general feedback as a Markdown block, before the revision follow-up", () => {
    const ref = "unc://demo/wireframe/7-3";
    const feedback = "Overall:\n- Keep the form compact.";
    const block = `\n\nAdditional feedback:\n\n${feedback}\n\nRead ${ref} and inspect its PNG before revising, if needed.`;
    expect(formatWireframeCommentsMessage({ ref, comments: [], feedback })).toBe(
      `Wireframe comments on ${ref}:${block}`,
    );
    expect(
      formatWireframeCommentsMessage({
        ref,
        comments: [
          { elementId: "button", elementName: "Save", offsetX: 0, offsetY: 0, body: "Move." },
        ],
        feedback,
      }),
    ).toBe(
      `Wireframe comments on ${ref}:\n- Save [button] at (0, 0) px within the element: Move.${block}`,
    );
  });
});
