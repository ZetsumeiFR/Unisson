import { spawn } from "bun";
import { ENV } from "../src/env";
import { buildTauriConfigOverride } from "../src/tauri-config";

// Validated by Varlock: the package scripts run this under `varlock run`.
const serverUrl = ENV.UNISSON_SERVER_URL;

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
