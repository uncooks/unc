import { accountLandingUrl } from "@/lib/account-landing-url";
import { getUrlPolicy } from "@/server/routing/url-policy";
import { serverEnv } from "@/env/server";
import { renderEmail, type RenderedEmail } from "./layout";

export interface TemplatedEmail extends RenderedEmail {
  subject: string;
  tag: string;
}

const OWNER_IMAGE_PATH =
  /^\/api\/images\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/i;

/** Absolute PNG URL for an owner-image logo; other stored values fall back to the name. */
export function accountLogoUrl(logo: string | null | undefined, origin: string): string | null {
  return logo && OWNER_IMAGE_PATH.test(logo) ? `${origin}${logo}` : null;
}

function formatDate(date: Date): string {
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function roleLabel(role: string): string {
  return role.charAt(0).toUpperCase() + role.slice(1);
}

function article(word: string): string {
  return /^[aeiou]/i.test(word) ? "an" : "a";
}

export function invitationEmail(input: {
  invitationId: string;
  inviterName: string;
  account: { slug: string; logo: string | null };
  role: string;
  expiresAt: Date;
  ttlDays: number;
}): TemplatedEmail {
  const policy = getUrlPolicy();
  const origin = policy.canonicalOrigin;
  const heading = `Join ${input.account.slug} on unc`;
  return {
    tag: "invitation",
    subject: heading,
    ...renderEmail(
      {
        preheader: `${input.inviterName} invited you to the ${input.account.slug} account. The link expires in ${String(input.ttlDays)} days.`,
        account: {
          name: input.account.slug,
          logoUrl: accountLogoUrl(input.account.logo, origin),
        },
        heading,
        paragraphs: [
          `${input.inviterName} invited you to the **${input.account.slug}** account as ${article(input.role)} ${input.role}. Accept to see its projects and tasks.`,
        ],
        details: [
          { label: "Account", value: input.account.slug },
          { label: "Role", value: roleLabel(input.role) },
          { label: "Expires", value: formatDate(input.expiresAt) },
        ],
        action: {
          label: "Accept invitation",
          url: accountLandingUrl(
            `/invitations/${encodeURIComponent(input.invitationId)}`,
            input.account.slug,
            policy,
          ),
        },
      },
      origin,
    ),
  };
}

export function passwordResetEmail(input: { email: string; token: string }): TemplatedEmail {
  const origin = serverEnv().UNC_PUBLIC_URL;
  const host = new URL(origin).host;
  return {
    tag: "password-reset",
    subject: "Reset your unc password",
    ...renderEmail(
      {
        preheader: "Use this link to choose a new password. It expires in 1 hour.",
        heading: "Reset your password",
        paragraphs: [
          `Someone asked to reset the password for **${input.email}** on ${host}. Choose a new one with the link below. It expires in 1 hour.`,
          "If you didn't ask for this, your password stays the same.",
        ],
        action: {
          label: "Reset password",
          url: `${origin}/reset-password?token=${encodeURIComponent(input.token)}`,
        },
      },
      origin,
    ),
  };
}

export function verificationEmail(input: { email: string; url: string }): TemplatedEmail {
  const origin = serverEnv().UNC_PUBLIC_URL;
  return {
    tag: "email-verification",
    subject: "Verify your email for unc",
    ...renderEmail(
      {
        preheader: "Confirm your email address to sign in. The link expires in 24 hours.",
        heading: "Verify your email",
        paragraphs: [
          `Confirm **${input.email}** to finish setting up your unc account. The link expires in 24 hours.`,
        ],
        action: { label: "Verify email", url: input.url },
      },
      origin,
    ),
  };
}

export function emailChangeVerificationEmail(input: {
  email: string;
  url: string;
}): TemplatedEmail {
  const origin = serverEnv().UNC_PUBLIC_URL;
  return {
    tag: "email-change",
    subject: "Confirm your new email for unc",
    ...renderEmail(
      {
        preheader: "Confirm this address to use it to sign in. The link expires in 24 hours.",
        heading: "Confirm your new email",
        paragraphs: [
          `Someone asked to make **${input.email}** the sign-in email of a unc account. Confirm with the link below to switch to it. The link expires in 24 hours.`,
          "If you didn't ask for this, ignore this email and nothing changes.",
        ],
        action: { label: "Confirm email", url: input.url },
      },
      origin,
    ),
  };
}
