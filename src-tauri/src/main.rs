#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde_json::Value;
use std::{
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem},
    tray::TrayIconBuilder,
    webview::WebviewWindowBuilder,
    Manager, WebviewUrl, WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// `CREATE_NO_WINDOW`: keep the console-subsystem sidecar from opening a console window.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const SIDECAR_NAME: &str = "agent-toolbox-gateway";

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
    home_from(|key| std::env::var_os(key))
}

/// Resolve the user home the same way Node's `os.homedir()` does, so the
/// desktop shell and the gateway agree on `~/.agent-toolbox`.
fn home_from(var: impl Fn(&str) -> Option<OsString>) -> PathBuf {
    let non_empty = |key: &str| var(key).filter(|v| !v.is_empty());
    if cfg!(windows) {
        if let Some(profile) = non_empty("USERPROFILE") {
            return PathBuf::from(profile);
        }
        if let (Some(drive), Some(path)) = (non_empty("HOMEDRIVE"), non_empty("HOMEPATH")) {
            let mut joined = drive;
            joined.push(path);
            return PathBuf::from(joined);
        }
    }
    non_empty("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

/// Strip the Windows verbatim prefix (`\\?\C:\x` -> `C:\x`,
/// `\\?\UNC\srv\share` -> `\\srv\share`). Child processes and Node path
/// handling do not cope well with verbatim paths.
fn strip_verbatim(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path.to_path_buf()
    }
}

fn sidecar_file_name() -> String {
    format!("{SIDECAR_NAME}{}", std::env::consts::EXE_SUFFIX)
}

/// Tauri places `externalBin` sidecars beside the main executable (MSI/NSIS
/// install dir, `target/release`, AppImage `usr/bin`). Older layouts kept it in
/// the resource dir, so that stays as a fallback.
fn resolve_sidecar(exe_dir: Option<&Path>, resource_dir: Option<&Path>) -> Option<PathBuf> {
    let name = sidecar_file_name();
    let candidates: Vec<PathBuf> = [exe_dir, resource_dir]
        .into_iter()
        .flatten()
        .map(|dir| strip_verbatim(dir).join(&name))
        .collect();
    candidates
        .iter()
        .find(|p| p.is_file())
        .cloned()
        .or_else(|| candidates.into_iter().next())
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
    let resource = strip_verbatim(&app.path().resource_dir().map_err(|e| e.to_string())?);
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf));
    let executable = resolve_sidecar(exe_dir.as_deref(), Some(&resource))
        .ok_or("Cannot locate TS gateway sidecar")?;
    let toolbox_home = home();
    let data_file = data_file();
    let _ = fs::create_dir_all(&toolbox_home);
    if let Some(parent) = data_file.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let mut command = Command::new(&executable);
    command
        .current_dir(&resource)
        .env("NODE_ENV", "production")
        .env("TOOLBOX_DESKTOP", "1")
        .env("PORT", port.to_string())
        .env("TOOLBOX_HOME", &toolbox_home)
        .env("TOOLBOX_DATA_FILE", &data_file)
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        // Windows has no SIGTERM: the gateway shuts down when this pipe closes,
        // which also happens if the desktop shell dies.
        command
            .env("TOOLBOX_SHUTDOWN_ON_STDIN_EOF", "1")
            .stdin(Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    command.stdin(Stdio::null());
    let mut child = command
        .spawn()
        .map_err(|e| format!("Cannot start TS gateway sidecar {}: {e}", executable.display()))?;
    for _ in 0..300 {
        if let Some((pid, actual)) = read_lock() {
            if pid == child.id() && healthy(actual) {
                return Ok((format!("http://127.0.0.1:{actual}"), Some(child)));
            }
        }
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!("TS gateway sidecar exited early: {status}"));
        }
        thread::sleep(Duration::from_millis(100));
    }
    stop_sidecar(&mut child);
    Err("Timed out waiting for the local gateway".to_string())
}

fn wait_for_exit(child: &mut Child, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(_)) => return true,
            Ok(None) => thread::sleep(Duration::from_millis(50)),
            Err(_) => return false,
        }
    }
    false
}

/// Ask the gateway to shut down (it removes `daemon.lock` and stops downstream
/// MCP processes), then force the process tree down if it does not exit.
fn stop_sidecar(child: &mut Child) {
    #[cfg(unix)]
    unsafe {
        libc::kill(child.id() as i32, libc::SIGTERM);
    }
    #[cfg(windows)]
    drop(child.stdin.take());
    if wait_for_exit(child, Duration::from_secs(5)) {
        return;
    }
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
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
            let owned = child.is_some();
            app.manage(Sidecar {
                child: Mutex::new(child),
                owned,
            });
            let login = mint_login(&base).map_err(std::io::Error::other)?;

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
            let mut tray = TrayIconBuilder::new().tooltip("Agent-Toolbox").menu(&menu);
            if let Some(icon) = app.default_window_icon().cloned() {
                tray = tray.icon(icon);
            }
            tray.on_menu_event(move |app, event| match event.id().as_ref() {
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
                            if let Some(mut child) = child.take() {
                                stop_sidecar(&mut child);
                            }
                        }
                    }
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<OsString> {
        let map: HashMap<String, OsString> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), OsString::from(v)))
            .collect();
        move |key| map.get(key).cloned()
    }

    #[test]
    fn home_falls_back_to_dot() {
        assert_eq!(home_from(env(&[])), PathBuf::from("."));
        assert_eq!(home_from(env(&[("HOME", "")])), PathBuf::from("."));
    }

    #[test]
    fn home_uses_home_when_set() {
        assert_eq!(home_from(env(&[("HOME", "/home/a")])), PathBuf::from("/home/a"));
    }

    #[cfg(windows)]
    #[test]
    fn home_prefers_userprofile_on_windows() {
        let all = env(&[
            ("USERPROFILE", r"C:\Users\a"),
            ("HOMEDRIVE", "D:"),
            ("HOMEPATH", r"\Users\b"),
            ("HOME", r"E:\c"),
        ]);
        assert_eq!(home_from(all), PathBuf::from(r"C:\Users\a"));
        let drive = env(&[("HOMEDRIVE", "D:"), ("HOMEPATH", r"\Users\b"), ("HOME", r"E:\c")]);
        assert_eq!(home_from(drive), PathBuf::from(r"D:\Users\b"));
        let partial = env(&[("HOMEDRIVE", "D:"), ("HOME", r"E:\c")]);
        assert_eq!(home_from(partial), PathBuf::from(r"E:\c"));
    }

    #[cfg(not(windows))]
    #[test]
    fn home_ignores_userprofile_off_windows() {
        let vars = env(&[("USERPROFILE", r"C:\Users\a"), ("HOME", "/home/a")]);
        assert_eq!(home_from(vars), PathBuf::from("/home/a"));
    }

    #[test]
    fn strips_verbatim_prefixes() {
        assert_eq!(
            strip_verbatim(Path::new(r"\\?\C:\Program Files\Agent-Toolbox")),
            PathBuf::from(r"C:\Program Files\Agent-Toolbox")
        );
        assert_eq!(
            strip_verbatim(Path::new(r"\\?\UNC\server\share\app")),
            PathBuf::from(r"\\server\share\app")
        );
        assert_eq!(strip_verbatim(Path::new("/usr/lib/app")), PathBuf::from("/usr/lib/app"));
        assert_eq!(strip_verbatim(Path::new(r"C:\app")), PathBuf::from(r"C:\app"));
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "agent-toolbox-desktop-test-{tag}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sidecar_name_has_platform_suffix() {
        let name = sidecar_file_name();
        if cfg!(windows) {
            assert_eq!(name, "agent-toolbox-gateway.exe");
        } else {
            assert_eq!(name, "agent-toolbox-gateway");
        }
    }

    #[test]
    fn sidecar_prefers_exe_dir() {
        let exe_dir = temp_dir("exe");
        let res_dir = temp_dir("res");
        fs::write(exe_dir.join(sidecar_file_name()), b"").unwrap();
        fs::write(res_dir.join(sidecar_file_name()), b"").unwrap();
        assert_eq!(
            resolve_sidecar(Some(&exe_dir), Some(&res_dir)),
            Some(exe_dir.join(sidecar_file_name()))
        );
        let _ = fs::remove_dir_all(&exe_dir);
        let _ = fs::remove_dir_all(&res_dir);
    }

    #[test]
    fn sidecar_falls_back_to_resource_dir() {
        let exe_dir = temp_dir("exe-empty");
        let res_dir = temp_dir("res-only");
        fs::write(res_dir.join(sidecar_file_name()), b"").unwrap();
        assert_eq!(
            resolve_sidecar(Some(&exe_dir), Some(&res_dir)),
            Some(res_dir.join(sidecar_file_name()))
        );
        let _ = fs::remove_dir_all(&exe_dir);
        let _ = fs::remove_dir_all(&res_dir);
    }

    #[test]
    fn sidecar_defaults_to_first_candidate_and_strips_verbatim() {
        assert_eq!(
            resolve_sidecar(Some(Path::new(r"\\?\C:\missing\app")), None),
            Some(PathBuf::from(r"C:\missing\app").join(sidecar_file_name()))
        );
        assert_eq!(resolve_sidecar(None, None), None);
    }
}
