/**
 * Extra arguments a `setTimeout` mock receives and forwards to the native timer or the callback.
 * A tuple rather than the `any[]` that `setTimeout`'s generic infers: spreading an `any[]` trips
 * no-unsafe-argument, spreading this tuple does not.
 */
// oxlint-disable-next-line typescript/no-explicit-any -- Timer arguments are whatever the scheduler passed; the mocks forward them uninspected.
export type TimerArgs = [arg?: any, ...rest: any[]];
