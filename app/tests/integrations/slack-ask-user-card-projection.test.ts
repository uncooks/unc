import { afterEach, describe, expect, it } from "vitest";
import { uiQuestionFixture, type UiQuestionFixture } from "../helpers/ui-question-fixture";

let f: UiQuestionFixture | undefined;
afterEach(async () => {
  await f?.cleanup();
  f = undefined;
});
describe("questions stay in the task UI", () => {
  it("does not create or refresh Slack question cards", async () => {
    f = await uiQuestionFixture();
    await f.ask("When?");
    await f.drain();
    expect(
      (await f.ops()).filter((op) =>
        /^(question-notice:|question-answer:|slack-question-card:)/.test(op.idempotencyKey),
      ),
    ).toEqual([]);
    expect(f.fake.callsTo("chat.postMessage")).toEqual([]);
    expect(f.fake.callsTo("chat.update")).toEqual([]);
    expect(await f.todo()).toMatchObject({ completed: false });
  });
});
