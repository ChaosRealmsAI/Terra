use crate::{state::*, Input};
use serde_json::Value as V;
use std::{
    io::{BufRead, BufReader, Read, Write},
    os::unix::process::CommandExt,
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::mpsc::{self, SyncSender},
    thread,
    time::Duration,
};

#[derive(Clone)]
pub struct Launch {
    pub exe: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub cwd: PathBuf,
}
impl Launch {
    pub fn windows(source: &str) -> Res<Self> {
        crate::windows::launch(source)
    }
    pub fn desktop(source: &str) -> Self {
        let mut dirs = vec![
            home().join(".local/bin"),
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
            home().join(".cargo/bin"),
            PathBuf::from("/usr/bin"),
            PathBuf::from("/bin"),
            PathBuf::from("/usr/sbin"),
            PathBuf::from("/sbin"),
        ];
        if let Some(path) = std::env::var_os("PATH") {
            for p in std::env::split_paths(&path) {
                if p.is_absolute() && !dirs.contains(&p) {
                    dirs.push(p)
                }
            }
        }
        let exe = dirs
            .iter()
            .map(|d| d.join(source))
            .find(|p| p.is_file())
            .unwrap_or_else(|| PathBuf::from(source));
        let path = std::env::join_paths(&dirs)
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        let mut args = Vec::new();
        if source == "codex" {
            args.push("--no-daemon".into())
        }
        args.extend([
            "app-server".to_string(),
            "--listen".into(),
            "stdio://".into(),
        ]);
        Self {
            exe,
            args,
            env: vec![("PATH".into(), path)],
            cwd: home(),
        }
    }
}
pub struct Link {
    pub child: Child,
    pub writer: SyncSender<V>,
    pub epoch: u64,
    pub ready: bool,
    pub last: i64,
}
impl Link {
    pub fn spawn(source: &str, launch: &Launch, tx: SyncSender<Input>, epoch: u64) -> Res<Self> {
        let mut cmd = Command::new(&launch.exe);
        cmd.args(&launch.args)
            .current_dir(&launch.cwd)
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // An app launched by an existing agent must never inherit that agent's identity.
        for key in [
            // Account launchers may set their own home. Never borrow a parent agent's live session.
            "CODEX_THREAD_ID",
            "CODEX_TOOL_CALL_ID",
            "CODEX_SQLITE_HOME",
            "CODEX_CI",
            "CODEX_SESSION_ID",
            "CODEX_ACCESS_TOKEN",
            "CODEX_API_KEY",
            "OPENAI_API_KEY",
            "CODEX_MANAGED_PACKAGE_ROOT",
            "CODEX_MANAGED_BY_NPM",
            "CODEX_SANDBOX",
            "CODEX_SANDBOX_NETWORK_DISABLED",
        ] {
            cmd.env_remove(key);
        }
        if source != "codex" || std::env::var_os("CODEX_THREAD_ID").is_some() {
            cmd.env_remove("CODEX_HOME");
        }
        for (k, v) in &launch.env {
            cmd.env(k, v);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("无法启动 {source} · {e}"))?;
        let stdout = child.stdout.take().ok_or("无法读取 CLI 输出")?;
        let stderr = child.stderr.take().ok_or("无法读取 CLI 诊断")?;
        let mut stdin = child.stdin.take().ok_or("无法写入 CLI")?;
        let (writer, rx) = mpsc::sync_channel::<V>(256);
        thread::spawn(move || {
            let _ = std::io::copy(
                &mut BufReader::new(stderr).take(u64::MAX),
                &mut std::io::sink(),
            );
        });
        let origin = source.to_string();
        let controller = tx.clone();
        thread::spawn(move || {
            for v in rx {
                if serde_json::to_writer(&mut stdin, &v).is_err()
                    || stdin.write_all(b"\n").and_then(|_| stdin.flush()).is_err()
                {
                    let _ =
                        controller.send(Input::Gone(origin, epoch, "CLI 写入通道已关闭".into()));
                    return;
                }
            }
        });
        let origin = source.to_string();
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut buf = Vec::with_capacity(4096);
            loop {
                buf.clear();
                match reader
                    .by_ref()
                    .take(96 * 1024 * 1024)
                    .read_until(b'\n', &mut buf)
                {
                    Ok(0) | Err(_) => break,
                    Ok(_) if buf.last() != Some(&b'\n') => break,
                    Ok(_) => {}
                }
                let Ok(value) = serde_json::from_slice::<V>(&buf) else {
                    continue;
                };
                if controller_send(&tx, &origin, epoch, value).is_err() {
                    return;
                }
                if buf.capacity() > 1024 * 1024 {
                    buf = Vec::with_capacity(4096)
                }
            }
            let _ = tx.send(Input::Gone(origin, epoch, "CLI 连接已断开".into()));
        });
        Ok(Self {
            child,
            writer,
            epoch,
            ready: false,
            last: now(),
        })
    }
    pub fn stop(self) {
        let Self {
            mut child, writer, ..
        } = self;
        drop(writer);
        let wait = |ch: &mut Child, n| {
            for _ in 0..n {
                if matches!(ch.try_wait(), Ok(Some(_))) {
                    return true;
                }
                thread::sleep(Duration::from_millis(25))
            }
            false
        };
        if !wait(&mut child, 18) {
            // Only signal the process group created above. Do not touch any other Codex clients.
            unsafe {
                libc::kill(-(child.id() as i32), libc::SIGTERM);
            }
            if !wait(&mut child, 18) {
                let _ = child.kill();
            }
            let _ = child.wait();
        }
    }
}
fn controller_send(tx: &SyncSender<Input>, source: &str, epoch: u64, v: V) -> Res<()> {
    tx.send(Input::Wire(source.to_string(), epoch, v))
        .map_err(strerr)
}
