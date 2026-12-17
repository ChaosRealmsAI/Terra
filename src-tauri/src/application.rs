use crate::tray;
use serde_json::Value;
use tauri::{Emitter, Manager, RunEvent, State, WindowEvent};
use terra::{Launch, Service};

#[path = "relay_profile.rs"]
mod relay_profile;
use relay_profile::RelayProfile;

#[tauri::command]
async fn dispatch(service: State<'_, Service>, action: Value) -> Result<Value, String> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || service.call(action))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn choose_folder(start: String, language: Option<String>) -> Option<String> {
    let title = if language.as_deref() == Some("zh-CN") {
        "选择工作目录"
    } else {
        "Choose working directory"
    };
    let mut dialog = rfd::AsyncFileDialog::new().set_title(title);
    if std::path::Path::new(&start).is_dir() {
        dialog = dialog.set_directory(start)
    }
    dialog
        .pick_folder()
        .await
        .map(|f| f.path().to_string_lossy().to_string())
}

#[tauri::command]
async fn open_link(address: String) -> Result<(), String> {
    let url = tauri::Url::parse(&address).map_err(|e| e.to_string())?;
    if !matches!(url.scheme(), "https" | "http") || url.host_str().is_none() {
        return Err("只允许打开网页地址".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let status = std::process::Command::new("/usr/bin/open")
            .arg(url.as_str())
            .status()
            .map_err(|e| e.to_string())?;
        if status.success() {
            Ok(())
        } else {
            Err("无法打开链接".into())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

pub fn build(test_root: Option<std::path::PathBuf>) -> tauri::App {
    let app = tauri::Builder::default()
        .setup(move |app| {
            let base = test_root.unwrap_or(app.path().app_data_dir()?);
            app.manage(RelayProfile::load(&base));
            let launches = terra::AI_SOURCES
                .into_iter()
                .map(|s| (s.to_string(), Launch::desktop(s)))
                .collect();
            let handle = app.handle().clone();
            let service = Service::open(base, launches, move |event| {
                let _ = handle.emit("terra", event);
            })
            .map_err(std::io::Error::other)?;
            app.manage(service);
            tray::setup(app.handle())?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            dispatch,
            tray::tray_language,
            choose_folder,
            open_link,
            relay_profile::relay_profile,
            relay_profile::relay_proof,
            relay_profile::relay_pairing
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                    // The desktop may stay alive in the menu bar for days.
                    let _ = window.emit("terra", serde_json::json!({"kind":"window-hidden"}));
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("无法启动 Terra");
    app
}
pub fn run(app: tauri::App) {
    app.run(|handle, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => tray::show_main(handle),
        RunEvent::Exit => handle.state::<Service>().close(),
        _ => {}
    });
}
