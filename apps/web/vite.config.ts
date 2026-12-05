import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { companionAssets } from "./companion-assets";

const target = process.env.GRM_DEV_API_URL ?? "http://127.0.0.1:3000";
export default defineConfig({
  plugins: [react(), companionAssets()],
  server: {
    proxy: { "/api": target, "/health": target, "/ready": target },
  },
});
