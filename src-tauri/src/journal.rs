//! Durable transcript reader. Cursors commit with messages and deliveries.
use crate::*;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
};

const STEP_BYTES: u64 = 2 * 1024 * 1024;
const MAX_ROW: u64 = 16 * 1024 * 1024;
const LIMIT: usize = 160;
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Position {
    pub offset: u64,
    inode: u64,
    inherited: u64,
    skipping: bool,
    through: String,
}

#[derive(Default)]
pub struct Readers {
    due: HashMap<String, i64>,
    missing_since: HashMap<String, i64>,
    ended: HashMap<String, (String, i64)>,
    draining: HashMap<String, (String, i64)>,
}
impl Readers {
    pub fn next_wait(&self, upper: Duration) -> Duration {
        let Some(due) = self.due.values().min() else {
            return upper;
        };
        upper.min(Duration::from_millis(
            due.saturating_sub(now()).max(1) as u64
        ))
    }
    pub fn wake(&mut self, id: &str) {
        self.due.insert(id.to_string(), 0);
    }
    pub fn terminal_hint(&mut self, id: &str, turn: &str) {
        if !turn.is_empty() {
            self.ended.insert(id.to_string(), (turn.to_owned(), now()));
            self.wake(id);
        }
    }
    // After a restart or a lost transport the file can still contain queued
    // results, including more rows than a single actor iteration can read.
    pub fn drain(&mut self, id: &str, reason: &str) {
        self.draining
            .entry(id.into())
            .or_insert_with(|| (reason.into(), now()));
        self.wake(id);
    }
    pub fn draining(&self, id: &str) -> bool {
        self.draining.contains_key(id)
    }
    pub(crate) fn forget(&mut self, id: &str) {
        self.draining.remove(id);
        self.due.remove(id);
        self.ended.remove(id);
        self.missing_since.remove(id);
    }
}

// Codex owns the index. Read only the path of an explicitly bound thread.
fn find_record(root: &Path, thread: &str) -> Option<String> {
    if uuid::Uuid::parse_str(thread).is_err() {
        return None;
    }
    let mut versions: Vec<_> = fs::read_dir(root)
        .ok()?
        .flatten()
        .filter_map(|e| {
            let name = e.file_name();
            let version = name
                .to_str()?
                .strip_prefix("state_")?
                .strip_suffix(".sqlite")?
                .parse::<u32>()
                .ok()?;
            e.file_type().ok()?.is_file().then_some((version, e.path()))
        })
        .collect();
    versions.sort_by_key(|v| std::cmp::Reverse(v.0));
    for (_, file) in versions {
        let Ok(db) = Connection::open_with_flags(
            file,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) else {
            continue;
        };
        let _ = db.busy_timeout(Duration::from_millis(15));
        if let Ok(Some(path)) = db
            .query_row(
                "SELECT rollout_path FROM threads WHERE id=?1",
                [thread],
                |r| r.get::<_, String>(0),
            )
            .optional()
        {
            return Some(path);
        }
    }
    None
}
fn open(path: &Path) -> Option<(fs::File, fs::Metadata)> {
    let f = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    let meta = f.metadata().ok()?;
    meta.is_file().then_some((f, meta))
}
impl Room {
    pub(crate) fn indexed_record(&self) -> Option<PathBuf> {
        let root = home().join(match self.source.as_str() {
            "codex" => ".codex",
            "wcodex" => ".wcodex",
            _ => return None,
        });
        self.checked_path(&find_record(&root, &self.thread)?)
    }
    pub(crate) fn recorded_identity(&self) -> Option<V> {
        let path = self.indexed_record()?;
        let (file, _) = open(&path)?;
        let p = self.read_header(&file)?;
        Some(
            json!({"id":self.thread,"path":path,"sessionId":p["session_id"],"cwd":p["cwd"],"parentThreadId":p["parent_thread_id"],"agentNickname":p["agent_nickname"]}),
        )
    }
    fn read_header(&self, file: &fs::File) -> Option<V> {
        let mut header = Vec::new();
        BufReader::new(file)
            .take(MAX_ROW)
            .read_until(b'\n', &mut header)
            .ok()?;
        if header.last() != Some(&b'\n') {
            return None;
        }
        let mut meta: V = serde_json::from_slice(&header).ok()?;
        if st(&meta, "type") != "session_meta" || st(&meta["payload"], "id") != self.thread {
            return None;
        }
        Some(meta["payload"].take())
    }
    pub(crate) fn enable_journal(&mut self, resuming: bool) {
        if self.journal.is_some() {
            return;
        }
        let mut pos = Position::default();
        if resuming && self.turn_count > 0 {
            if self.provider_managed() {
                pos.through = self.last_done.clone();
            } else {
                // On upgrade, old messages already live in Terra. Only seek
                // past them after verifying the exact thread and a full row.
                if let Some((mut f, meta)) = self
                    .checked_path(&self.watch_path)
                    .or_else(|| self.indexed_record())
                    .as_deref()
                    .and_then(open)
                {
                    let mut tail = [0u8];
                    if self.read_header(&f).is_some()
                        && f.seek(SeekFrom::Start(meta.len().saturating_sub(1)))
                            .is_ok()
                        && f.read_exact(&mut tail).is_ok()
                        && tail[0] == b'\n'
                    {
                        pos.offset = meta.len();
                        pos.inode = meta.ino();
                    }
                }
            }
        }
        self.journal = Some(pos);
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Scan {
    CaughtUp,
    More,
    WaitingForChild,
    WaitingForFile,
}

struct Record {
    offset: u64,
    value: V,
    at: Option<i64>,
}
struct Chunk {
    entries: Vec<Record>,
    more: bool,
    partial_skip: Option<u64>,
}

// The final line may still be in flight. Ignore hidden response items and
// unrelated metadata. Keep per-tick work bounded even for long histories.
fn read_chunk(mut reader: impl BufRead, len: u64, inode: u64, pos: &Position) -> Res<Chunk> {
    if pos.offset > len || pos.inode != 0 && pos.inode != inode {
        return Err("本地会话文件已更换，已停止读取以免重复通知".into());
    }
    let mut offset = pos.offset;
    let mut entries = vec![];
    let mut line = Vec::new();
    let mut more = false;
    let mut skipping = pos.skipping;
    let mut partial_skip = None;
    while offset < len {
        // A single large attachment can span many ticks. Never scan an
        // unbounded tail or treat a fragment as the start of a new record.
        if skipping {
            let end = len.min(offset.saturating_add(STEP_BYTES));
            while offset < end {
                let buf = reader.fill_buf().map_err(strerr)?;
                let n = buf.len().min((end - offset) as usize);
                if n == 0 {
                    break;
                }
                let newline = buf[..n].iter().position(|b| *b == b'\n');
                let used = newline.map_or(n, |i| i + 1);
                reader.consume(used);
                offset += used as u64;
                if newline.is_some() {
                    entries.push(Record {
                        offset,
                        value: V::Null,
                        at: None,
                    });
                    skipping = false;
                    break;
                }
            }
            if skipping {
                partial_skip = Some(offset);
                more = offset < len;
                break;
            }
            continue;
        }
        if entries.len() >= LIMIT || offset - pos.offset >= STEP_BYTES {
            more = true;
            break;
        }
        line.clear();
        let bytes = reader
            .by_ref()
            .take(MAX_ROW.min(len - offset))
            .read_until(b'\n', &mut line)
            .map_err(strerr)?;
        if bytes == 0 {
            break;
        }
        if line.last() != Some(&b'\n') {
            if bytes as u64 != MAX_ROW {
                break;
            }
            if offset == 0 {
                return Err("本地会话头超出读取限制".into());
            }
            offset += MAX_ROW;
            partial_skip = Some(offset);
            more = offset < len;
            break;
        }
        offset += bytes as u64;
        // JSON object order is not part of the format. Skip hidden payloads
        // without materializing them, even when 'type' follows 'payload'.
        #[derive(Deserialize)]
        struct RowType<'a> {
            #[serde(rename = "type")]
            kind: &'a str,
        }
        let row: RowType<'_> =
            serde_json::from_slice(&line).map_err(|_| "本地会话记录不完整".to_string())?;
        let retain = pos.offset == 0 && entries.is_empty()
            || matches!(row.kind, "event_msg" | "turn_context");
        let value: V = if retain {
            serde_json::from_slice(&line).map_err(|_| "本地会话记录不完整".to_string())?
        } else {
            V::Null
        };
        let at = value["timestamp"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|t| t.timestamp_millis());
        entries.push(Record { offset, value, at });
    }
    Ok(Chunk {
        entries,
        more,
        partial_skip,
    })
}

fn normalize_item(raw: &V, at: Option<i64>) -> Option<V> {
    let mut out = json!({});
    let name = st(raw, "type");
    if !matches!(
        name,
        "UserMessage"
            | "AgentMessage"
            | "CommandExecution"
            | "FileChange"
            | "McpToolCall"
            | "WebSearch"
            | "ImageView"
            | "ImageGeneration"
            | "DynamicToolCall"
            | "SubAgentActivity"
            | "CollabAgentToolCall"
            | "ContextCompaction"
            | "Plan"
    ) {
        return None;
    }
    for (key, v) in raw.as_object()? {
        let mut parts = key.split('_');
        let mut formatted = parts.next()?.to_string();
        for part in parts {
            let mut chars = part.chars();
            if let Some(ch) = chars.next() {
                formatted.push(ch.to_ascii_uppercase());
                formatted.extend(chars)
            }
        }
        out[formatted] = v.clone();
    }
    let mut chars = name.chars();
    out["type"] = json!(format!(
        "{}{}",
        chars.next()?.to_ascii_lowercase(),
        chars.as_str()
    ));
    if let Some(at) = at {
        out["startedAtMs"] = json!(at)
    }
    if name == "AgentMessage" || name == "Plan" {
        out["text"] = json!(raw["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n"));
    }
    if name == "CommandExecution" {
        if let Some(parts) = raw["command"].as_array() {
            out["command"] = json!(shell_words::join(parts.iter().filter_map(V::as_str)));
        }
    }
    Some(out)
}

impl Core {
    pub(crate) fn read_journals(&mut self) {
        self.read_due_journals(now(), Self::scan_journal);
    }

    pub(crate) fn read_due_journals(
        &mut self,
        t: i64,
        mut scan: impl FnMut(&mut Self, &str) -> Res<Scan>,
    ) {
        let mut due: Vec<_> = self
            .journals
            .due
            .iter()
            .filter(|(_, at)| **at <= t)
            .map(|(id, at)| (*at, std::cmp::Reverse(self.s.depth(id)), id.clone()))
            .collect();
        due.sort_unstable();
        for (_, _, id) in due.into_iter().take(8) {
            self.journals.due.remove(&id);
            let Some(r) = self.s.rooms.get(&id) else {
                self.forget_remote(&id);
                self.journals.forget(&id);
                continue;
            };
            if r.journal.is_none()
                || !r.watch
                    && r.active.is_empty()
                    && !matches!(r.state.as_str(), "running" | "waiting")
            {
                self.forget_remote(&id);
                self.journals.forget(&id);
                continue;
            }
            let changed = scan(self, &id);
            if matches!(changed, Ok(Scan::WaitingForFile)) {
                self.journals.due.insert(id, t + 750);
                continue;
            }
            let r = &self.s.rooms[&id];
            let missing = changed.is_err();
            let caught_up = matches!(changed, Ok(Scan::CaughtUp));
            let busy = !r.active.is_empty()
                || r.state == "waiting"
                || r.provider_managed() && r.state == "running";
            if caught_up && busy && !r.watch {
                if let Some((reason, started)) = self.journals.draining.get(&id) {
                    if t - started >= 500 {
                        let reason = reason.clone();
                        self.forget_remote(&id);
                        self.journals.forget(&id);
                        self.mark_interrupted(&id, &reason);
                        continue;
                    }
                }
            }
            let overdue = caught_up
                && busy
                && self.journals.ended.get(&id).is_some_and(|(turn, at)| {
                    (r.active == *turn || turn.is_empty() && r.provider_managed())
                        && t - *at > 10000
                });
            if missing || overdue {
                let since = *self.journals.missing_since.entry(id.clone()).or_insert(t);
                if overdue || t - since > 12000 {
                    let reason = changed
                        .err()
                        .unwrap_or_else(|| "尚未在本地记录中确认本轮结果".to_owned());
                    self.forget_remote(&id);
                    self.journals.forget(&id);
                    if let Some(r) = self.s.rooms.get_mut(&id) {
                        r.watch = false
                    }
                    self.mark_interrupted(&id, &reason);
                    continue;
                }
            } else {
                self.journals.missing_since.remove(&id);
            }
            let r = &self.s.rooms[&id];
            if r.watch || busy {
                let interval = if matches!(changed, Ok(Scan::More)) {
                    5
                } else if r.watch && r.active.is_empty() {
                    if windows::route(&r.source).is_some() {
                        3500
                    } else {
                        1100
                    }
                } else {
                    175
                };
                self.journals.due.insert(id, t + interval);
            } else {
                self.journals.forget(&id)
            }
        }
    }

    fn scan_journal(&mut self, id: &str) -> Res<Scan> {
        let r = self.s.room(id)?;
        if windows::route(&r.source).is_some() {
            return self.scan_remote(id);
        }
        let path = r
            .checked_path(&r.watch_path)
            .or_else(|| r.indexed_record())
            .ok_or("尚未找到本地 Codex 会话文件")?;
        let (f, meta) = open(&path).ok_or("本地会话文件不可读")?;
        self.consume_journal(id, f, &meta, &path)
    }

    pub(crate) fn consume_journal(
        &mut self,
        id: &str,
        f: fs::File,
        meta: &fs::Metadata,
        path: &Path,
    ) -> Res<Scan> {
        let pos = self
            .s
            .room(id)?
            .journal
            .as_ref()
            .ok_or("本地会话尚未绑定")?;
        if meta.len() == pos.offset && meta.ino() == pos.inode {
            return Ok(Scan::CaughtUp);
        }
        let mut reader = BufReader::new(f);
        reader.seek(SeekFrom::Start(pos.offset)).map_err(strerr)?;
        self.consume_bytes(id, reader, meta.len(), meta.ino(), path, false)
    }

    pub(crate) fn consume_bytes(
        &mut self,
        id: &str,
        reader: impl BufRead,
        len: u64,
        inode: u64,
        path: &Path,
        has_more: bool,
    ) -> Res<Scan> {
        let room = self.s.room(id)?;
        let mut pos = room.journal.clone().ok_or("本地会话尚未绑定")?;
        let mut batch = read_chunk(reader, len, inode, &pos)?;
        batch.more |= has_more;
        let initial = room.watch && !room.watch_initialized;
        let native = room.provider_managed();
        let mut changed = false;
        let mut blocked = false;
        let mut interrupted_scan = false;
        for row in batch.entries {
            let record = &row.value;
            let kind = st(record, "type");
            let x = &record["payload"];
            if pos.offset == 0 {
                if kind != "session_meta" || st(x, "id") != self.s.rooms[id].thread {
                    return Err("本地记录的线程 ID 不匹配".into());
                }
                if native {
                    let owner = &self.s.rooms[&self.s.rooms[id].parent];
                    if st(x, "parent_thread_id") != owner.thread {
                        return Err("原生子会话归属不符".into());
                    }
                }
                let r = self.s.rooms.get_mut(id).unwrap();
                if let Some(session) = x["session_id"].as_str().filter(|v| !v.is_empty()) {
                    r.session = session.into()
                }
                if native {
                    r.agent_name = brief(st(x, "agent_nickname"), 72);
                }
                if !st(x, "parent_thread_id").is_empty() {
                    // A native rollout may start with an inherited copy of the
                    // parent's transcript and its artificial abort marker.
                    pos.inherited = x["subagent_history_start_ordinal"]
                        .as_u64()
                        .unwrap_or_default()
                        .saturating_sub(1);
                }
                r.watch_path = path.to_string_lossy().into_owned();
                pos.inode = inode;
                self.changed();
            } else if pos.inherited > 0 {
                pos.inherited -= 1;
            } else if !pos.through.is_empty() {
                if kind == "event_msg"
                    && matches!(st(x, "type"), "task_complete" | "turn_aborted")
                    && st(x, "turn_id") == pos.through
                {
                    pos.through.clear();
                }
            } else if kind == "turn_context" {
                self.journal_settings(id, x);
            } else if kind == "event_msg" && !self.journal_event(id, x, row.at) {
                blocked = true;
                break;
            }
            pos.offset = row.offset;
            pos.skipping = false;
            changed = true;
            if native
                && matches!(
                    self.s.rooms[id].state.as_str(),
                    "done" | "failed" | "interrupted"
                )
            {
                interrupted_scan = true;
                break;
            }
        }
        if !blocked && !interrupted_scan {
            if let Some(offset) = batch.partial_skip {
                pos.offset = offset;
                pos.skipping = true;
                changed = true;
            }
        }
        if changed {
            self.s.rooms.get_mut(id).unwrap().journal = Some(pos.clone());
            self.dirty = true;
        }
        if initial
            && !blocked
            && !batch.more
            && !pos.skipping
            && pos.offset == len
            && pos.offset > 0
        {
            let r = self.s.rooms.get_mut(id).unwrap();
            r.watch_initialized = true;
            r.misses = 0;
            if r.active.is_empty() && !r.last_done.is_empty() {
                let (tid, status, text) =
                    (r.last_done.clone(), r.state.clone(), r.last_answer.clone());
                self.report_turn(id, &tid, &status, &text);
            }
            self.changed();
        }
        Ok(if blocked {
            Scan::WaitingForChild
        } else if batch.more {
            Scan::More
        } else {
            Scan::CaughtUp
        })
    }

    fn journal_settings(&mut self, id: &str, x: &V) {
        let r = self.s.rooms.get_mut(id).unwrap();
        let turn = st(x, "turn_id");
        if !turn.is_empty() && r.active != turn {
            return;
        }
        if let Some(value) = x["model"].as_str() {
            r.effective.model = brief(value, 128)
        }
        if let Some(value) = x["effort"]
            .as_str()
            .or(x["model_reasoning_effort"].as_str())
        {
            r.effective.effort = brief(value, 48)
        }
        if let Some(value) = x["service_tier"].as_str() {
            r.effective.fast = Some(matches!(value, "priority" | "fast" | "ultrafast"))
        }
        if let Some(value) = x["approval_policy"].as_str() {
            r.approval_policy = brief(value, 40)
        }
        if let Some(value) = x["sandbox_policy"]["type"].as_str() {
            r.sandbox = match value {
                "danger-full-access" => "dangerFullAccess",
                "workspace-write" => "workspaceWrite",
                "read-only" => "readOnly",
                s => s,
            }
            .into()
        }
        let key = r.request_id.clone();
        if r.provider_managed() {
            if let Some(mut start) = self.store.get(id, &key) {
                start.parameters = Some(r.effective.clone());
                self.put(&start)
            }
        }
        self.changed();
    }

    // Return false to keep this exact byte offset until the child file has
    // committed its matching result. Never infer completion from process text.
    fn journal_event(&mut self, id: &str, x: &V, at: Option<i64>) -> bool {
        let tid = st(x, "thread_id");
        let r = &self.s.rooms[id];
        if !tid.is_empty() && tid != r.thread {
            return true;
        }
        let turn = st(x, "turn_id");
        match st(x, "type") {
            "task_started" if !turn.is_empty() => {
                if !r.external && r.active != turn {
                    return true;
                }
                self.turn_started(id, turn)
            }
            "item_started" | "item_completed"
                if matches!(
                    st(&x["item"], "type"),
                    "context_compaction" | "contextCompaction" | "ContextCompaction"
                ) =>
            {
                self.compaction(
                    id,
                    turn,
                    st(&x["item"], "id"),
                    st(x, "type") == "item_started",
                );
            }
            "context_compacted" => self.compaction(id, turn, "", false),
            "thread_settings_applied" => self.journal_settings(id, &x["thread_settings"]),
            "error" if !r.active.is_empty() && (turn.is_empty() || turn == r.active) => {
                let active = r.active.clone();
                let detail = st(x, "message");
                if !detail.is_empty() {
                    self.turn_error(id, &active, detail);
                }
            }
            "item_completed" if !turn.is_empty() && r.active == turn => {
                let Some(item) = normalize_item(&x["item"], x["started_at_ms"].as_i64().or(at))
                else {
                    return true;
                };
                if st(&item, "type") == "subAgentActivity"
                    && matches!(st(&item, "kind"), "completed" | "failed" | "interrupted")
                {
                    if let Some(sub) = self.s.locate(&r.source, st(&item, "agentThreadId")) {
                        let child = &self.s.rooms[&sub];
                        if child.parent == id
                            && child.provider_managed()
                            && child.journal.is_some()
                            && child.state == "running"
                        {
                            // This is a persisted parent event. It may precede
                            // the final flush of the child's own file.
                            self.journals
                                .ended
                                .entry(sub)
                                .or_insert_with(|| (String::new(), now()));
                            return false;
                        }
                    }
                }
                // The durable, completed command is the only passive detection input.
                // No stream fragments, shell prose or arbitrary tool results.
                if st(&item, "type") == "commandExecution"
                    && self.observe_command(
                        id,
                        turn,
                        &x["item"],
                        x["started_at_ms"].as_i64().or(at),
                    )
                {
                    return true;
                }
                self.item(id, turn, &item, true, false);
            }
            "task_complete" | "turn_aborted" if !turn.is_empty() && r.active == turn => {
                let mut status = if st(x, "type") == "turn_aborted" {
                    "interrupted"
                } else {
                    "completed"
                };
                let answer = st(x, "last_agent_message");
                if !answer.is_empty() && r.last_answer.is_empty() {
                    self.item(id,turn,&json!({"id":"final","type":"agentMessage","text":answer,"phase":"final_answer","startedAtMs":at}),true,false)
                }
                // Codex can persist an error only inside task_complete. It is
                // authoritative even when a partial answer was saved before it.
                let terminal = &x["error"];
                let error = if terminal.is_object() || terminal.is_string() {
                    Some(brief(
                        terminal
                            .as_str()
                            .or_else(|| terminal["message"].as_str())
                            .or_else(|| terminal["codex_error_info"].as_str())
                            .unwrap_or("本轮执行失败"),
                        2400,
                    ))
                } else if answer.is_empty() {
                    self.store
                        .get(id, &format!("error:{turn}"))
                        .map(|m| m.detail)
                } else {
                    None
                };
                if error.is_some() && status == "completed" {
                    status = "failed"
                }
                let failure = error.as_ref().map(|msg| json!({"message":msg}));
                if self.s.rooms[id].watch && status != "completed" {
                    self.s.rooms.get_mut(id).unwrap().last_answer =
                        error.unwrap_or_else(|| "本轮已中断".into());
                }
                self.turn_completed(id, &json!({"id":turn,"status":status,"error":failure}));
            }
            _ => {}
        }
        true
    }
}
