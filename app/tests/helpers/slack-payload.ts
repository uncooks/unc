export function slackCapabilityMetadata(token: string): string {
  return JSON.stringify({ capability: token });
}
