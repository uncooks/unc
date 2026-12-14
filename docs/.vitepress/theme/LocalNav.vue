<script setup lang="ts">
import { onMounted, onUnmounted } from "vue";

/**
 * Replaces the default theme's VPLocalNav (aliased in config.ts). Its two
 * controls now live in the header (NavBar.vue), so this renders nothing - but
 * it still has to exist, because the theme's Layout owns the sidebar's open
 * state and only exposes it here, as this component's `open-menu` event.
 *
 * `useSidebar()` is no use for that: it builds fresh state on every call, so a
 * second caller's `open()` moves a ref nothing is bound to. The header asks
 * through a window event and this forwards it to the Layout.
 */
defineProps<{ open: boolean }>();
const emit = defineEmits<{ (e: "open-menu"): void }>();

function onRequest() {
  emit("open-menu");
}

onMounted(() => {
  window.addEventListener("unc:open-sidebar", onRequest);
});
onUnmounted(() => {
  window.removeEventListener("unc:open-sidebar", onRequest);
});
</script>

<template><span hidden /></template>
