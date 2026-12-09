<script setup lang="ts">
import { computed, inject, onMounted, ref } from "vue";
import { onContentUpdated, useData } from "vitepress";
import { useSidebar, useLocalNav } from "vitepress/theme";
// Not a public export, unlike the composables above. Imported by path so the
// outline dropdown behaves exactly as the theme's own does - its scroll
// tracking and click-outside handling are not worth reimplementing.
import VPLocalNavOutlineDropdown from "vitepress/dist/client/theme-default/components/VPLocalNavOutlineDropdown.vue";
import { getHeaders } from "vitepress/dist/client/theme-default/composables/outline.js";

/**
 * Replaces the default theme's VPNavBar wholesale (aliased in config.ts) rather
 * than being assembled out of its slots.
 *
 * Search is deliberately absent: it lives in the sidebar (see Layout.vue), and
 * each VPNavBarSearch registers its own ⌘K listener, so there must be exactly
 * one on the page.
 */
const { site, theme, frontmatter, isDark } = useData();
const { hasSidebar } = useSidebar();
const { headers } = useLocalNav();

// The Layout owns the sidebar's open state and exposes it only as VPLocalNav's
// `open-menu` event (see LocalNav.vue) - `useSidebar().open()` from here would
// move a ref nothing is bound to.
function openSidebar() {
  window.dispatchEvent(new CustomEvent("unc:open-sidebar"));
}

const toggleAppearance = inject("toggle-appearance", () => {
  isDark.value = !isDark.value;
});

/**
 * The two controls the default theme puts in its own bar below the header
 * (VPLocalNav, hidden in custom.css) live here instead, bracketing the row:
 * the sidebar on the far left, the page outline on the far right.
 */
const navHeight = ref(0);
onMounted(() => {
  navHeight.value = parseInt(
    getComputedStyle(document.documentElement).getPropertyValue("--vp-nav-height"),
  );
});
onContentUpdated(() => {
  headers.value = getHeaders(frontmatter.value.outline ?? theme.value.outline);
});
const hasOutline = computed(() => headers.value.length > 0);

// Root-relative, not absolute: these are plain anchors rather than VitePress
// links, so nothing prefixes them with `base`. `/` is the origin root - the
// docs themselves in a standalone build. `/login` and `/over` (Uncover) are origin-root paths
// served beside the docs on the same origin.
</script>

<template>
  <div class="unc-header">
    <button
      v-if="hasSidebar"
      class="unc-iconbtn unc-menu"
      type="button"
      aria-label="Open navigation"
      @click="openSidebar"
    >
      <span class="vpi-align-left" aria-hidden="true"></span>
    </button>

    <!--
      `target="_self"` on the links that leave the docs. VitePress's router
      intercepts every same-origin anchor and resolves it as a docs page, so
      the browser would never load `/`, `/over` or `/login` themselves. Its
      click handler skips any link carrying a `target`, which is the way out.
    -->
    <div class="unc-brand">
      <a class="unc-wordmark" href="/" target="_self" aria-label="unc home">
        <svg viewBox="0 0 543 244" role="img" aria-label="unc">
          <path d="M25 39V129C25 178.7 65.3 219 115 219S205 178.7 205 129V111" />
          <path d="M295 205V115C295 65.3 254.7 25 205 25S115 65.3 115 115V133" />
          <path
            d="M517.5 180.9L501.9 189.9C458.9 214.7 403.9 200 379 156.9C354.1 113.9 368.9 58.9 411.9 34L427.5 25"
          />
        </svg>
      </a>
      <svg class="unc-stage" viewBox="0 0 315 244" role="img" aria-label="Alpha">
        <path
          d="M290 25C240 85 225 219 125 219C60 219 25 175 25 122C25 69 60 25 125 25C225 25 240 159 290 219"
        />
      </svg>
    </div>

    <nav class="unc-links" aria-label="Product">
      <a class="unc-link is-current" :href="site.base">Docs</a>
      <a class="unc-link" href="/over" target="_self">Uncover</a>
      <a class="unc-link" href="/login" target="_self">Sign in</a>

      <button
        class="unc-iconbtn"
        type="button"
        :aria-label="isDark ? 'Switch to light theme' : 'Switch to dark theme'"
        @click="toggleAppearance"
      >
        <span class="vpi-sun unc-sun" aria-hidden="true"></span>
        <span class="vpi-moon unc-moon" aria-hidden="true"></span>
      </button>

      <a
        class="unc-iconbtn"
        href="https://github.com/uncooks/unc"
        target="_blank"
        rel="noopener noreferrer"
        aria-label="unc on GitHub"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path
            d="M12 .7a11.5 11.5 0 0 0-3.6 22.4c.6.1.8-.2.8-.6v-2.2c-3.3.7-4-1.4-4-1.4-.5-1.4-1.3-1.8-1.3-1.8-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.7 1.3 3.4 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-5.7 0-1.3.5-2.3 1.2-3.1-.1-.3-.5-1.5.1-3.1 0 0 1-.3 3.2 1.2a11 11 0 0 1 5.8 0C16 4.8 17 5.1 17 5.1c.6 1.6.2 2.8.1 3.1.8.8 1.2 1.8 1.2 3.1 0 4.4-2.8 5.4-5.5 5.7.4.4.8 1.1.8 2.2v3.3c0 .4.2.7.8.6A11.5 11.5 0 0 0 12 .7Z"
          />
        </svg>
      </a>

      <div v-if="hasOutline" class="unc-outline">
        <VPLocalNavOutlineDropdown :headers="headers" :nav-height="navHeight" />
      </div>
    </nav>
  </div>
</template>

<style scoped>
.unc-header {
  display: flex;
  align-items: center;
  gap: 12px;
  height: var(--vp-nav-height);
  padding: 0 24px;
}

/* From the width the sidebar becomes a column, the header takes the layout's
   own shell so its two ends line up with the page: `max-width` plus auto
   margins reproduces the sidebar's
   `max(32px, (100% - (--vp-layout-max-width - 64px)) / 2)` gutter exactly, which
   puts the wordmark over the search box and the icons over the outline column.
   Below that the layout is not centred and the content gutter is 24px, so the
   plain padding above is already correct. */
@media (min-width: 960px) {
  .unc-header {
    max-width: var(--vp-layout-max-width, 1440px);
    margin: 0 auto;
    padding: 0 32px;
  }
}

/* `.VPNav` is `pointer-events: none` so the page can be clicked through the
   transparent header; the theme re-enables it on VPNavBar's own elements, and
   this replaces VPNavBar. Granted to the controls only, so the empty middle of
   the row stays click-through as intended. */
.unc-menu,
.unc-brand,
.unc-links {
  pointer-events: auto;
}

/* Pushes the links right on its own, so the brand stays beside the menu button
   rather than being centred between them by `space-between`. */
.unc-brand {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  margin-right: auto;
  color: var(--vp-c-text-1);
}
.unc-wordmark {
  display: inline-flex;
  align-items: center;
  color: inherit;
}
.unc-wordmark svg {
  width: 66px;
  height: auto;
  overflow: visible;
}
.unc-wordmark path {
  fill: none;
  stroke: currentColor;
  stroke-width: 50;
  stroke-linecap: round;
}

/* The release stage, drawn as a subscript in the wordmark's own stroke and
   ink, its baseline on the wordmark's. */
.unc-stage {
  align-self: flex-end;
  width: 17px;
  height: auto;
  overflow: visible;
}
.unc-stage path {
  fill: none;
  stroke: currentColor;
  stroke-width: 58;
  stroke-linecap: round;
}

.unc-links {
  display: flex;
  align-items: center;
  gap: 22px;
}

.unc-link {
  font-size: 13px;
  font-weight: 500;
  color: var(--vp-c-text-2);
  white-space: nowrap;
  transition: color 0.25s;
}
.unc-link:hover,
.unc-link.is-current {
  color: var(--vp-c-text-1);
}

.unc-iconbtn {
  position: relative;
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  border-radius: 10px;
  color: var(--vp-c-text-2);
  transition:
    background 0.25s,
    color 0.25s;
}
.unc-iconbtn:hover {
  background: var(--vp-c-default-soft);
  color: var(--vp-c-text-1);
}
.unc-iconbtn svg {
  width: 19px;
  height: 19px;
  fill: currentColor;
}
/* The theme's mask icons size themselves in `em`, which off the button's 13px
   font came out smaller than the outline hamburger opposite it. */
.unc-iconbtn > [class^="vpi-"] {
  width: 19px;
  height: 19px;
}

/* The theme's own mask-icon classes supply the glyphs; only their box and the
   cross-fade are ours. Stacked absolutely so the two swap in place. */
.unc-sun,
.unc-moon {
  position: absolute;
  width: 19px;
  height: 19px;
  transition: opacity 0.25s;
}
.unc-sun {
  opacity: 1;
}
.unc-moon {
  opacity: 0;
}
:global(.dark) .unc-sun {
  opacity: 0;
}
:global(.dark) .unc-moon {
  opacity: 1;
}

/* The outline dropdown, reduced to the mirror image of the sidebar's hamburger:
   same glyph flipped, so the pair reads as "panel on the left" and "panel on
   the right". Its own trigger is a labelled button with a chevron. */
/* The component padded itself for the local-nav bar it used to sit in, which
   held its button 20px off the header's right edge while the sidebar hamburger
   sat flush against the left. */
.unc-outline :deep(.VPLocalNavOutlineDropdown) {
  position: relative;
  padding: 0;
}

/* The panel was written to span the full-width bar this component used to live
   in - `left: 16px; right: 16px`, and past the sidebar above 960px. With a
   `static` container it anchored to the fixed nav and opened mid-page; it now
   hangs off the button, right-aligned. */
.unc-outline :deep(.VPLocalNavOutlineDropdown .items) {
  top: calc(100% + 10px);
  right: 0;
  left: auto;
  width: 320px;
  max-width: calc(100vw - 32px);
}
.unc-outline :deep(.VPLocalNavOutlineDropdown button) {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  padding: 0;
  border-radius: 10px;
  color: var(--vp-c-text-2);
  transition:
    background 0.25s,
    color 0.25s;
}
.unc-outline :deep(.VPLocalNavOutlineDropdown button:hover) {
  background: var(--vp-c-default-soft);
  color: var(--vp-c-text-1);
}
.unc-outline :deep(.menu-text) {
  display: none;
}
.unc-outline :deep(.VPLocalNavOutlineDropdown button .icon) {
  --icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' fill='none' stroke='currentColor' stroke-linecap='round' stroke-linejoin='round' stroke-width='2' viewBox='0 0 24 24'%3E%3Cpath d='M21 6H3M15 12H3M17 18H3'/%3E%3C/svg%3E");
  width: 19px;
  height: 19px;
  margin: 0;
  /* Mirrored, so its ragged edge faces the side it opens from. */
  transform: scaleX(-1);
}
.unc-outline :deep(.VPLocalNavOutlineDropdown button.open .icon) {
  transform: scaleX(-1);
}

/* Both are the small-screen affordances for panes that are simply visible at
   desktop width, so they appear only once those panes collapse. 960px is where
   the theme turns the sidebar into a drawer; 1280px where the outline column
   goes. */
.unc-menu,
.unc-outline {
  display: none;
}
@media (max-width: 1279px) {
  .unc-outline {
    display: block;
  }
}
@media (max-width: 959px) {
  .unc-menu {
    display: grid;
  }
}

/* Below the full desktop layout the content runs up under the header, so it
   has to paint rather than let text scroll through it. */
@media (max-width: 1279px) {
  .unc-header {
    background: var(--vp-c-bg);
  }
}

/* The icon buttons and the wordmark carry the header on their own; the labels
   are the first thing to go when the row runs out of width. */
@media (max-width: 640px) {
  .unc-header {
    padding: 0 16px;
  }
  .unc-links {
    gap: 14px;
  }
  .unc-link.is-current {
    display: none;
  }
}
@media (max-width: 420px) {
  .unc-link {
    display: none;
  }
}
</style>
