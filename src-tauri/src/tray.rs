use tauri::{
    image::Image,
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager,
};

// Draw a monochrome retina template so macOS can tint the menu bar planet.
fn planet() -> Image<'static> {
    let mut bytes = vec![];
    for y in 0..36 {
        for x in 0..36 {
            let mut covered = 0;
            for j in 0..4 {
                for i in 0..4 {
                    let dx = x as f64 - 18. + (i as f64 + 0.5) * 0.25;
                    let dy = y as f64 - 18. + (j as f64 + 0.5) * 0.25;
                    let u = dx * 0.866 - dy * 0.5;
                    let v = dy * 0.866 + dx * 0.5;
                    let radius = dx * dx + dy * dy;
                    let ring = (u / 18.8).powi(2) + (v / 5.7).powi(2) <= 1.0
                        && (u / 15.7).powi(2) + (v / 3.0).powi(2) >= 1.0;
                    let gap = v > 0.
                        && ((u / 20.0).powi(2) + (v / 8.2).powi(2) <= 1.0)
                        && ((u / 13.3).powi(2) + (v / 1.1).powi(2) >= 1.0);
                    if (radius < 148. && !gap) || ring {
                        covered += 1
                    }
                }
            }
            bytes.extend_from_slice(&[0, 0, 0, (covered * 255 / 16) as u8])
        }
    }
    Image::new_owned(bytes, 36, 36)
}
struct Labels {
    open: MenuItem<tauri::Wry>,
    quit: MenuItem<tauri::Wry>,
}

#[tauri::command]
pub fn tray_language(app: AppHandle, language: String) -> Result<(), String> {
    let labels = app.state::<Labels>();
    let (open, quit) = if language == "zh-CN" {
        ("打开 Terra", "退出 Terra")
    } else {
        ("Open Terra", "Quit Terra")
    };
    labels.open.set_text(open).map_err(|e| e.to_string())?;
    labels.quit.set_text(quit).map_err(|e| e.to_string())
}

pub fn setup(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "terra.show", "打开 Terra", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "terra.quit", "退出 Terra", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    app.manage(Labels { open, quit });
    TrayIconBuilder::with_id("terra.tray")
        .menu(&menu)
        .icon_templated(planet())
        .tooltip("Terra")
        .show_menu_on_left_click(true)
        .show_menu_on_right_click(true)
        .on_menu_event(|app, event| menu_action(app, event.id().as_ref()))
        .build(app)?;
    Ok(())
}
pub fn menu_action(app: &AppHandle, action: &str) {
    match action {
        "terra.show" => show_main(app),
        "terra.quit" => app.exit(0),
        _ => {}
    }
}
pub fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        let _ = window.emit("terra", serde_json::json!({"kind":"changed"}));
    }
}
