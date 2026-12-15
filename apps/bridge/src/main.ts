import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { TICK_EVENT } from "./events";

const statusElement = document.querySelector<HTMLElement>("#status");

const renderTick = (sequence: number): void => {
  if (!statusElement) {
    return;
  }
  const windowLabel = getCurrentWindow().label;
  statusElement.textContent = `Bridge actif (${windowLabel}) - tick #${sequence}`;
};

// The Rust side emits a tick every second so the hidden webview keeps running
// even when the OS throttles timers of invisible windows.
await listen<number>(TICK_EVENT, (event) => {
  renderTick(event.payload);
});
