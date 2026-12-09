/** Server attribution and literal mentions are part of the immutable approved body. */
export function summaryBody(name: string, body: string) {
  const safe = (value: string) => value.replaceAll("@", "@\u200b");
  return `Shared by ${safe(name.replace(/[\r\n]/g, " ").slice(0, 128))}:\n\n${safe(body)}`;
}
