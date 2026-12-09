import DefaultTheme from "vitepress/theme";
import Layout from "./Layout.vue";
import "./custom.css";

const theme = {
  ...DefaultTheme,
  Layout,
};

export default theme;
