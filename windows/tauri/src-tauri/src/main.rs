#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

const CHAT: &str = "http://127.0.0.1:7317/";
#[derive(Default, Deserialize, Serialize)]
struct Settings {
    root: Option<PathBuf>,
    node: Option<PathBuf>,
}
struct Controller {
    child: Child,
    input: Option<ChildStdin>,
}
#[derive(Default)]
struct Host {
    controller: Mutex<Option<Controller>>,
    exiting: AtomicBool,
}
fn settings_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())?
        .join("settings.json"))
}
fn settings(app: &tauri::AppHandle) -> Settings {
    let mut s: Settings = settings_file(app)
        .ok()
        .and_then(|p| fs::read(p).ok())
        .and_then(|v| serde_json::from_slice(&v).ok())
        .unwrap_or_default();
    if let Some(p) = std::env::var_os("CLAWCHAT_TAURI_ROOT") {
        s.root = Some(p.into());
    }
    if let Some(p) = std::env::var_os("CLAWCHAT_TAURI_NODE") {
        s.node = Some(p.into());
    }
    s
}
fn save_settings(app: &tauri::AppHandle, s: &Settings) -> Result<(), String> {
    let file = settings_file(app)?;
    fs::create_dir_all(file.parent().unwrap()).map_err(|e| e.to_string())?;
    fs::write(file, serde_json::to_vec(s).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}
fn local_page(window: &WebviewWindow) -> Result<(), String> {
    let u = window.url().map_err(|e| e.to_string())?;
    if window.label() == "main"
        && ((u.scheme() == "tauri" && u.host_str() == Some("localhost"))
            || u.as_str().starts_with("http://tauri.localhost/"))
    {
        Ok(())
    } else {
        Err("只有启动页能更改后台程序 / Only the launcher can configure the backend".into())
    }
}
fn chat_url(u: &tauri::Url) -> bool {
    u.scheme() == "http"
        && u.host_str() == Some("127.0.0.1")
        && u.port() == Some(7317)
        && u.path() == "/"
        && u.username().is_empty()
        && u.password().is_none()
}
fn exit_error(app: &tauri::AppHandle, message: &str) {
    status(app, json!({"type":"error","message":message}));
    show(app);
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.eval(format!(
            "window.alert({})",
            serde_json::to_string(message).unwrap()
        ));
    }
}
fn status(app: &tauri::AppHandle, value: Value) {
    let _ = app.emit("backend-status", value);
}
fn show(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

#[tauri::command]
async fn choose_root(
    app: tauri::AppHandle,
    window: WebviewWindow,
) -> Result<Option<String>, String> {
    local_page(&window)?;
    let picker = app.clone();
    let chosen = tauri::async_runtime::spawn_blocking(move || {
        picker
            .dialog()
            .file()
            .set_title("选择已安装的 ClawChat 文件夹 / Select ClawChat folder")
            .blocking_pick_folder()
    })
    .await
    .map_err(|e| e.to_string())?;
    let Some(p) = chosen else { return Ok(None) };
    let p = p.into_path().map_err(|e| e.to_string())?;
    let pkg: Value = serde_json::from_slice(
        &fs::read(p.join("package.json"))
            .map_err(|_| "请选择包含 server.js 和 package.json 的主程序目录 / Select a folder containing server.js and package.json")?,
    )
    .map_err(|e| e.to_string())?;
    if pkg["name"] != "clawchat"
        || !p.join("server.js").is_file()
        || !p.join("windows/restart.js").is_file()
        || !p.join("lib/processes.js").is_file()
    {
        return Err(
            "请选择安装好的 ClawChat 程序文件夹 / Select an installed ClawChat folder".into(),
        );
    }
    let mut s = settings(&app);
    s.root = Some(p.clone());
    save_settings(&app, &s)?;
    Ok(Some(p.to_string_lossy().into_owned()))
}
#[tauri::command]
async fn choose_node(
    app: tauri::AppHandle,
    window: WebviewWindow,
) -> Result<Option<String>, String> {
    local_page(&window)?;
    let picker = app.clone();
    let chosen = tauri::async_runtime::spawn_blocking(move || {
        picker
            .dialog()
            .file()
            .set_title("选择 node.exe / Select node.exe")
            .add_filter("Node.js", &["exe"])
            .blocking_pick_file()
    })
    .await
    .map_err(|e| e.to_string())?;
    let Some(p) = chosen else { return Ok(None) };
    let p = p.into_path().map_err(|e| e.to_string())?;
    if p.file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.eq_ignore_ascii_case("node.exe"))
        != Some(true)
    {
        return Err("请选择 node.exe / Select node.exe".into());
    }
    let mut s = settings(&app);
    s.node = Some(p.clone());
    save_settings(&app, &s)?;
    Ok(Some(p.to_string_lossy().into_owned()))
}
fn node_path(root: &std::path::Path, configured: Option<PathBuf>) -> PathBuf {
    if let Some(p) = configured {
        return p;
    }
    if let Ok(b) = fs::read(root.join("windows/node-path.txt")) {
        let text = if b.starts_with(&[0xff, 0xfe]) {
            String::from_utf16_lossy(
                &b[2..]
                    .chunks_exact(2)
                    .map(|p| u16::from_le_bytes([p[0], p[1]]))
                    .collect::<Vec<_>>(),
            )
        } else {
            String::from_utf8_lossy(&b)
                .trim_start_matches('\u{feff}')
                .to_string()
        };
        let p = PathBuf::from(text.trim());
        if p.is_file() {
            return p;
        }
    }
    if let Some(base) = std::env::var_os("ProgramFiles") {
        let p = PathBuf::from(base).join("nodejs/node.exe");
        if p.is_file() {
            return p;
        }
    }
    PathBuf::from(if cfg!(windows) { "node.exe" } else { "node" })
}
#[tauri::command]
fn connect_backend(app: tauri::AppHandle, window: WebviewWindow) -> Result<(), String> {
    local_page(&window)?;
    let s = settings(&app);
    // 旧版手动选过的程序继续使用。没有选择或原目录已移走时，自动准备独立副本。
    let previous = s.root.filter(|p| p.join("server.js").is_file()
        && p.join("package.json").is_file()
        && p.join("windows/restart.js").is_file()
        && p.join("lib/processes.js").is_file());
    let managed = previous.is_none();
    let root = match previous {
        Some(p) => p,
        None => app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("program"),
    };
    let host = app.state::<Host>();
    let mut slot = host.controller.lock().map_err(|e| e.to_string())?;
    if let Some(c) = slot.as_mut() {
        if c.child.try_wait().map_err(|e| e.to_string())?.is_none() {
            return Err("后台正在连接 / Backend is already connecting".into());
        }
    }
    let runtime = app
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("runtime/backend.mjs");
    let data = std::env::var_os("CLAWCHAT_HOME")
        .map(PathBuf::from)
        .unwrap_or(
            app.path()
                .home_dir()
                .map_err(|e| e.to_string())?
                .join(".clawchat"),
        );
    fs::create_dir_all(&data).map_err(|e| e.to_string())?;
    let mut log = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(data.join("tauri-shell.log"))
        .map_err(|e| e.to_string())?;
    // Tauri 的 Windows 资源路径可能带 \\?\ 前缀；Node 22 的入口解析会在盘符处报 EISDIR。
    // 只简化可安全转换的普通路径，保留长路径、设备路径和网络共享的原有语义。
    let runtime = dunce::simplified(&runtime);
    let root_arg = dunce::simplified(&root);
    let bundled_node = runtime.with_file_name("node.exe");
    let node = match s.node.filter(|p| p.is_file()) {
        Some(p) => p,
        None if bundled_node.is_file() => bundled_node,
        None => node_path(&root, None),
    };
    let node_arg = dunce::simplified(&node);
    let _ = writeln!(
        log,
        "启动后台：node={:?} runtime={:?} root={:?}",
        node_arg, runtime, root_arg
    );
    let mut command = Command::new(node_arg);
    command.arg(runtime).arg(root_arg);
    if managed {
        command.arg("--bundled");
    }
    command
        .env("CLAWCHAT_PORT", "7317")
        .env_remove("CLAWCHAT_APP")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::from(log));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command.spawn().map_err(|e| {
        format!("无法启动 Node.js 22+，请检查安装或选择 node.exe / Cannot start Node.js 22+: {e}")
    })?;
    let output = child
        .stdout
        .take()
        .ok_or("没有后台输出 / Missing backend output")?;
    let input = child.stdin.take();
    *slot = Some(Controller { child, input });
    drop(slot);
    std::thread::spawn(move || {
        let mut reported = false;
        for line in BufReader::new(output).lines() {
            let Ok(line) = line else { break };
            let Ok(event) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if matches!(event["type"].as_str(), Some("ready" | "error" | "quitting")) {
                reported = true;
            }
            match event["type"].as_str() {
                Some("ready") => {
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.navigate(CHAT.parse().unwrap());
                    }
                }
                Some("quitting") => begin_exit(app.clone()),
                _ => status(&app, event),
            }
        }
        // 例如旧版指定的 Node 无法加载入口脚本时，仍要允许用户重试或更换程序。
        if !reported && !app.state::<Host>().exiting.load(Ordering::SeqCst) {
            status(&app, json!({"type":"error","message":"启动中断，请重试或查看 tauri-shell.log / Startup interrupted. Retry or check tauri-shell.log"}));
        }
    });
    Ok(())
}
#[tauri::command]
fn native_message(window: WebviewWindow, message: Value) -> Result<(), String> {
    if window.label() != "main" || !chat_url(&window.url().map_err(|e| e.to_string())?) {
        return Err("不允许这个页面调用原生能力 / Native access denied".into());
    }
    match message["type"].as_str() {
        Some("notify") => {
            let title = message["title"]
                .as_str()
                .unwrap_or("ClawChat")
                .chars()
                .take(120)
                .collect::<String>();
            let body = message["body"]
                .as_str()
                .unwrap_or("")
                .chars()
                .take(500)
                .collect::<String>();
            window
                .app_handle()
                .notification()
                .builder()
                .title(title)
                .body(body)
                .show()
                .map_err(|e| e.to_string())?;
        }
        Some("attention") => {
            let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
        }
        _ => return Err("不支持的原生操作 / Unsupported native action".into()),
    };
    Ok(())
}
fn begin_exit(app: tauri::AppHandle) {
    if app.state::<Host>().exiting.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(move || {
        let controller = app
            .state::<Host>()
            .controller
            .lock()
            .ok()
            .and_then(|mut s| s.take());
        if let Some(mut c) = controller {
            if let Some(input) = c.input.as_mut() {
                let _ = input.write_all(b"quit\n");
            } // 关闭管道：外壳崩溃时也能让后台保存记忆再退出。
            let end = Instant::now() + Duration::from_secs(30);
            loop {
                match c.child.try_wait() {
                    Ok(Some(code)) if code.success() => break,
                    Ok(Some(_)) => {
                        *app.state::<Host>().controller.lock().unwrap() = Some(c);
                        app.state::<Host>().exiting.store(false, Ordering::SeqCst);
                        exit_error(&app,"后台未能确认安全退出，请保留日志 / Backend cleanup failed; keep the logs");
                        return;
                    }
                    _ if Instant::now() < end => std::thread::sleep(Duration::from_millis(100)),
                    _ => {
                        // 不按端口或进程名乱杀。无法确认退出时保留窗口，并让用户查看日志。
                        *app.state::<Host>().controller.lock().unwrap() = Some(c);
                        app.state::<Host>().exiting.store(false, Ordering::SeqCst);
                        exit_error(&app,"后台还没安全退出，请查看 server.log / Backend has not stopped safely; check server.log");
                        return;
                    }
                }
            }
        }
        app.exit(0);
    });
}
fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .manage(Host::default())
        .invoke_handler(tauri::generate_handler![
            choose_root,
            choose_node,
            connect_backend,
            native_message
        ])
        .setup(|app| {
            let open = MenuItem::with_id(app, "open", "打开 ClawChat / Open", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出 / Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &quit])?;
            TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("ClawChat")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, e| match e.id.as_ref() {
                    "open" => show(app),
                    "quit" => begin_exit(app.clone()),
                    _ => {}
                })
                .on_tray_icon_event(|tray, e| {
                    if matches!(
                        e,
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        }
                    ) {
                        show(tray.app_handle())
                    }
                })
                .build(app)?;
            let handle = app.handle().clone();
            let links = handle.clone();
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("ClawChat")
                .inner_size(1180.0, 780.0)
                .min_inner_size(760.0, 520.0)
                .disable_drag_drop_handler()
                .enable_clipboard_access()
                .initialization_script(
                    include_str!("../../ui/bridge.js")
                        .replace("__GPT_AVATAR_BASE64__", env!("CLAWCHAT_GPT_AVATAR")),
                )
                .on_new_window(move |url, _features| {
                    if ["https", "http", "mailto"].contains(&url.scheme()) {
                        let _ = links.opener().open_url(url.as_str(), None::<&str>);
                    }
                    tauri::webview::NewWindowResponse::Deny
                })
                .on_navigation(move |url| {
                    if chat_url(url)
                        || (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
                        || url.as_str().starts_with("http://tauri.localhost/")
                    {
                        return true;
                    }
                    if ["https", "http", "mailto"].contains(&url.scheme()) {
                        let _ = handle.opener().open_url(url.as_str(), None::<&str>);
                    }
                    false
                })
                .build()?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("ClawChat 无法启动");
    app.run(|app, event| {
        if let tauri::RunEvent::ExitRequested { api, .. } = event {
            if !app.state::<Host>().exiting.load(Ordering::SeqCst) {
                api.prevent_exit();
                begin_exit(app.clone());
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    #[test]
    fn node_entry_uses_normal_windows_drive_path() {
        use std::path::Path;
        let raw = Path::new(r"\\?\D:\中文 目录\runtime\backend.mjs");
        assert_eq!(
            dunce::simplified(raw),
            Path::new(r"D:\中文 目录\runtime\backend.mjs")
        );
    }
    #[test]
    fn only_chat_home_has_native_access() {
        assert!(chat_url(&"http://127.0.0.1:7317/#g%3A123".parse().unwrap()));
        for url in [
            "http://localhost:7317/",
            "http://127.0.0.1:7318/",
            "http://127.0.0.1:7317/site/test/",
            "https://example.com/",
        ] {
            assert!(!chat_url(&url.parse().unwrap()));
        }
    }
    #[test]
    fn installer_utf16_node_path_keeps_spaces_and_chinese() {
        let id = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("clawchat-rust-{id}"));
        fs::create_dir_all(root.join("windows")).unwrap();
        let exe = root.join("中文 Node 目录").join("node.exe");
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        fs::write(&exe, b"").unwrap();
        let text = format!("{}\r\n", exe.display());
        let mut bytes = vec![0xff, 0xfe];
        for unit in text.encode_utf16() {
            bytes.extend(unit.to_le_bytes());
        }
        fs::write(root.join("windows/node-path.txt"), bytes).unwrap();
        assert_eq!(node_path(&root, None), exe);
        fs::remove_dir_all(root).unwrap();
    }
}
