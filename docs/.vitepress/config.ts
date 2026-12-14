import { fileURLToPath, URL } from "node:url";
import { defineConfig, type HeadConfig } from "vitepress";

/**
 * Where the built site is mounted. Defaults to the root, which is what a
 * standalone `pnpm build` and a plain `docker build` of Dockerfile.docs produce.
 * The hosted deployment passes `/docs/` (DOCS_BASE build arg), because there the
 * site is one path prefix on `unc.sh` rather than a host of its own.
 *
 * Must keep the leading and trailing slash - VitePress prefixes every asset URL
 * with this string verbatim.
 */
const base = process.env.DOCS_BASE ?? "/";

/**
 * Absolute URL of the site root, e.g. `https://unc.sh/docs/`. When set, the
 * build writes `sitemap.xml` at the root of the output. VitePress emits each
 * page URL relative to this, so it must include `base` and end with a slash.
 * Unset (the default), no sitemap is written, since a self-hosted build has no
 * canonical origin to put in it.
 */
const sitemapHostname = process.env.DOCS_SITEMAP_HOSTNAME;

export default defineConfig({
  base,

  sitemap: sitemapHostname ? { hostname: sitemapHostname } : undefined,

  // Share-card tags on every page, plus the canonical URL when the build knows
  // its origin. Each page answers at both `/x` and `/x.html` (nginx try_files),
  // so the canonical names the one the sitemap lists. The 404 page gets
  // neither, since it stands in for whatever URL missed.
  transformHead({ pageData, title, description }) {
    if (pageData.isNotFound) return;
    const tags: HeadConfig[] = [
      ["meta", { property: "og:type", content: "website" }],
      ["meta", { property: "og:site_name", content: "unc" }],
      ["meta", { property: "og:title", content: title }],
      ["meta", { property: "og:description", content: description }],
      ["meta", { name: "twitter:card", content: "summary" }],
    ];
    if (sitemapHostname) {
      // Same derivation as VitePress's own sitemap, with cleanUrls off.
      const path = pageData.relativePath
        .replace(/(^|\/)index\.md$/, "$1")
        .replace(/\.md$/, ".html");
      const url = new URL(path, sitemapHostname).href;
      tags.push(
        ["link", { rel: "canonical", href: url }],
        ["meta", { property: "og:url", content: url }],
      );
    }
    return tags;
  },

  // Replaces the default theme's nav bar with ours (theme/NavBar.vue). The
  // documented way to swap an internal component; the alternative - assembling
  // the header out of VPNavBar's slots and overriding its internals - meant
  // reimplementing a responsive component from outside it.
  vite: {
    resolve: {
      alias: [
        {
          find: /^.*\/VPNavBar\.vue$/,
          replacement: fileURLToPath(new URL("./theme/NavBar.vue", import.meta.url)),
        },
        {
          find: /^.*\/VPLocalNav\.vue$/,
          replacement: fileURLToPath(new URL("./theme/LocalNav.vue", import.meta.url)),
        },
        {
          find: /^.*\/VPDocAsideOutline\.vue$/,
          replacement: fileURLToPath(new URL("./theme/DocAsideOutline.vue", import.meta.url)),
        },
      ],
    },
  },

  title: "unc",
  description:
    "Self-hosted agent orchestrator. Your agents work in a VM, you steer from your phone.",

  head: [
    // `base` is NOT applied to head entries - VitePress rewrites asset URLs it
    // owns, but emits these hrefs exactly as written. Interpolate it by hand.
    ["link", { rel: "icon", href: `${base}assets/icon.svg`, type: "image/svg+xml" }],
  ],

  themeConfig: {
    // A pair rather than one media-query file: the theme is a class the reader
    // toggles, which can disagree with the OS.
    logo: { light: "/assets/wordmark.svg", dark: "/assets/wordmark-dark.svg", alt: "unc" },
    // The wordmark spells it; a site title beside it says it twice.
    siteTitle: false,

    // Empty on purpose: the docs' own structure is the sidebar, and the header
    // is provided by theme/Layout.vue.
    nav: [],

    // One list, four groups, in the order a reader meets them: get it running,
    // learn the model, connect it to the rest of your tools, look something up.
    // Reference is only the lookup pages - settings, states, tools, flags - not
    // a bucket for whatever has no other home.
    sidebar: [
      {
        text: "Start here",
        items: [
          { text: "Overview", link: "/" },
          { text: "Installation", link: "/getting-started/installation" },
          { text: "Quick start", link: "/getting-started/quick-start" },
          { text: "First multi-agent workflow", link: "/getting-started/first-workflow" },
          { text: "Production checklist", link: "/getting-started/production-checklist" },
          { text: "Mobile app", link: "/getting-started/mobile-app" },
        ],
      },
      {
        text: "Concepts",
        items: [
          // Alphabetical, like Reference: a reader looking up a concept knows
          // its name, and no reading order fits all of them.
          { text: "Accounts", link: "/concepts/accounts" },
          { text: "Architecture", link: "/concepts/architecture" },
          { text: "Artifacts", link: "/concepts/artifacts" },
          { text: "Collab", link: "/concepts/collab" },
          { text: "Documents", link: "/concepts/documents" },
          { text: "Git", link: "/concepts/git" },
          { text: "Goals", link: "/concepts/goals" },
          { text: "Loops", link: "/concepts/loops" },
          { text: "Memory", link: "/concepts/memory" },
          { text: "Nudges", link: "/concepts/nudges" },
          { text: "Previews", link: "/concepts/previews" },
          { text: "Projects", link: "/concepts/projects" },
          { text: "Roles", link: "/concepts/roles" },
          { text: "Rules", link: "/concepts/rules" },
          { text: "Runtimes", link: "/concepts/runtimes" },
          { text: "Security", link: "/concepts/security" },
          { text: "Tasks", link: "/concepts/tasks" },
          { text: "Todos", link: "/concepts/todos" },
          { text: "Validation", link: "/concepts/validation" },
          { text: "Wireframes", link: "/concepts/wireframes" },
          { text: "Workflows", link: "/concepts/workflows" },
        ],
      },
      {
        text: "Integrations",
        items: [
          { text: "GitHub App", link: "/integrations/github-app" },
          { text: "GitLab bot", link: "/integrations/gitlab-bot" },
          { text: "GitLab sign-in", link: "/integrations/gitlab" },
          { text: "MCP servers", link: "/integrations/mcp-servers" },
          { text: "Slack", link: "/integrations/slack" },
          { text: "unc.sh", link: "/integrations/unc-sh" },
          { text: "Webhooks", link: "/integrations/webhooks" },
          { text: "Schedules", link: "/integrations/schedules" },
        ],
      },
      {
        text: "Reference",
        items: [
          // Alphabetical: these are lookup pages, so the order a reader would
          // guess beats any narrative one.
          { text: "Agent states", link: "/reference/agent-states" },
          { text: "Configuration", link: "/reference/configuration" },
          { text: "Loop events", link: "/reference/loop-events" },
          { text: "MCP tools", link: "/reference/mcp-tools" },
          { text: "Runtime images", link: "/reference/runtime-images" },
          { text: "Secrets", link: "/reference/secrets" },
          { text: "Settings", link: "/reference/settings" },
          { text: "Task lifecycle", link: "/reference/task-lifecycle" },
          { text: "Telemetry", link: "/reference/telemetry" },
        ],
      },
    ],

    search: {
      provider: "local",
    },

    socialLinks: [{ icon: "github", link: "https://github.com/uncooks/unc" }],
  },
});
