#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::OpenOptions;
use std::io::Write;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

fn log_startup(data_dir: Option<&Path>, message: &str) {
    if cfg!(debug_assertions) {
        eprintln!("[dapunterlee] {message}");
        return;
    }
    if let Some(dir) = data_dir {
        let _ = std::fs::create_dir_all(dir);
        if let Ok(mut file) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("desktop.log"))
        {
            let _ = writeln!(file, "[{}] {message}", chrono_stamp());
        }
    }
}

fn chrono_stamp() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("unix:{now}")
}

fn find_node_binary(root: &Path) -> String {
    if let Ok(custom) = std::env::var("FX_NODE_BINARY") {
        if !custom.trim().is_empty() {
            return custom;
        }
    }
    let bundled = root.join("runtime").join("node.exe");
    if bundled.is_file() {
        return bundled.to_string_lossy().into_owned();
    }
    #[cfg(windows)]
    {
        let candidates = [
            std::env::var("ProgramFiles")
                .map(|p| PathBuf::from(p).join("nodejs").join("node.exe"))
                .ok(),
            std::env::var("ProgramFiles(x86)")
                .map(|p| PathBuf::from(p).join("nodejs").join("node.exe"))
                .ok(),
            std::env::var("LOCALAPPDATA")
                .map(|p| PathBuf::from(p).join("Programs").join("nodejs").join("node.exe"))
                .ok(),
        ];
        for candidate in candidates.into_iter().flatten() {
            if candidate.is_file() {
                return candidate.to_string_lossy().into_owned();
            }
        }
    }
    "node".to_string()
}

struct ServerProcess(Mutex<Option<Child>>);

fn server_ready(port: u16) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    TcpStream::connect_timeout(&addr, Duration::from_millis(400)).is_ok()
}

fn wait_for_server(port: u16, timeout: Duration) -> bool {
    let start = Instant::now();
    while start.elapsed() < timeout {
        if server_ready(port) {
            return true;
        }
        thread::sleep(Duration::from_millis(200));
    }
    false
}

fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path
    }
}

fn resolve_app_root(app: &tauri::AppHandle) -> Option<PathBuf> {
    if cfg!(debug_assertions) {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        return manifest_dir.parent().map(|dir| dir.to_path_buf());
    }
    app.path()
        .resource_dir()
        .ok()
        .map(|dir| strip_verbatim_prefix(dir.join("app")))
}

fn spawn_node_server(app: &tauri::AppHandle, port: u16) -> Option<Child> {
    let data_dir = if cfg!(debug_assertions) {
        None
    } else {
        let dir = app.path().app_data_dir().ok().map(strip_verbatim_prefix);
        if let Some(dir) = &dir {
            let _ = std::fs::create_dir_all(dir);
        }
        dir
    };

    let root = resolve_app_root(app).unwrap_or_else(|| {
        log_startup(data_dir.as_deref(), "unable to resolve the app directory, falling back to .");
        PathBuf::from(".")
    });
    let script = root.join("src").join("desktop").join("server-entry.js");
    let node = find_node_binary(&root);
    log_startup(
        data_dir.as_deref(),
        &format!(
            "app_root={} script_exists={} node_binary={}",
            root.display(),
            script.is_file(),
            node
        ),
    );

    let mut command = Command::new(&node);
    command
        .arg(&script)
        .current_dir(&root)
        .env("DASHBOARD_PORT", port.to_string())
        .env("FX_PARENT_PID", std::process::id().to_string())
        .stdin(Stdio::null());

    if cfg!(debug_assertions) {
        command.stdout(Stdio::inherit()).stderr(Stdio::inherit());
    } else {
        command.stdout(Stdio::null()).stderr(Stdio::null());

        if let Some(data_dir) = &data_dir {
            command.env("FX_DATA_DIR", data_dir);
            if let Ok(log_file) = OpenOptions::new()
                .create(true)
                .append(true)
                .open(data_dir.join("node.log"))
            {
                if let Ok(out) = log_file.try_clone() {
                    command.stdout(Stdio::from(out));
                }
                if let Ok(err) = log_file.try_clone() {
                    command.stderr(Stdio::from(err));
                }
            }
        }

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
    }

    match command.spawn() {
        Ok(child) => {
            log_startup(data_dir.as_deref(), &format!("node server spawned pid={}", child.id()));
            Some(child)
        }
        Err(err) => {
            log_startup(data_dir.as_deref(), &format!("failed to spawn node server: {err}"));
            eprintln!("Failed to start the Node.js dashboard server: {err}");
            None
        }
    }
}

fn main() {
    let port = std::env::var("DASHBOARD_PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(3199);

    tauri::Builder::default()
        .setup(move |app| {
            let handle = app.handle().clone();

            if server_ready(port) {
                app.manage(ServerProcess(Mutex::new(None)));
            } else {
                let data_dir = if cfg!(debug_assertions) {
                    None
                } else {
                    app.path().app_data_dir().ok().map(strip_verbatim_prefix)
                };
                let child = spawn_node_server(&handle, port);
                let spawned = child.is_some();
                app.manage(ServerProcess(Mutex::new(child)));
                if !wait_for_server(port, Duration::from_secs(30)) {
                    log_startup(
                        data_dir.as_deref(),
                        &format!("dashboard server not ready on port {port} after 30s (spawned={spawned})"),
                    );
                    eprintln!("Dashboard server did not become ready on port {port}");
                } else {
                    log_startup(data_dir.as_deref(), &format!("dashboard server ready on port {port}"));
                }
            }

            let url = format!("http://127.0.0.1:{port}");
            WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::External(url.parse().expect("invalid dashboard url")),
            )
            .title("Dapunterlee")
            .inner_size(1380.0, 900.0)
            .min_inner_size(1024.0, 700.0)
            .build()?;

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Dapunterlee")
        .run(|app_handle, event| {
            if let RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<ServerProcess>() {
                    if let Ok(mut guard) = state.0.lock() {
                        if let Some(mut child) = guard.take() {
                            let _ = child.kill();
                            let _ = child.wait();
                        }
                    }
                }
            }
        });
}
