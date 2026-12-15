import { spawn } from "bun";
import { buildTauriConfigOverride } from "../src/tauri-config";

const serverUrl = process.env.UNISSON_SERVER_URL;
if (!serverUrl) {
  throw new Error(
    "UNISSON_SERVER_URL is required (see apps/bridge/.env.schema)"
  );
}

const [command, ...rest] = process.argv.slice(2);
if (!command) {
  throw new Error("Usage: bun scripts/tauri.ts <build|dev> [tauri args]");
}

const override = JSON.stringify(buildTauriConfigOverride(serverUrl));
const tauri = spawn(
  [process.execPath, "x", "tauri", command, "--config", override, ...rest],
  { stdio: ["inherit", "inherit", "inherit"] }
);
process.exitCode = await tauri.exited;
