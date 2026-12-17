import type { SlackClient, SlackAttemptOptions } from "./client";

/** Every nested outbox helper shares the exact attempt's full budget and physical-send fence. */
export function withOutboxDispatchClient(
  client: SlackClient,
  attempt: SlackAttemptOptions,
): SlackClient {
  const { dispatch } = attempt;
  const combine = (supplied?: SlackAttemptOptions): SlackAttemptOptions => ({
    ...supplied,
    dispatch:
      dispatch && supplied?.checkWrite ? (send) => dispatch(send, supplied.checkWrite) : dispatch,
    signal:
      supplied?.signal && attempt.signal
        ? AbortSignal.any([supplied.signal, attempt.signal])
        : (supplied?.signal ?? attempt.signal),
  });
  return {
    ...client,
    authTest: (supplied) => client.authTest(combine(supplied)),
    assistantThreadsSetStatus: (payload, supplied) =>
      client.assistantThreadsSetStatus(payload, combine(supplied)),
    chatDelete: (payload, supplied) => client.chatDelete(payload, combine(supplied)),
    chatGetPermalink: (payload, supplied) => client.chatGetPermalink(payload, combine(supplied)),
    chatPostEphemeral: (payload, supplied) => client.chatPostEphemeral(payload, combine(supplied)),
    chatPostMessage: (payload, supplied) => client.chatPostMessage(payload, combine(supplied)),
    chatUnfurl: (payload, supplied) => client.chatUnfurl(payload, combine(supplied)),
    chatUpdate: (payload, supplied) => client.chatUpdate(payload, combine(supplied)),
    conversationsHistory: (payload, supplied) =>
      client.conversationsHistory(payload, combine(supplied)),
    conversationsInfo: (payload, supplied) => client.conversationsInfo(payload, combine(supplied)),
    conversationsMembers: (payload, supplied) =>
      client.conversationsMembers(payload, combine(supplied)),
    conversationsOpen: (payload, supplied) => client.conversationsOpen(payload, combine(supplied)),
    conversationsReplies: (payload, supplied) =>
      client.conversationsReplies(payload, combine(supplied)),
    filesCompleteUploadExternal: (payload, supplied) =>
      client.filesCompleteUploadExternal(payload, combine(supplied)),
    filesGetUploadURLExternal: (payload, supplied) =>
      client.filesGetUploadURLExternal(payload, combine(supplied)),
    filesInfo: (payload, supplied) => client.filesInfo(payload, combine(supplied)),
    reactionsAdd: (payload, supplied) => client.reactionsAdd(payload, combine(supplied)),
    reactionsRemove: (payload, supplied) => client.reactionsRemove(payload, combine(supplied)),
    uploadExternalFile: (payload, supplied) =>
      client.uploadExternalFile(payload, combine(supplied)),
    usersInfo: (userId, supplied) => client.usersInfo(userId, combine(supplied)),
  };
}
