use std::{thread, time::Duration};

use tauri::{
  AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder,
  menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
  tray::TrayIconBuilder,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};

const MAIN_WINDOW: &str = "main";
const STATUS_WINDOW: &str = "status";
const TICK_EVENT: &str = "bridge://tick";
const PAIR_REQUESTED_EVENT: &str = "bridge://pair-requested";
const TICK_INTERVAL: Duration = Duration::from_secs(1);

#[tauri::command]
fn device_name() -> String {
  std::env::var("COMPUTERNAME")
    .or_else(|_| std::env::var("HOSTNAME"))
    .unwrap_or_else(|_| "Mon PC".to_owned())
}

fn show_status_window(app: &AppHandle) -> tauri::Result<()> {
  if let Some(window) = app.get_webview_window(STATUS_WINDOW) {
    window.show()?;
    window.unminimize()?;
    return window.set_focus();
  }
  WebviewWindowBuilder::new(app, STATUS_WINDOW, WebviewUrl::default())
    .title("Unisson Bridge - Statut")
    .inner_size(360.0, 480.0)
    .resizable(false)
    .build()?;
  Ok(())
}

fn autostart_enabled(app: &AppHandle) -> bool {
  match app.autolaunch().is_enabled() {
    Ok(enabled) => enabled,
    Err(error) => {
      log::error!("autostart state unavailable: {error}");
      false
    }
  }
}

fn toggle_autostart(app: &AppHandle, item: &CheckMenuItem<tauri::Wry>) {
  let manager = app.autolaunch();
  let result = if autostart_enabled(app) {
    manager.disable()
  } else {
    manager.enable()
  };
  if let Err(error) = result {
    log::error!("autostart toggle failed: {error}");
  }
  if let Err(error) = item.set_checked(autostart_enabled(app)) {
    log::error!("autostart menu refresh failed: {error}");
  }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
  let status = MenuItem::with_id(app, "status", "Statut", true, None::<&str>)?;
  let pair = MenuItem::with_id(app, "pair", "Appairer…", true, None::<&str>)?;
  let autostart = CheckMenuItem::with_id(
    app,
    "autostart",
    "Démarrer avec Windows",
    true,
    autostart_enabled(app),
    None::<&str>,
  )?;
  let separator = PredefinedMenuItem::separator(app)?;
  let quit = MenuItem::with_id(app, "quit", "Quitter", true, None::<&str>)?;
  let menu = Menu::with_items(app, &[&status, &pair, &autostart, &separator, &quit])?;

  let mut tray = TrayIconBuilder::with_id("bridge")
    .tooltip("Unisson Bridge")
    .menu(&menu)
    .show_menu_on_left_click(true)
    .on_menu_event(move |app, event| match event.id().as_ref() {
      "status" => {
        if let Err(error) = show_status_window(app) {
          log::error!("status window failed: {error}");
        }
      }
      "pair" => {
        if let Err(error) = show_status_window(app) {
          log::error!("status window failed: {error}");
          return;
        }
        if let Err(error) = app.emit_to(MAIN_WINDOW, PAIR_REQUESTED_EVENT, ()) {
          log::error!("pairing request emit failed: {error}");
        }
      }
      "autostart" => toggle_autostart(app, &autostart),
      "quit" => app.exit(0),
      _ => {}
    });
  if let Some(icon) = app.default_window_icon() {
    tray = tray.icon(icon.clone());
  }
  tray.build(app)?;
  log::info!("tray ready");
  Ok(())
}

// Keeps the hidden webview awake: timers of invisible webviews get throttled,
// a Rust-driven event is not.
fn start_tick(app: AppHandle) {
  thread::spawn(move || {
    let mut sequence: u64 = 0;
    loop {
      thread::sleep(TICK_INTERVAL);
      sequence += 1;
      if let Err(error) = app.emit_to(MAIN_WINDOW, TICK_EVENT, sequence) {
        log::warn!("tick emit failed: {error}");
      }
    }
  });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    // Must stay the first plugin: a second instance exits before anything else starts.
    .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
      log::info!("second instance blocked");
      if let Err(error) = show_status_window(app) {
        log::error!("status window failed: {error}");
      }
    }))
    .plugin(
      tauri_plugin_log::Builder::new()
        .level(log::LevelFilter::Info)
        .build(),
    )
    .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, None))
    .plugin(tauri_plugin_store::Builder::new().build())
    .plugin(tauri_plugin_http::init())
    .plugin(tauri_plugin_opener::init())
    .invoke_handler(tauri::generate_handler![device_name])
    .setup(|app| {
      build_tray(app.handle())?;
      start_tick(app.handle().clone());
      Ok(())
    })
    .run(tauri::generate_context!())
    .expect("error while running Unisson Bridge");
}
