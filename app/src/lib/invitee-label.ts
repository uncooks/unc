/**
 * The invitee as shown to anyone but the invitee: `@handle` for an invitation
 * made by handle, whose resolved address stays private, otherwise the address
 * the inviter typed.
 */
export function inviteeLabel(invitation: { email: string | null; handle: string | null }): string {
  return invitation.handle === null ? (invitation.email ?? "") : `@${invitation.handle}`;
}
