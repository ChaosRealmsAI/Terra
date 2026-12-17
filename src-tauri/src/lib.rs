mod ai;
mod events;
mod invocation;
mod journal;
mod library;
mod monitor;
mod native_agent;
mod notifications;
mod observed;
mod phone;
mod registry;
mod requests;
mod rpc;
mod session;
mod specs;
mod state;
mod store;
mod tasks;
mod ui;
mod windows;
mod wire;
pub use ai::SOURCES as AI_SOURCES;
use serde_json::{json, Value as V};
use state::*;
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, SyncSender},
    thread,
    time::{Duration, Instant},
};
use store::Store;
pub use windows::PROVIDERS as WINDOWS_AI_SOURCES;
pub use wire::Launch;
use wire::Link;

enum Input {
    Ui(V, Sender<Res<V>>),
    Wire(String, u64, V),
    Gone(String, u64, String),
    Quit(Sender<()>),
}
#[derive(Clone)]
pub struct Service {
    tx: SyncSender<Input>,
}
impl Service {
    pub fn open(
        base: PathBuf,
        launches: HashMap<String, Launch>,
        notify: impl Fn(V) + Send + 'static,
    ) -> Res<Self> {
        let (store, state) = Store::open(&base)?;
        let (tx, rx) = mpsc::sync_channel(256);
        let mut app = Core::new(store, state, tx.clone(), launches, Box::new(notify));
        app.recover()?;
        thread::Builder::new()
            .name("terra-core".into())
            .spawn(move || app.run(rx))
            .map_err(strerr)?;
        Ok(Self { tx })
    }
    pub fn call(&self, action: V) -> Res<V> {
        let (tx, rx) = mpsc::channel();
        self.tx
            .send(Input::Ui(action, tx))
            .map_err(|_| "Terra 服务已停止")?;
        rx.recv_timeout(Duration::from_secs(20))
            .map_err(|_| "本地服务没有响应，请检查磁盘空间")?
    }
    pub fn close(&self) {
        let (tx, rx) = mpsc::channel();
        if self.tx.send(Input::Quit(tx)).is_ok() {
            let _ = rx.recv_timeout(Duration::from_secs(4));
        }
    }
}
#[derive(Clone, Debug)]
enum Op {
    Init,
    SkillRoots,
    SkillList,
    Account,
    Models,
    Config(String),
    Quota,
    Thread(String, bool),
    Send(String, bool),
    Interrupt(String),
    Command(String),
    CliAi(String, String, bool),
    Image(String, String),
    History(String, u32, Option<String>),
    Find(String),
    NativeInfo(String),
    WindowsFile(String, u64),
    WindowsPath(String),
    Detach(String),
    StopCommand(String),
    Monitor(String),
    StopMonitor(String),
}
struct Flight {
    op: Op,
    source: String,
    at: i64,
}
struct Ask {
    source: String,
    rid: V,
    room: String,
    method: String,
    params: V,
}
struct Core {
    store: Store,
    s: State,
    tx: SyncSender<Input>,
    launches: HashMap<String, Launch>,
    emit: Box<dyn Fn(V) + Send>,
    dirty: bool,
    catalog: u64,
    debug_open: bool,
    notice: bool,
    profiles: HashMap<String, Profile>,
    links: HashMap<String, Link>,
    pending: HashMap<u64, Flight>,
    seq: u64,
    buffered: Vec<(String, V)>,
    loaded: HashSet<String>,
    opening: HashSet<String>,
    waiting: HashMap<String, Ask>,
    fragments: HashMap<(String, String), Message>,
    journals: journal::Readers,
    remote: windows::RemoteFiles,
    last_stream: Instant,
    last_active: HashMap<String, i64>,
    quota_wanted: HashSet<String>,
    retry_after: HashMap<String, i64>,
    streams: HashMap<String, monitor::Stream>,
    failures: Vec<String>,
    removed_files: Vec<PathBuf>,
    output: HashMap<String, Vec<u8>>,
}
impl Core {
    fn new(
        store: Store,
        s: State,
        tx: SyncSender<Input>,
        launches: HashMap<String, Launch>,
        emit: Box<dyn Fn(V) + Send>,
    ) -> Self {
        Self {
            store,
            s,
            tx,
            launches,
            emit,
            dirty: false,
            catalog: 1,
            debug_open: false,
            notice: false,
            profiles: HashMap::new(),
            links: HashMap::new(),
            pending: HashMap::new(),
            seq: 10,
            buffered: vec![],
            loaded: HashSet::new(),
            opening: HashSet::new(),
            waiting: HashMap::new(),
            fragments: HashMap::new(),
            journals: journal::Readers::default(),
            remote: windows::RemoteFiles::default(),
            last_stream: Instant::now(),
            last_active: HashMap::new(),
            quota_wanted: HashSet::new(),
            retry_after: HashMap::new(),
            streams: HashMap::new(),
            failures: vec![],
            removed_files: vec![],
            output: HashMap::new(),
        }
    }
    fn run(&mut self, rx: Receiver<Input>) {
        let mut tick = Instant::now();
        loop {
            let timeout = self.journals.next_wait(if self.fragments.is_empty() {
                Duration::from_millis(700)
            } else {
                Duration::from_millis(46)
            });
            let msg = match rx.recv_timeout(timeout) {
                Ok(v) => Some(v),
                Err(RecvTimeoutError::Timeout) => None,
                Err(_) => break,
            };
            if let Err(e) = self.store.begin() {
                self.failures.push(e);
                break;
            }
            let mut ui = None;
            let mut quit = None;
            match msg {
                Some(Input::Ui(action, reply)) => ui = Some((reply, self.action(&action))),
                Some(Input::Wire(src, epoch, v)) => {
                    if let Some(link) = self.links.get_mut(&src).filter(|l| l.epoch == epoch) {
                        link.last = now();
                        if let Err(e) = self.wire_message(&src, v) {
                            self.error_profile(&src, &e)
                        }
                    }
                }
                Some(Input::Gone(src, epoch, e)) => {
                    if self.links.get(&src).is_some_and(|l| l.epoch == epoch) {
                        self.disconnected(&src, &e)
                    }
                }
                Some(Input::Quit(tx)) => quit = Some(tx),
                None => {}
            }
            if quit.is_none() {
                self.read_journals();
            }
            if tick.elapsed() >= Duration::from_millis(500) && quit.is_none() {
                self.tick();
                tick = Instant::now();
            }
            if self.last_stream.elapsed().as_millis() >= 55 || quit.is_some() {
                self.flush_streams()
            }
            if quit.is_none() {
                self.flush_reports();
                self.pump()
            }
            if !self.failures.is_empty() {
                break;
            }
            if let Err(e) = self.store.finish(&self.s, self.dirty) {
                self.failures.push(e);
                break;
            }
            self.dirty = false;
            for file in self.removed_files.drain(..) {
                let _ = std::fs::remove_file(file);
            }
            // A committed outbox row always precedes the actual write to the server.
            for (src, v) in std::mem::take(&mut self.buffered) {
                if let Some(l) = self.links.get_mut(&src) {
                    l.last = now();
                    if l.writer.try_send(v).is_err() {
                        self.disconnected(&src, "CLI 通道繁忙或已断开");
                    }
                }
            }
            if self.notice {
                (self.emit)(json!({"kind":"changed"}));
                self.notice = false
            }
            if let Some((reply, result)) = ui {
                let _ = reply.send(result);
            }
            if let Some(tx) = quit {
                self.stop_all();
                let _ = tx.send(());
                return;
            }
        }
        if let Some(error) = self.failures.first() {
            (self.emit)(json!({"kind":"fatal","message":format!("本地数据库不可用 · {error}")}))
        }
        self.stop_all();
    }
    fn stop_all(&mut self) {
        let waits: Vec<_> = self
            .links
            .drain()
            .map(|(_, l)| thread::spawn(move || l.stop()))
            .collect();
        for h in waits {
            let _ = h.join();
        }
    }
    fn changed(&mut self) {
        self.catalog = self.catalog.wrapping_add(1);
        self.dirty = true;
        self.notice = true;
    }
    fn put(&mut self, m: &Message) {
        if let Err(e) = self.store.put(m) {
            self.failures.push(e)
        }
        self.notice = true;
    }
    fn event(
        &mut self,
        room: &str,
        kind: &str,
        title: impl Into<String>,
        detail: impl Into<String>,
        link: &str,
    ) {
        let mut msg = Message::event(room, kind, title);
        if matches!(
            kind,
            "dispatch" | "schedule" | "monitorStart" | "monitorEnd"
        ) && !link.is_empty()
        {
            msg.dispatch_id = link.to_string();
        }
        msg.detail = detail.into();
        msg.link = link.to_string();
        self.put(&msg);
        self.touch(room);
    }
    fn touch(&mut self, id: &str) {
        let root = self.s.owner(id);
        let t = now();
        let unseen = self.desktop_selected() != root;
        if let Some(r) = self.s.rooms.get_mut(id) {
            r.at = t;
            r.unread = unseen;
        }
        if let Some(r) = self.s.rooms.get_mut(&root) {
            r.at = t;
            r.unread = unseen;
        }
        self.changed();
    }
    fn flush_streams(&mut self) {
        self.last_stream = Instant::now();
        if !self.fragments.is_empty() {
            for msg in std::mem::take(&mut self.fragments).into_values() {
                self.put(&msg)
            }
        }
    }
    fn recover(&mut self) -> Res<()> {
        self.store.begin()?;
        self.s.restore_libraries();
        // Read any bytes that made it to disk after the last transaction.
        // Registered external processes can keep working while Terra is shut.
        for room in self.s.rooms.values().filter(|r| {
            r.journal.is_some()
                && (r.watch
                    || !r.active.is_empty()
                    || r.state == "waiting"
                    || r.provider_managed() && r.state == "running")
        }) {
            if room.watch {
                self.journals.wake(&room.id);
            } else {
                self.journals
                    .drain(&room.id, "上次退出时这轮未结束。可继续在原会话发消息。");
            }
        }
        self.read_journals();
        let rooms: Vec<_> = self
            .s
            .rooms
            .values()
            .filter(|r| {
                !r.watch
                    && r.journal.is_none()
                    && (!r.active.is_empty()
                        || r.state == "waiting"
                        || r.provider_managed() && r.state == "running")
            })
            .map(|r| r.id.clone())
            .collect();
        for id in rooms {
            let room = &self.s.rooms[&id];
            if room.external && room.cli_observed && !room.active.is_empty() {
                let task = room.last_dispatch.clone();
                self.finish_cli_ai(
                    &id,
                    &task,
                    None,
                    "",
                    "Terra 上次退出，未重新执行该 AI 命令。",
                    false,
                );
            } else {
                self.mark_interrupted(&id, "上次退出时这轮未结束。可继续在原会话发消息。");
            }
        }
        let uncertain: Vec<_> = self
            .s
            .outbox
            .iter()
            .filter(|d| d.stage == "sending")
            .map(|d| d.id.clone())
            .collect();
        for d in uncertain {
            self.fail_send(&d, "上次退出前未确认送达，请检查后再重发。", true)
        }
        self.recover_monitors();
        self.flush_reports();
        let interrupted: Vec<_> = self
            .s
            .jobs
            .values()
            .filter(|j| j.state == "running")
            .map(|j| j.id.clone())
            .collect();
        for id in interrupted {
            self.finish_job(&id, None, "Terra 上次退出，进程已中断，未重新执行。")
        }
        if let Some(e) = self.failures.first() {
            return Err(e.clone());
        }
        self.store.finish(&self.s, true)?;
        self.dirty = false;
        self.notice = false;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
