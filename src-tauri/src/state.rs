use crate::windows;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value as V};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

pub type Res<T> = Result<T, String>;
pub fn uid() -> String {
    uuid::Uuid::new_v4().to_string()
}
pub fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
pub fn st<'a>(v: &'a V, key: &str) -> &'a str {
    v[key].as_str().unwrap_or("")
}
pub fn string(v: &V, key: &str) -> String {
    st(v, key).to_owned()
}
pub fn brief(s: &str, n: usize) -> String {
    let mut i = s.chars();
    let mut out: String = i.by_ref().take(n).collect();
    if i.next().is_some() {
        out.push('…')
    }
    out
}
pub fn strerr(e: impl std::fmt::Display) -> String {
    e.to_string()
}
pub fn home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
}
pub fn working_dir(raw: &str, base: &Path) -> Res<String> {
    let path = match raw.trim() {
        "" => base.to_owned(),
        "~" => home(),
        s if s.starts_with("~/") => home().join(&s[2..]),
        s => base.join(s),
    };
    let path = path
        .canonicalize()
        .map_err(|e| format!("无法打开工作目录 · {e}"))?;
    if !path.is_dir() {
        return Err("请选择有效的工作目录".into());
    }
    Ok(path.to_string_lossy().into_owned())
}
pub fn valid_source(s: &str) -> Res<()> {
    if !crate::ai::SOURCES.contains(&s) {
        return Err("来源只能是 codex 或 wcodex".into());
    }
    Ok(())
}
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub model: String,
    pub effort: String,
    pub fast: Option<bool>,
}
impl Settings {
    pub fn read(v: &V) -> Res<Self> {
        let value = Self {
            model: string(v, "model"),
            effort: string(v, "effort"),
            fast: v["fast"].as_bool(),
        };
        for s in [&value.model, &value.effort] {
            if s.len() > 128 || s.contains(char::is_whitespace) || s.contains(char::is_control) {
                return Err("模型或推理等级格式无效".into());
            }
        }
        Ok(value)
    }
}
#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum SessionKind {
    #[default]
    Chat,
    Debug,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Room {
    /// Terra ID. Allocated once, before any provider request, also used as the storage key.
    pub id: String,
    pub source: String,
    /// Provider's RPC routing handle, which can differ from its Session ID.
    pub thread: String,
    /// Provider-issued Session ID. Empty while the first connection is pending.
    pub session: String,
    pub tools_version: u16,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub approval_policy: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub sandbox: String,
    pub parent: String,
    /// A root and its children stay in the same library across pins and follow-ups.
    pub session_kind: SessionKind,
    /// Original acceptance note, retained for the developer catalogue.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub record: String,
    pub record_order: u32,
    pub continued: bool,
    pub title: String,
    pub cwd: String,
    pub settings: Settings,
    pub effective: Settings,
    pub state: String,
    pub preview: String,
    pub at: i64,
    pub created: i64,
    pub active: String,
    /// Only fresh events from this turn animate. Never persisted across launches.
    #[serde(skip)]
    pub activity_until: i64,
    /// Codex explicitly brackets compaction. Keep it distinct from recent activity.
    #[serde(skip)]
    pub compacting: Option<(String, String)>,
    pub pinned: bool,
    pub unread: bool,
    pub draft: String,
    pub turn_count: u32,
    pub external: bool,
    /// A recognized AI command. Provider thread and session handles stay distinct.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub cli_observed: bool,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub agent_path: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub agent_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forward: Option<NativeForward>,
    pub last_done: String,
    pub last_result: String,
    pub active_parent_turn: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub last_dispatch: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub notice_times: Vec<i64>,
    pub request_id: String,
    pub watch: bool,
    pub requested: String,
    pub watch_next: i64,
    pub misses: u32,
    pub watch_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub journal: Option<crate::journal::Position>,
    pub watch_stamp: u128,
    pub last_answer: String,
    pub notified: String,
    pub watch_initialized: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NativeForward {
    pub task: String,
    pub owner: String,
    pub turn: String,
}

pub(crate) const ACTIVITY_WINDOW_MS: i64 = 10_000;

impl Room {
    pub(crate) fn activity(&self) -> &'static str {
        match self.state.as_str() {
            "waiting" => "waiting",
            "queued" if self.activity_until > now() => "connecting",
            "running"
                if !self.active.is_empty()
                    && self
                        .compacting
                        .as_ref()
                        .is_some_and(|(turn, _)| turn == &self.active) =>
            {
                "compacting"
            }
            "running" if !self.active.is_empty() && self.activity_until > now() => "processing",
            _ => "",
        }
    }

    pub(crate) fn task_dir(&self, raw: &str) -> Res<String> {
        if windows::route(&self.source).is_some() {
            windows::cwd(raw, Some(&self.cwd))
        } else {
            working_dir(raw, Path::new(&self.cwd))
        }
    }
    pub(crate) fn is_debug(&self) -> bool {
        self.session_kind == SessionKind::Debug || !self.record.is_empty()
    }
    pub(crate) fn observed_resumable(&self) -> bool {
        self.cli_observed
            && !self.thread.is_empty()
            && !self.watch
            && matches!(self.state.as_str(), "done" | "failed" | "interrupted")
            && crate::ai::is_codex_source(&self.source)
    }
    pub(crate) fn provider_managed(&self) -> bool {
        self.external && !self.agent_path.is_empty()
    }
    pub(crate) fn origin(&self) -> &'static str {
        if self.provider_managed() {
            "native"
        } else if self.cli_observed {
            "cli"
        } else if self.external {
            "registered"
        } else {
            "terra"
        }
    }
    pub(crate) fn update_permissions(&mut self, v: &V) {
        if let Some(policy) = v["approvalPolicy"].as_str() {
            self.approval_policy = policy.into()
        }
        if let Some(mode) = v["sandboxPolicy"]["type"]
            .as_str()
            .or_else(|| v["sandbox"]["type"].as_str())
            .or_else(|| v["sandbox"].as_str())
        {
            self.sandbox = mode.into()
        }
    }
    // A follow-up can have an immediate receipt while the CLI is still starting.
    // A historic room without a dispatch has no task ID of its own.
    pub(crate) fn latest_task<'a>(&'a self, outbox: &'a [Delivery]) -> Option<&'a str> {
        if let Some(pending) = &self.forward {
            return Some(&pending.task);
        }
        outbox
            .iter()
            .rev()
            .find(|d| d.room == self.id && d.category == "dispatch")
            .map(|d| d.id.as_str())
            .or_else(|| (!self.last_dispatch.is_empty()).then_some(self.last_dispatch.as_str()))
    }
    /// Never put a local ID into a provider field, even before the first turn.
    pub(crate) fn with_ids(&self, mut fields: V) -> V {
        if let Some((cli, host)) = self
            .source
            .split_once('@')
            .filter(|(_, h)| windows::HOSTS.contains(h))
        {
            fields["provider"] = json!(cli);
            fields["host"] = json!(host);
            fields["transport"] = json!("ssh");
        }
        fields["terra_id"] = json!(self.id);
        fields["session_id"] = json!((!self.session.is_empty()).then_some(&self.session));
        fields["thread_id"] = json!((!self.thread.is_empty()).then_some(&self.thread));
        fields
    }
    pub fn new(source: &str, cwd: &str, settings: Settings) -> Self {
        let at = now();
        Self {
            id: uid(),
            title: "新会话".into(),
            cwd: cwd.into(),
            settings,
            source: source.into(),
            at,
            created: at,
            state: "idle".into(),
            ..Self::default()
        }
    }
}
#[derive(Clone, Serialize, Deserialize, Debug, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Attachment {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub mime: String,
    pub size: u64,
}
#[derive(Clone, Serialize, Deserialize, Debug, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub room: String,
    pub role: String,
    pub text: String,
    pub at: i64,
    pub turn: String,
    pub kind: String,
    pub status: String,
    pub detail: String,
    pub link: String,
    pub group: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub dispatch_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notification: Option<V>,
    pub file: Option<Attachment>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameters: Option<Settings>,
}
impl Message {
    pub fn new(room: &str, role: &str, txt: impl Into<String>) -> Self {
        Self {
            id: uid(),
            room: room.into(),
            role: role.into(),
            text: txt.into(),
            at: now(),
            ..Default::default()
        }
    }
    pub fn event(room: &str, kind: &str, text: impl Into<String>) -> Self {
        Self {
            kind: kind.into(),
            ..Self::new(room, "event", text)
        }
    }
}
#[derive(Clone, Serialize, Deserialize, Debug, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Delivery {
    pub id: String,
    pub room: String,
    pub text: String,
    pub ids: Vec<String>,
    pub files: Vec<Attachment>,
    pub category: String,
    pub stage: String,
    pub parent_turn: String,
    pub event_id: String,
    pub settings: Settings,
    pub created: i64,
}
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    pub room: String,
    pub title: String,
    pub command: Vec<String>,
    pub cwd: String,
    pub state: String,
    pub started: i64,
    pub ended: i64,
    pub exit: Option<i64>,
    pub output: String,
    pub request_id: String,
    pub notice: String,
    pub parent_turn: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Timer {
    pub id: String,
    pub room: String,
    pub target: String,
    pub title: String,
    pub prompt: String,
    pub start: i64,
    pub next: i64,
    pub interval: i64,
    pub daily: String,
    pub enabled: bool,
    pub cancelled: i64,
    pub last: i64,
    pub request_id: String,
}
#[derive(Serialize, Deserialize)]
pub struct Report {
    #[serde(default)]
    pub dispatch_ids: Vec<String>,
    pub room: String,
    pub turn: String,
    pub status: String,
    pub text: String,
}
#[derive(Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct State {
    pub reports: Vec<Report>,
    pub selected: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub debug_selected: String,
    pub rooms: BTreeMap<String, Room>,
    pub jobs: BTreeMap<String, Task>,
    pub timers: BTreeMap<String, Timer>,
    #[serde(default)]
    pub monitors: BTreeMap<String, crate::monitor::Monitor>,
    pub outbox: Vec<Delivery>,
}
impl State {
    pub(crate) fn restore_libraries(&mut self) {
        // Previously an imported run only carried a note. Its grouping used
        // to change on pin/send, so neither of those flags is a type marker.
        let roots: BTreeSet<_> = self
            .rooms
            .values()
            .filter(|r| r.parent.is_empty() && r.is_debug())
            .map(|r| r.id.clone())
            .collect();
        let inherited: Vec<_> = self
            .rooms
            .keys()
            .filter(|id| roots.contains(&self.owner(id)))
            .cloned()
            .collect();
        for id in inherited {
            self.rooms.get_mut(&id).unwrap().session_kind = SessionKind::Debug;
        }
        if roots.contains(&self.selected) {
            self.debug_selected = self.selected.clone();
        }
        if !roots.contains(&self.debug_selected) {
            self.debug_selected.clear();
        }
        if self
            .rooms
            .get(&self.selected)
            .is_some_and(|r| r.parent.is_empty() && !r.is_debug())
        {
            return;
        }
        if let Some(r) = self
            .rooms
            .values()
            .filter(|r| r.parent.is_empty() && !r.is_debug())
            .max_by_key(|r| r.at)
        {
            self.selected = r.id.clone();
        } else {
            let r = Room::new("codex", &home().to_string_lossy(), Settings::default());
            self.selected = r.id.clone();
            self.rooms.insert(r.id.clone(), r);
        }
    }
    pub fn room(&self, id: &str) -> Res<&Room> {
        self.rooms.get(id).ok_or_else(|| "会话不存在".into())
    }
    pub fn owner(&self, id: &str) -> String {
        let mut id = id.to_owned();
        while let Some(r) = self.rooms.get(&id).filter(|r| !r.parent.is_empty()) {
            id = r.parent.clone()
        }
        id
    }
    pub fn depth(&self, id: &str) -> usize {
        let mut id = id.to_owned();
        let mut depth = 0;
        while let Some(r) = self.rooms.get(&id).filter(|r| !r.parent.is_empty()) {
            depth += 1;
            id = r.parent.clone()
        }
        depth
    }
    pub fn locate(&self, source: &str, thread: &str) -> Option<String> {
        if thread.is_empty() {
            return None;
        }
        self.rooms
            .values()
            .find(|r| r.source == source && r.thread == thread)
            .map(|r| r.id.clone())
    }
    // The scoped Terra ID is authoritative. Older dynamic tools only expose
    // session_id, so accept a Terra ID there too, without ever changing its meaning
    // on output. A shared provider Session ID is not enough to pick a native agent.
    pub(crate) fn resolve_child(&self, owner: &str, args: &V) -> Option<String> {
        let local = st(args, "terra_id").trim();
        let remote = st(args, "session_id").trim();
        let eligible = |r: &Room| {
            r.parent == owner
                && (!r.external
                    || r.cli_observed
                    || r.watch
                    || r.watch_initialized
                    || r.provider_managed()
                    || !r.thread.is_empty()
                        && matches!(r.state.as_str(), "done" | "failed" | "interrupted"))
        };
        if !local.is_empty() {
            let r = self.rooms.get(local)?;
            return (eligible(r)
                && (remote.is_empty() || r.session == remote || r.thread == remote))
                .then(|| r.id.clone());
        }
        if remote.is_empty() {
            return None;
        }
        if let Some(r) = self.rooms.get(remote) {
            return eligible(r).then(|| r.id.clone());
        }
        let mut matches = self
            .rooms
            .values()
            .filter(|r| eligible(r) && r.thread == remote);
        if let Some(r) = matches.next() {
            return matches.next().is_none().then(|| r.id.clone());
        }
        if self
            .rooms
            .get(owner)
            .is_some_and(|r| r.session == remote || r.thread == remote)
        {
            return None;
        }
        let mut matches = self
            .rooms
            .values()
            .filter(|r| eligible(r) && r.session == remote);
        let r = matches.next()?;
        matches.next().is_none().then(|| r.id.clone())
    }
}
#[derive(Default, Clone)]
pub struct Profile {
    pub mode: String,
    pub detail: String,
    pub defaults: Settings,
    pub workspace_defaults: BTreeMap<String, Settings>,
    pub wanted_config: BTreeSet<String>,
    pub models: V,
    pub weekly: V,
    pub quota_error: String,
    pub login: String,
    pub last_refresh: i64,
    pub skill_ready: Option<bool>,
    pub approvals: String,
    pub sandbox: String,
}
impl Profile {
    pub fn snapshot(&self, cwd: &str) -> V {
        json!({"mode":self.mode,"detail":self.detail,"defaults":self.workspace_defaults.get(cwd).unwrap_or(&self.defaults),"models":self.models,"weekly":self.weekly,"quotaError":self.quota_error,"login":self.login,"lastRefresh":self.last_refresh,"approvals":self.approvals,"sandbox":self.sandbox,"skillReady":self.skill_ready})
    }
}
