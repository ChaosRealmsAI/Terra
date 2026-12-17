//! Windows AI sessions use the user's configured OpenSSH aliases. Only the
//! fixed App Server command goes to the Windows shell. All message text and
//! workspace paths travel in the JSON-RPC protocol over stdin.
use crate::journal::Scan;
use crate::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{io::Cursor, path::Path};

pub(crate) const HOSTS: [&str; 2] = ["terra-build", "terra-windows"];
// A profile identifies the CLI home, not a billing identity. In particular
// wcodex and teamcodex can share a login but keep separate session files.
pub const PROVIDERS: [&str; 4] = ["codex", "wcodex", "rcodex", "teamcodex"];

pub(crate) fn provider(cli: &str) -> Option<&str> {
    let cli = if cli == "wcodex-new" { "wcodex" } else { cli };
    PROVIDERS.contains(&cli).then_some(cli)
}

const DEFAULT_DIR: &str = r"C:\Workspace";
const READ_BYTES: usize = 384 * 1024;
pub(crate) fn route(src: &str) -> Option<(&str, &str)> {
    let (cli, host) = src.split_once('@')?;
    (PROVIDERS.contains(&cli) && HOSTS.contains(&host)).then_some((cli, host))
}

// Explicit routing must never fall back to a different host or a local login.
pub(crate) fn qualified(source: &str, host: &str) -> Res<String> {
    if host.is_empty() {
        if route(source).is_none() {
            valid_source(source)?
        }
        return Ok(source.to_owned());
    }
    if !HOSTS.contains(&host) {
        return Err("未知的 Windows SSH 主机".into());
    }
    if let Some((_, bound)) = route(source) {
        return if bound == host {
            Ok(source.to_owned())
        } else {
            Err("调用命令与指定的 Windows 主机不一致".into())
        };
    }
    let cli = provider(source).ok_or("未知的 Windows Codex 入口")?;
    Ok(format!("{cli}@{host}"))
}

pub(crate) fn launch(src: &str) -> Res<Launch> {
    let (cli, host) = route(src).ok_or("未配置此 Windows AI 来源")?;
    let mut l = Launch::desktop(cli);
    l.exe = "/usr/bin/ssh".into();
    // wcodex.cmd supplies this flag itself. The other launchers forward argv.
    let daemon = if cli == "wcodex" { "" } else { "--no-daemon " };
    let startup = format!(
        r#"cmd.exe /d /c "cd /d {DEFAULT_DIR} && {cli}.cmd {daemon}app-server --listen stdio://""#
    );
    l.args = [
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "ConnectTimeout=8",
        "-o",
        "ClearAllForwardings=yes",
        "-o",
        "ForwardAgent=no",
        "-o",
        "ServerAliveInterval=10",
        "-o",
        "ServerAliveCountMax=3",
        host,
        &startup,
    ]
    .into_iter()
    .map(str::to_owned)
    .collect();
    Ok(l)
}

// Windows canonicalizes an existing path on resume. Normalize only the
// verbatim drive prefix. UNC shares and device paths remain invalid.
pub(crate) fn drive_path(s: &str) -> &str {
    s.strip_prefix(r"\\?\")
        .filter(|path| absolute(path))
        .unwrap_or(s)
}

fn absolute(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 3
        && b[0].is_ascii_alphabetic()
        && b[1] == b':'
        && b[2] == b'\\'
        && !s[2..].contains([':', '*', '?', '"', '<', '>', '|'])
        && !s.chars().any(char::is_control)
        && !s.split('\\').any(|p| p == "." || p == "..")
}

pub(crate) fn cwd(raw: &str, parent: Option<&str>) -> Res<String> {
    let s = if raw.is_empty() {
        parent.unwrap_or(DEFAULT_DIR)
    } else {
        raw
    };
    let dir = s.replace('/', "\\");
    if dir.len() > 3000 || !absolute(&dir) {
        return Err(r"请使用 Windows 绝对工作目录，例如 C:\Workspace".into());
    }
    Ok(dir)
}

pub(crate) fn safe_record(root: &str, path: &str, tid: &str) -> bool {
    if !absolute(root)
        || !absolute(path)
        || uuid::Uuid::parse_str(tid).is_err()
        || path.len() > 3500
    {
        return false;
    }
    let base = format!(r"{}\sessions\", root.trim_end_matches('\\')).to_ascii_lowercase();
    let s = path.to_ascii_lowercase();
    let Some(rest) = s.strip_prefix(&base) else {
        return false;
    };
    let pieces: Vec<_> = rest.split('\\').collect();
    if pieces.len() != 4
        || !pieces[..3]
            .iter()
            .zip([4, 2, 2])
            .all(|(s, n)| s.len() == n && s.bytes().all(|b| b.is_ascii_digit()))
    {
        return false;
    }
    let name = pieces[3];
    name.starts_with("rollout-")
        && name.ends_with(&format!("-{tid}.jsonl"))
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_'))
}

#[derive(Default)]
pub(crate) struct RemoteFiles {
    pub roots: HashMap<String, String>,
    // One metadata lookup per freshly observed shell call. Never replay on boot.
    pub discovered: HashMap<String, i64>,
    replies: HashMap<String, Res<Window>>,
    tails: HashMap<String, Window>,
}
struct Window {
    offset: u64,
    stamp: u64,
    total: u64,
    bytes: Vec<u8>,
}

fn read_request(path: &str, offset: u64) -> V {
    // The only variables are an already validated path, encoded as data, and
    // two unsigned numbers. The child cannot supply executable PowerShell.
    let script=format!("$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{}'));$offset={offset};$cap={READ_BYTES};{}",STANDARD.encode(path.as_bytes()),include_str!("read-windows.ps1"));
    json!({"command":["powershell.exe","-NoLogo","-NoProfile","-NonInteractive","-Command",script],
           "cwd":DEFAULT_DIR,"timeoutMs":12000,"outputBytesCap":READ_BYTES*2})
}

fn decode(offset: u64, data: &V) -> Res<Window> {
    if data["exitCode"] != 0 {
        return Err("Windows 会话文件尚不可读".into());
    }
    let row: V = serde_json::from_str(
        st(data, "stdout").trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}'),
    )
    .map_err(|_| "Windows 记录读取响应不完整")?;
    let stamp = row["stamp"]
        .as_u64()
        .filter(|n| *n > 0)
        .ok_or("缺少 Windows 会话文件标记")?;
    let total = row["total"].as_u64().ok_or("缺少 Windows 会话文件长度")?;
    let bytes = STANDARD
        .decode(st(&row, "data"))
        .map_err(|_| "Windows 记录内容不完整")?;
    if bytes.len() > READ_BYTES
        || offset > total
        || bytes.len() as u64 != (total - offset).min(READ_BYTES as u64)
    {
        return Err("Windows 会话文件发生变化，无法核对偏移".into());
    }
    Ok(Window {
        offset,
        stamp,
        total,
        bytes,
    })
}

impl Core {
    pub(crate) fn remote_read_done(&mut self, id: &str, offset: u64, response: Res<&V>) {
        let parsed = response.and_then(|v| decode(offset, v));
        self.remote.replies.insert(id.into(), parsed);
        self.journals.wake(id)
    }
    pub(crate) fn resolve_discovered(&mut self, t: i64) {
        if self.remote.discovered.is_empty() {
            return;
        }
        let budget = 4usize.saturating_sub(
            self.pending
                .values()
                .filter(|p| matches!(p.op, Op::WindowsPath(_)))
                .count(),
        );
        let candidates: Vec<_> = self
            .remote
            .discovered
            .keys()
            .take(budget)
            .cloned()
            .collect();
        for id in candidates {
            let Some(deadline) = self.remote.discovered.remove(&id) else {
                continue;
            };
            let Some(r) = self.s.rooms.get(&id).filter(|r| {
                r.external
                    && r.cli_observed
                    && !r.thread.is_empty()
                    && !r.watch
                    && r.journal.is_none()
                    && deadline > t
            }) else {
                continue;
            };
            let src = r.source.clone();
            let thread = r.thread.clone();
            if self
                .pending
                .values()
                .any(|p| matches!(&p.op,Op::WindowsPath(other) if other==&id))
            {
                continue;
            }
            if self.ready(&src) {
                self.rpc(
                    &src,
                    Op::WindowsPath(id),
                    "thread/read",
                    json!({"threadId":thread,"includeTurns":false}),
                );
            } else if self.start(&src).is_ok() {
                self.remote.discovered.insert(id, deadline);
            }
        }
    }
    pub(crate) fn remote_location(&mut self, id: &str, result: Res<&V>) {
        let Some(r) = self.s.rooms.get_mut(id) else {
            return;
        };
        let found = result.and_then(|thread| {
            let path = drive_path(st(thread, "path"));
            if st(thread, "id") != r.thread
                || !self
                    .remote
                    .roots
                    .get(&r.source)
                    .is_some_and(|root| safe_record(root, path, &r.thread))
            {
                return Err("无法核实 Windows 会话记录的归属".into());
            }
            r.set_provider_path(thread);
            if r.cli_observed && r.external {
                if !st(thread, "sessionId").is_empty() {
                    r.session = string(thread, "sessionId")
                }
                if !st(thread, "model").is_empty() {
                    r.effective.model = brief(st(thread, "model"), 128)
                }
                if !st(thread, "reasoningEffort").is_empty() {
                    r.effective.effort = brief(st(thread, "reasoningEffort"), 48)
                }
            }
            Ok(())
        });
        if r.journal.is_none() {
            // Reading a completed CLI header cannot turn into a watch or a dispatch.
            if found.is_ok() {
                self.changed()
            }
            return;
        }
        if let Err(e) = found {
            self.remote.replies.insert(id.into(), Err(e));
        }
        self.journals.wake(id);
        self.changed();
    }
    pub(crate) fn forget_remote(&mut self, id: &str) {
        self.remote.tails.remove(id);
        self.remote.replies.remove(id);
    }

    pub(crate) fn scan_remote(&mut self, id: &str) -> Res<Scan> {
        let room = self.s.room(id)?;
        let src = room.source.clone();
        let tid = room.thread.clone();
        let path = drive_path(&room.watch_path).to_owned();
        let pos = room.journal.as_ref().ok_or("Windows 会话尚未绑定")?.offset;
        // Reuse complete rows already in memory before asking Windows for another
        // window. A dense page of short events can exceed the per-tick row limit.
        let buffered = self
            .remote
            .tails
            .get(id)
            .is_some_and(|w| w.bytes.contains(&b'\n'));
        let response = self.remote.replies.remove(id).or_else(|| {
            if buffered {
                self.remote.tails.remove(id).map(Ok)
            } else {
                None
            }
        });
        if let Some(reply) = response {
            let mut chunk = reply?;
            if let Some(mut tail) = self.remote.tails.remove(id) {
                if tail.stamp != chunk.stamp
                    || tail.offset != pos
                    || tail.offset + tail.bytes.len() as u64 != chunk.offset
                {
                    return Err("Windows 会话文件已更换".into());
                }
                tail.bytes.append(&mut chunk.bytes);
                chunk.bytes = tail.bytes;
                chunk.offset = pos;
            }
            if chunk.offset != pos {
                return Err("Windows 记录起点与本地游标不符".into());
            }
            let end = pos + chunk.bytes.len() as u64;
            let next = self.consume_bytes(
                id,
                Cursor::new(&chunk.bytes),
                end,
                chunk.stamp,
                Path::new(&path),
                end < chunk.total,
            )?;
            let after = self.s.rooms[id].journal.as_ref().unwrap().offset;
            if after < end && next != Scan::WaitingForChild {
                chunk.bytes.drain(..(after - pos) as usize);
                chunk.offset = after;
                self.remote.tails.insert(id.into(), chunk);
            }
            return Ok(next);
        }
        if self
            .pending
            .values()
            .any(|f| matches!(&f.op,Op::WindowsFile(room,_)|Op::WindowsPath(room) if room==id))
        {
            return Ok(Scan::WaitingForFile);
        }
        if !self.ready(&src) {
            self.start(&src)?;
            return Ok(Scan::WaitingForFile);
        }
        let root = self
            .remote
            .roots
            .get(&src)
            .ok_or("Windows 未提供 Codex 数据目录")?;
        if path.is_empty() {
            self.rpc(
                &src,
                Op::WindowsPath(id.into()),
                "thread/read",
                json!({"threadId":tid,"includeTurns":false}),
            );
        } else {
            if !safe_record(root, &path, &tid) {
                return Err("Windows 会话文件与账号或线程不匹配".into());
            }
            let offset = pos
                + self
                    .remote
                    .tails
                    .get(id)
                    .map_or(0, |tail| tail.bytes.len() as u64);
            self.rpc(
                &src,
                Op::WindowsFile(id.into(), offset),
                "command/exec",
                read_request(&path, offset),
            );
        }
        Ok(Scan::WaitingForFile)
    }
}
