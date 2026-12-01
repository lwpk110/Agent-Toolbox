#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde_json::Value;
use std::{
    fs,
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::Mutex,
    thread,
    time::Duration,
};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem},
    tray::TrayIconBuilder,
    webview::WebviewWindowBuilder,
    Manager, WebviewUrl, WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};

struct Sidecar {
    child: Mutex<Option<Child>>,
    owned: bool,
}

fn home() -> PathBuf {
    std::env::var_os("TOOLBOX_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| dirs_home().join(".agent-toolbox"))
}

fn dirs_home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn read_lock() -> Option<(u32, u16)> {
    let lock_path = home().join("daemon.lock");
    let lock: Value = serde_json::from_slice(&fs::read(lock_path).ok()?).ok()?;
    Some((lock.get("pid")?.as_u64()? as u32, lock.get("port")?.as_u64()? as u16))
}

fn healthy(port: u16) -> bool {
    ureq::get(&format!("http://127.0.0.1:{port}/health"))
        .timeout(Duration::from_millis(500))
        .call()
        .ok()
        .and_then(|r| r.into_json::<Value>().ok())
        .map(|v| v["status"] == "ok" && v["mode"] == "agent-toolbox-gateway")
        .unwrap_or(false)
}

fn data_file() -> PathBuf {
    std::env::var_os("TOOLBOX_DATA_FILE")
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join("data/gateway-state.json"))
}

fn token_path() -> PathBuf {
    data_file()
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(home)
        .join("mcp-token")
}

fn mcp_token() -> Result<String, String> {
    if let Ok(supplied) = std::env::var("TOOLBOX_MCP_TOKEN") {
        let trimmed = supplied.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_string());
        }
    }
    fs::read_to_string(token_path()).map(|s| s.trim().to_string()).map_err(|_| "Cannot read local MCP token".to_string())
}

fn mint_login(base: &str) -> Result<String, String> {
    let token = mcp_token()?;
    let response: Value = ureq::post(&format!("{base}/api/v1/console/session"))
        .set("Authorization", &format!("Bearer {}", token.trim()))
        .set("Content-Type", "application/json")
        .send_string("{}")
        .map_err(|_| "Cannot create desktop console session".to_string())?
        .into_json()
        .map_err(|_| "Invalid desktop session response".to_string())?;
    let path = response["data"]["loginPath"]
        .as_str()
        .ok_or("Missing desktop login path")?;
    Ok(format!("{base}{path}"))
}

fn launch(app: &tauri::AppHandle) -> Result<(String, Option<Child>), String> {
    if let Some((_, port)) = read_lock() {
        if healthy(port) {
            return Ok((format!("http://127.0.0.1:{port}"), None));
        }
    }
    let port = std::env::var("PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or(3000);
    let resource = app.path().resource_dir().map_err(|e| e.to_string())?;
    let executable = resource.join("agent-toolbox-gateway");
    let toolbox_home = home();
    let data_file = data_file();
    if let Some(parent) = data_file.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let child = Command::new(&executable)
        .current_dir(&resource)
        .env("NODE_ENV", "production")
        .env("TOOLBOX_DESKTOP", "1")
        .env("PORT", port.to_string())
        .env("TOOLBOX_HOME", &toolbox_home)
        .env("TOOLBOX_DATA_FILE", &data_file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Cannot start TS gateway sidecar: {e}"))?;
    for _ in 0..300 {
        if let Some((pid, actual)) = read_lock() {
            if pid == child.id() && healthy(actual) {
                return Ok((format!("http://127.0.0.1:{actual}"), Some(child)));
            }
        }
        thread::sleep(Duration::from_millis(100));
    }
    Err("Timed out waiting for the local gateway".to_string())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            None,
        ))
        .setup(|app| {
            let (base, child) = launch(app.handle()).map_err(std::io::Error::other)?;
            let login = mint_login(&base).map_err(std::io::Error::other)?;
            let owned = child.is_some();
            app.manage(Sidecar {
                child: Mutex::new(child),
                owned,
            });

            // Autostart is toggleable and stays off unless the user enables it.
            // Do not enable it on first launch.
            let autostart_on = app.autolaunch().is_enabled().unwrap_or(false);
            let show = MenuItem::with_id(app, "show", "显示窗口", true, None::<&str>)?;
            let autostart = CheckMenuItem::with_id(
                app,
                "autostart",
                "开机自启",
                true,
                autostart_on,
                None::<&str>,
            )?;
            let quit_label = if owned {
                "退出并停止网关"
            } else {
                "退出"
            };
            let quit = MenuItem::with_id(app, "quit", quit_label, true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &autostart, &quit])?;
            let autostart_item = autostart.clone();
            TrayIconBuilder::new()
                .menu(&menu)
                .on_menu_event(move |app, event| match event.id().as_ref() {
                    "show" => {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                    "autostart" => {
                        let launcher = app.autolaunch();
                        let enabled = launcher.is_enabled().unwrap_or(false);
                        let _ = if enabled {
                            launcher.disable()
                        } else {
                            launcher.enable()
                        };
                        let _ = autostart_item.set_checked(launcher.is_enabled().unwrap_or(!enabled));
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;
            let url = WebviewUrl::External(login.parse().map_err(std::io::Error::other)?);
            let window = WebviewWindowBuilder::new(app, "main", url)
                .title("Agent-Toolbox")
                .inner_size(1280.0, 820.0)
                .build()?;
            let window_handle = window.clone();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window_handle.hide();
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while running Agent-Toolbox desktop")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(sidecar) = app.try_state::<Sidecar>() {
                    if sidecar.owned {
                        if let Ok(mut child) = sidecar.child.lock() {
                            if let Some(child) = child.as_mut() {
                                #[cfg(unix)]
                                unsafe {
                                    libc::kill(child.id() as i32, libc::SIGTERM);
                                }
                                #[cfg(windows)]
                                let _ = child.kill();
                                let _ = child.wait();
                            }
                        }
                    }
                }
            }
        });
}
