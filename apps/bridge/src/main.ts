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

await listen<number>(TICK_EVENT, (event) => {
  renderTick(event.payload);
});
