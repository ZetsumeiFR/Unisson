import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  define: {
    UNISSON_ORIGIN: JSON.stringify(
      new URL(process.env.UNISSON_SERVER_URL ?? "http://127.0.0.1:3001").origin
    ),
  },
  server: {
    host: "127.0.0.1",
    port: 3011,
    strictPort: true,
  },
  build: {
    target: "es2022",
  },
});
