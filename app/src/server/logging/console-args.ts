/**
 * Arguments of a console method, as the console wrappers receive and forward them. A tuple rather
 * than `Parameters<typeof console.log>`, which is `any[]`: spreading an `any[]` into the next
 * console method trips no-unsafe-argument, spreading this tuple does not.
 */
// oxlint-disable-next-line typescript/no-explicit-any -- Console methods take any value; the wrappers forward them uninspected.
export type ConsoleArgs = [message?: any, ...optionalParams: any[]];
