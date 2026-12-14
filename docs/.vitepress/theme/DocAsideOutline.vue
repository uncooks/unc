<script setup lang="ts">
// The default theme's page outline (VPDocAsideOutline.vue), swapped in through
// the alias in config.ts. One change: at the bottom of the page the marker
// spans every heading still on screen. The theme marks only the last heading
// there, so a click on a section near the end lands on a page that cannot
// scroll that far, and the outline points at a section the reader did not
// pick.
import { getScrollOffset, onContentUpdated, useData } from "vitepress";
import { onMounted, onUnmounted, onUpdated, ref, shallowRef } from "vue";
import VPDocOutlineItem from "vitepress/dist/client/theme-default/components/VPDocOutlineItem.vue";
import { useAside } from "vitepress/dist/client/theme-default/composables/aside.js";
import {
  getHeaders,
  resolveTitle,
} from "vitepress/dist/client/theme-default/composables/outline.js";
import { throttleAndDebounce } from "vitepress/dist/client/theme-default/support/utils.js";

const { frontmatter, theme } = useData();
const { isAsideEnabled } = useAside();

// The theme's MenuItem; its compiled composables ship without type declarations.
interface MenuItem {
  title: string;
  link: string;
  children?: MenuItem[];
}

const headers = shallowRef<MenuItem[]>([]);
const container = ref<HTMLElement>();
const marker = ref<HTMLElement>();
const rail = ref<HTMLElement>();

onContentUpdated(() => {
  headers.value = getHeaders(frontmatter.value.outline ?? theme.value.outline);
});

// Marker geometry: the 18px marker sits 9px into a 32px link row. The title
// above the links is visually hidden, so it adds no offset. The theme uses
// 7px, which centres the marker on the line box; the text sits low in that
// box, so the marker looked high next to it and the rail, which spans the
// marker's travel, ended level with the last row's descenders. 9px centres it
// on the text.
const MARKER_OFFSET = 9;
const MARKER_HEIGHT = 18;

function flatten(items: MenuItem[]): string[] {
  return items.flatMap((item) => [item.link, ...flatten(item.children ?? [])]);
}

function absoluteTop(element: HTMLElement): number {
  return element.getBoundingClientRect().top + window.scrollY;
}

let activeLinks: HTMLAnchorElement[] = [];

// The rail spans the marker's travel, from the first link's marker position to
// the last one's, measured from the links themselves.
function placeRail() {
  const links = container.value?.querySelectorAll<HTMLAnchorElement>("a.outline-link");
  if (!rail.value || !links || links.length === 0) return;
  const first = links[0];
  const last = links[links.length - 1];
  rail.value.style.top = `${first.offsetTop + MARKER_OFFSET}px`;
  rail.value.style.height = `${last.offsetTop - first.offsetTop + MARKER_HEIGHT}px`;
}

function activate(hashes: string[]) {
  for (const link of activeLinks) link.classList.remove("active");
  activeLinks = hashes
    .map((hash) =>
      container.value?.querySelector<HTMLAnchorElement>(`a[href="${decodeURIComponent(hash)}"]`),
    )
    .filter((link): link is HTMLAnchorElement => link != null);
  for (const link of activeLinks) link.classList.add("active");
  const first = activeLinks[0];
  const last = activeLinks[activeLinks.length - 1];
  placeRail();
  if (!marker.value) return;
  if (first && last) {
    marker.value.style.top = `${first.offsetTop + MARKER_OFFSET}px`;
    marker.value.style.height = `${last.offsetTop - first.offsetTop + MARKER_HEIGHT}px`;
    marker.value.style.opacity = "1";
  } else {
    marker.value.style.top = `${MARKER_OFFSET}px`;
    marker.value.style.height = `${MARKER_HEIGHT}px`;
    marker.value.style.opacity = "0";
  }
}

function setActive() {
  if (!isAsideEnabled.value) return;
  const scrollY = window.scrollY;
  const isBottom = Math.abs(scrollY + window.innerHeight - document.body.offsetHeight) < 1;
  const tops = flatten(headers.value)
    .map((link) => {
      const element = document.getElementById(decodeURIComponent(link.slice(1)));
      return { link, top: element ? absoluteTop(element) : Number.NaN };
    })
    .filter(({ top }) => !Number.isNaN(top))
    .sort((a, b) => a.top - b.top);
  if (tops.length === 0 || scrollY < 1) {
    activate([]);
    return;
  }
  const viewportTop = scrollY + getScrollOffset() + 4;
  if (isBottom) {
    const onScreen = tops.filter(({ top }) => top >= viewportTop - 8);
    const range = onScreen.length > 0 ? onScreen : tops.slice(-1);
    activate(range.map(({ link }) => link));
    return;
  }
  let active: string | null = null;
  for (const { link, top } of tops) {
    if (top > viewportTop) break;
    active = link;
  }
  activate(active ? [active] : []);
}

const onScroll = throttleAndDebounce(setActive, 100);

onMounted(() => {
  requestAnimationFrame(setActive);
  window.addEventListener("scroll", onScroll);
});
onUpdated(() => {
  requestAnimationFrame(setActive);
});
onUnmounted(() => {
  window.removeEventListener("scroll", onScroll);
});
</script>

<template>
  <nav
    aria-labelledby="doc-outline-aria-label"
    class="VPDocAsideOutline"
    :class="{ 'has-outline': headers.length > 0 }"
    ref="container"
  >
    <div class="content">
      <div class="outline-rail" ref="rail" />
      <div class="outline-marker" ref="marker" />

      <div aria-level="2" class="outline-title" id="doc-outline-aria-label" role="heading">
        {{ resolveTitle(theme) }}
      </div>

      <VPDocOutlineItem :headers="headers" :root="true" />
    </div>
  </nav>
</template>

<style scoped>
.VPDocAsideOutline {
  display: none;
}

.VPDocAsideOutline.has-outline {
  display: block;
}

.content {
  position: relative;
  /* Transparent: the rail below draws the line, over the marker's travel only.
     The border keeps the width the marker's `left: -1px` is placed against. */
  border-left: 1px solid transparent;
  padding-left: 16px;
  font-size: 13px;
  font-weight: 500;
}

.outline-rail {
  position: absolute;
  left: -1px;
  width: 1px;
  background-color: var(--vp-c-divider);
}

.outline-marker {
  position: absolute;
  top: 9px;
  left: -1px;
  z-index: 0;
  opacity: 0;
  width: 2px;
  border-radius: 2px;
  height: 18px;
  background-color: var(--vp-c-brand-1);
  transition:
    top 0.25s cubic-bezier(0, 1, 0.5, 1),
    height 0.25s cubic-bezier(0, 1, 0.5, 1),
    background-color 0.5s,
    opacity 0.25s;
}

/* "On this page" says nothing a reader beside the page can't see, and next to
   bold active links it read as one more of them. Hidden from view, it still
   names the nav for screen readers through `aria-labelledby`. */
.outline-title {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

/* Bold, as in the left sidebar. */
.content :deep(.outline-link.active) {
  font-weight: 600;
}
</style>
