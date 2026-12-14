/**
 * The one transactional email layout. `layout.reference.html` is the visual
 * reference; colours are the light/dark tokens of `app/src/app/globals.css`,
 * inlined because mail clients drop CSS variables. Individual emails fill
 * {@link EmailSlots} and never write markup.
 */
import { serverEnv } from "@/env/server";

export interface EmailSlots {
  /** Inbox preview line, hidden in the body. */
  preheader: string;
  /** Header right side: the logo PNG (absolute URL) or, without one, the name in t2. */
  account?: { name: string; logoUrl?: string | null };
  heading: string;
  /** Plain text; `**bold**` runs are the only markup. */
  paragraphs: readonly string[];
  details?: readonly { label: string; value: string }[];
  /** One centered primary action, followed by a paste-this-link fallback. */
  action?: { label: string; url: string };
}

export interface RenderedEmail {
  html: string;
  text: string;
}

const LIGHT = {
  page: "#eae9e8",
  card: "#ffffff",
  cardBorder: "rgba(35, 34, 30, 0.2)",
  t1: "#23221e",
  t2: "#605f5b",
  t3: "#969491",
  rule: "rgba(35, 34, 30, 0.11)",
  button: "#23221e",
  buttonText: "#ffffff",
} as const;

const DARK = {
  page: "#100f0d",
  card: "#201e1a",
  cardBorder: "rgba(255, 255, 255, 0.18)",
  t1: "#f2f1ec",
  t2: "#a9a7a3",
  t3: "#74726e",
  rule: "rgba(255, 255, 255, 0.12)",
  button: "#f2f1ec",
  buttonText: "#131210",
} as const;

const SANS = `-apple-system, system-ui, "Segoe UI", Roboto, Helvetica, Arial, sans-serif`;
const MONO = `ui-monospace, "SF Mono", Menlo, Consolas, monospace`;

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);
}

/** Style attribute value; double quotes inside font stacks are entity-encoded. */
function style(value: string): string {
  return escapeHtml(value.replace(/\s+/g, " ").trim());
}

const BOLD = /\*\*(.+?)\*\*/g;

function paragraphHtml(text: string): string {
  let out = "";
  let last = 0;
  for (const match of text.matchAll(BOLD)) {
    out += escapeHtml(text.slice(last, match.index));
    out += `<strong>${escapeHtml(match[1] ?? "")}</strong>`;
    last = match.index + match[0].length;
  }
  return out + escapeHtml(text.slice(last));
}

function paragraphText(text: string): string {
  return text.replace(BOLD, "$1");
}

const HEAD_STYLE = `
  body { margin: 0; padding: 0; background: ${LIGHT.page}; }
  a { color: ${LIGHT.t1}; }
  @media (prefers-color-scheme: dark) {
    body, .shell { background: ${DARK.page} !important; }
    .card { background: ${DARK.card} !important; border-color: ${DARK.cardBorder} !important; }
    .t1 { color: ${DARK.t1} !important; }
    .t2 { color: ${DARK.t2} !important; }
    .t3 { color: ${DARK.t3} !important; }
    .rule { border-color: ${DARK.rule} !important; }
    .btn { background: ${DARK.button} !important; }
    .btn a { color: ${DARK.buttonText} !important; }
    a { color: ${DARK.t1} !important; }
    .wm-light { display: none !important; }
    .wm-dark { display: block !important; max-height: none !important; overflow: visible !important; }
  }
  @media (max-width: 620px) {
    .pad { padding-left: 24px !important; padding-right: 24px !important; }
  }
`;

function headerHtml(origin: string, account: EmailSlots["account"]): string {
  const wordmark = (theme: "light" | "dark") =>
    `<img class="wm-${theme}" src="${escapeHtml(`${origin}/email/wordmark-${theme}.png`)}" width="54" height="24" alt="unc" style="${style(
      theme === "light"
        ? "display: block; width: 54px; height: 24px; border: 0"
        : "display: none; max-height: 0; overflow: hidden; mso-hide: all; width: 54px; height: 24px; border: 0",
    )}" />`;
  const right = !account
    ? ""
    : account.logoUrl
      ? `<img src="${escapeHtml(account.logoUrl)}" width="24" height="24" alt="${escapeHtml(account.name)}" style="${style(
          "display: block; width: 24px; height: 24px; border: 0; border-radius: 6px",
        )}" />`
      : `<span class="t2" style="${style(`font: 600 15px/24px ${SANS}; color: ${LIGHT.t2}`)}">${escapeHtml(account.name)}</span>`;
  return `<tr><td style="padding: 0 4px 20px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td valign="middle">${wordmark("light")}${wordmark("dark")}</td>
<td align="right" valign="middle">${right}</td>
</tr></table>
</td></tr>`;
}

function detailsHtml(details: NonNullable<EmailSlots["details"]>): string {
  const rows = details
    .map((row, index) => {
      const last = index === details.length - 1;
      const border = `border-top: 1px solid ${LIGHT.rule};${last ? ` border-bottom: 1px solid ${LIGHT.rule};` : ""}`;
      return `<tr>
<td class="t2 rule" width="96" valign="top" style="${style(`padding: 8px 0; color: ${LIGHT.t2}; ${border}`)}">${escapeHtml(row.label)}</td>
<td class="t1 rule" valign="top" style="${style(`padding: 8px 0; color: ${LIGHT.t1}; ${border}`)}">${escapeHtml(row.value)}</td>
</tr>`;
    })
    .join("\n");
  return `<tr><td class="pad" style="padding: 20px 40px 0">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="${style(`font: 400 13px/20px ${SANS}`)}">
${rows}
</table>
</td></tr>`;
}

function actionHtml(action: NonNullable<EmailSlots["action"]>): string {
  const url = escapeHtml(action.url);
  return `<tr><td class="pad" align="center" style="padding: 28px 40px 0">
<table role="presentation" cellpadding="0" cellspacing="0" align="center"><tr>
<td class="btn" style="${style(`background: ${LIGHT.button}; border-radius: 8px`)}"><a href="${url}" style="${style(
    `display: inline-block; padding: 10px 18px; font: 500 14px/20px ${SANS}; color: ${LIGHT.buttonText}; text-decoration: none`,
  )}">${escapeHtml(action.label)}</a></td>
</tr></table>
</td></tr>
<tr><td class="pad t3" align="center" style="${style(
    `padding: 16px 40px 0; text-align: center; font: 400 12px/18px ${SANS}; color: ${LIGHT.t3}`,
  )}">Or paste this link into your browser:<br /><a href="${url}" class="t2" style="${style(
    `color: ${LIGHT.t2}; font-family: ${MONO}; word-break: break-all`,
  )}">${url}</a></td></tr>`;
}

/** Slot object → HTML document plus its plain-text alternative. */
export function renderEmail(
  slots: EmailSlots,
  origin: string = serverEnv().UNC_PUBLIC_URL,
): RenderedEmail {
  const host = new URL(origin).host;
  const paragraphs = slots.paragraphs
    .map(
      (paragraph) =>
        `<tr><td class="pad t1" style="${style(
          `padding: 12px 40px 0; font: 400 15px/24px ${SANS}; color: ${LIGHT.t1}`,
        )}">${paragraphHtml(paragraph)}</td></tr>`,
    )
    .join("\n");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="light dark" />
<meta name="supported-color-schemes" content="light dark" />
<title>${escapeHtml(slots.heading)}</title>
<style>${HEAD_STYLE}</style>
</head>
<body>
<div style="display: none; max-height: 0; overflow: hidden; opacity: 0">${escapeHtml(slots.preheader)}</div>
<table role="presentation" class="shell" width="100%" cellpadding="0" cellspacing="0" style="background: ${LIGHT.page}">
<tr><td align="center" style="padding: 40px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width: 560px">
${headerHtml(origin, slots.account)}
<tr><td class="card" style="${style(
    `background: ${LIGHT.card}; border: 1px solid ${LIGHT.cardBorder}; border-radius: 14px`,
  )}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
<tr><td class="pad t1" style="${style(
    `padding: 36px 40px 0; font: 600 20px/28px ${SANS}; color: ${LIGHT.t1}`,
  )}">${escapeHtml(slots.heading)}</td></tr>
${paragraphs}
${slots.details?.length ? detailsHtml(slots.details) : ""}
${slots.action ? actionHtml(slots.action) : ""}
<tr><td style="height: 36px; line-height: 36px; font-size: 0">&nbsp;</td></tr>
</table>
</td></tr>
<tr><td style="padding: 20px 4px 0">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="${style(`font: 400 12px/18px ${SANS}`)}"><tr>
<td class="t3" valign="top" style="color: ${LIGHT.t3}">Not expecting this? Ignore it.</td>
<td class="t3" align="right" valign="top" style="color: ${LIGHT.t3}">Sent by <a href="${escapeHtml(origin)}" class="t3" style="color: ${LIGHT.t3}">${escapeHtml(host)}</a></td>
</tr></table>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>
`;
  const text = [
    slots.heading,
    ...slots.paragraphs.map(paragraphText),
    slots.details?.length
      ? slots.details.map((row) => `${row.label}: ${row.value}`).join("\n")
      : null,
    slots.action ? `${slots.action.label}: ${slots.action.url}` : null,
    `--\nNot expecting this? Ignore it.\nSent by ${host}`,
  ]
    .filter((block): block is string => block !== null)
    .join("\n\n");
  return { html, text: `${text}\n` };
}
