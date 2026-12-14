<script setup lang="ts">
import DefaultTheme, { VPNavBarSearch } from "vitepress/theme";

const { Layout } = DefaultTheme;
</script>

<template>
  <Layout>
    <!-- The only search box on the page. The header does not render one, and
         each VPNavBarSearch registers its own ⌘K listener, so a second
         instance would open a second modal on the shortcut. -->
    <template #sidebar-nav-before>
      <div class="unc-sidebar-search">
        <VPNavBarSearch />
      </div>
    </template>
  </Layout>
</template>
