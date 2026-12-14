import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { varlockVitePlugin } from "@varlock/vite-integration";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  server: {
    host: "127.0.0.1",
    port: 3001,
    proxy: {
      "/rpc": {
        target: "http://127.0.0.1:3000",
        changeOrigin: false,
        ws: false,
      },
      "/api/auth": {
        target: "http://127.0.0.1:3000",
        changeOrigin: false,
        ws: false,
      },
      "/api-reference": {
        target: "http://127.0.0.1:3000",
        changeOrigin: false,
        ws: false,
      },
    },
  },
  resolve: {
    tsconfigPaths: true,
  },
  plugins: [
    varlockVitePlugin({ ssrInjectMode: "auto-load" }),
    tailwindcss(),
    tanstackRouter({
      target: "react",
      autoCodeSplitting: true,
    }),
    react(),
  ],
});
