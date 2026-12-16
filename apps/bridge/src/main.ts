import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { emit, emitTo, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { openUrl } from "@tauri-apps/plugin-opener";
import { load } from "@tauri-apps/plugin-store";
import {
  PAIR_REQUESTED_EVENT,
  STATUS_EVENT,
  STATUS_REQUEST_EVENT,
  UNLINK_EVENT,
} from "./events";
import type { Status } from "./pairing/agent";
import { createAgent } from "./pairing/agent";

declare const UNISSON_ORIGIN: string;

const showStatus = async () => {
  const pair = document.querySelector<HTMLButtonElement>("#pair");
  const unlink = document.querySelector<HTMLButtonElement>("#unlink");
  const unisson = document.querySelector("#unisson");
  const ytmd = document.querySelector("#ytmd");
  const message = document.querySelector("#status");
  if (!(pair && unlink && unisson && ytmd && message)) {
    throw new Error("Fenêtre de statut incomplète.");
  }
  pair.onclick = () => emitTo("main", PAIR_REQUESTED_EVENT);
  unlink.onclick = () => emitTo("main", UNLINK_EVENT);
  await listen<Status>(STATUS_EVENT, ({ payload }) => {
    unisson.textContent = payload.unisson;
    ytmd.textContent = payload.ytmd;
    message.textContent = payload.message;
    pair.disabled = payload.busy || payload.linked;
    unlink.disabled = payload.busy || payload.unisson !== "Appairé";
  });
  await emitTo("main", STATUS_REQUEST_EVENT);
};

const startAgent = async () => {
  const agent = createAgent({
    appVersion: await getVersion(),
    clock: {
      now: Date.now,
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
    deviceName: await invoke<string>("device_name"),
    open: openUrl,
    publish: (status) => emit(STATUS_EVENT, status),
    receive: (event) =>
      document.dispatchEvent(new CustomEvent("playback", { detail: event })),
    server: {
      origin: UNISSON_ORIGIN,
      send: (request, init) =>
        tauriFetch(request, { ...init, maxRedirections: 0 }),
    },
    store: await load("pairing.json", { autoSave: false }),
  });
  await listen(STATUS_REQUEST_EVENT, agent.publish);
  await listen(PAIR_REQUESTED_EVENT, () => agent.run("pair"));
  await listen(UNLINK_EVENT, () => agent.run("unlink"));
  await agent.run("restore");
};

if (getCurrentWindow().label === "status") {
  await showStatus();
} else {
  await startAgent();
}
