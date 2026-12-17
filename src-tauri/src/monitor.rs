//! Continuous CLI streams and periodic state checks. Each monitor belongs to the
//! exact dispatching room (also for nested agents), independent of the visible UI.
use crate::specs::needed;
use crate::*;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
const LINE_BYTES: usize = 16 * 1024;
const BATCH_BYTES: usize = 8000;
const MAX_LINES: usize = 32;

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Monitor {
    pub id: String,
    pub room: String,
    pub title: String,
    pub state: String,
    pub command: Vec<String>,
    pub cwd: String,
    pub prompt: String,
    pub started: i64,
    pub ended: i64,
    pub deadline: i64,
    pub interval: i64,
    pub next: i64,
    pub last: i64,
    pub contains: String,
    pub include_stderr: bool,
    pub changes_only: bool,
    pub emit_initial: bool,
    pub events: u64,
    pub batches: u64,
    pub exit: Option<i64>,
    pub reason: String,
    pub request_id: String,
    pub recent: VecDeque<Entry>,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Entry {
    at: i64,
    text: String,
    n: u64,
}
impl Monitor {
    pub fn live(&self) -> bool {
        matches!(self.state.as_str(), "running" | "stopping")
    }
    pub fn card(&self) -> V {
        json!({"id":self.id,"room":self.room,"title":self.title,"state":self.state,"started":self.started,"ended":self.ended,
   "deadline":self.deadline,"interval":self.interval,"events":self.events,"batches":self.batches,"last":self.last})
    }
    fn create(r: &Room, a: &V, call: &str) -> Res<Self> {
        let shell = st(a, "command").trim();
        let command: Vec<String> = match (shell.is_empty(), a["argv"].is_null()) {
            (true, false) => serde_json::from_value(a["argv"].clone())
                .map_err(|_| "argv 需要是非空字符串数组")?,
            (false, true) => vec!["/bin/zsh".into(), "-c".into(), shell.into()],
            _ => return Err("请提供 argv 或 command 其中一个".into()),
        };
        if command.is_empty()
            || command[0].is_empty()
            || command.iter().any(|s| s.contains('\0'))
            || command.iter().map(String::len).sum::<usize>() > 128 * 1024
        {
            return Err("监控命令无效或过长".into());
        }
        let duration = |key: &str| -> Res<i64> {
            if a[key].is_null() {
                return Ok(0);
            }
            a[key]
                .as_i64()
                .filter(|n| *n > 0 && *n <= 315_360_000)
                .map(|s| s * 1000)
                .ok_or_else(|| format!("{key} 需要正整数秒"))
        };
        let started = now();
        let timeout = duration("timeout_seconds")?;
        let interval = duration("interval_seconds")?;
        Ok(Self {
            id: uid(),
            room: r.id.clone(),
            title: brief(needed(a, "title")?, 72),
            command,
            state: "running".into(),
            started,
            request_id: call.into(),
            cwd: r.task_dir(st(a, "cwd"))?,
            prompt: brief(st(a, "prompt"), 2000),
            deadline: if timeout == 0 { 0 } else { started + timeout },
            interval,
            contains: brief(st(a, "contains"), 300),
            include_stderr: a["include_stderr"].as_bool().unwrap_or(true),
            changes_only: a["changes_only"].as_bool().unwrap_or(false),
            emit_initial: a["emit_initial"] == true,
            ..Self::default()
        })
    }
}
#[derive(Default)]
struct Lines {
    bytes: Vec<u8>,
    cut: bool,
}
impl Lines {
    fn push(&mut self, data: &[u8], flush: bool, mut emit: impl FnMut(String)) {
        for part in data.split_inclusive(|b| *b == b'\n') {
            let end = part.last() == Some(&b'\n');
            let text = if end { &part[..part.len() - 1] } else { part };
            let keep = LINE_BYTES.saturating_sub(self.bytes.len()).min(text.len());
            self.bytes.extend_from_slice(&text[..keep]);
            self.cut |= keep < text.len();
            if end {
                self.send(&mut emit)
            }
        }
        if flush && !self.bytes.is_empty() {
            self.send(&mut emit)
        }
    }
    fn send(&mut self, emit: &mut impl FnMut(String)) {
        let mut text = String::from_utf8_lossy(&self.bytes)
            .trim_end_matches('\r')
            .to_string();
        if self.cut {
            text.push('…')
        }
        self.bytes.clear();
        self.cut = false;
        if !text.trim().is_empty() {
            emit(text)
        }
    }
}
#[derive(Default)]
pub(super) struct Stream {
    lines: [Lines; 2],
    batch: VecDeque<String>,
    bytes: usize,
    count: u64,
    after: i64,
    last_send: i64,
    last_line: Option<String>,
    sample: String,
    previous: Option<String>,
}
impl Stream {
    fn record(&mut self, text: String, t: i64) {
        if self.count == 0 {
            // A warm stream is coalesced to avoid spawning a model turn per log line.
            self.after = (t + 300).max(self.last_send + 2500);
        }
        self.count += 1;
        let text = brief(&text, 1700);
        self.bytes += text.len();
        self.batch.push_back(text);
        while self.batch.len() > MAX_LINES || self.bytes > BATCH_BYTES && self.batch.len() > 1 {
            self.bytes -= self.batch.pop_front().unwrap().len();
        }
    }
    fn consume(&mut self, mon: &Monitor, err: bool, bytes: &[u8], flush: bool) {
        if err && !mon.include_stderr {
            return;
        }
        let mut lines = std::mem::take(&mut self.lines[err as usize]);
        let filter = mon.contains.to_lowercase();
        let t = now();
        lines.push(bytes, flush, |s| {
            if !filter.is_empty() && !s.to_lowercase().contains(&filter) {
                return;
            }
            let line = if err { format!("[stderr] {s}") } else { s };
            if mon.interval > 0 {
                if self.sample.len() < LINE_BYTES {
                    if !self.sample.is_empty() {
                        self.sample.push('\n')
                    }
                    self.sample.push_str(&line);
                }
            } else {
                if mon.changes_only {
                    if self.last_line.as_deref() == Some(&line) {
                        return;
                    }
                    self.last_line = Some(line.clone());
                }
                self.record(line, t)
            }
        });
        self.lines[err as usize] = lines;
    }
    fn end_sample(&mut self, m: &Monitor, exit: i64, t: i64) {
        let text = format!("退出码 {exit}\n{}", std::mem::take(&mut self.sample));
        if self.previous.as_ref().is_some_and(|x| x != &text)
            || self.previous.is_none() && m.emit_initial
        {
            self.record(text.clone(), t)
        }
        self.previous = Some(text)
    }
    fn drain(&mut self, t: i64) -> Option<(u64, String)> {
        if self.count == 0 {
            return None;
        }
        let count = std::mem::take(&mut self.count);
        let skipped = count - self.batch.len() as u64;
        let mut body = if skipped == 0 {
            String::new()
        } else {
            format!(
                "短时间内共 {count} 条，仅保留最后 {} 条\n",
                self.batch.len()
            )
        };
        body.push_str(&self.batch.drain(..).collect::<Vec<_>>().join("\n"));
        self.bytes = 0;
        self.last_send = t;
        self.after = 0;
        Some((count, body))
    }
}
impl Core {
    pub(crate) fn monitor_tool(&mut self, r: &Room, a: &V, call: &str) -> Res<V> {
        match st(a, "action") {
            "list" => Ok(self.task_page(&r.id, a, true)),
            "stop" => {
                let id = needed(a, "monitor_id")?;
                self.stop_monitor(&r.id, id, "调度者已停止")?;
                Ok(json!({"monitor_id":id,"task_id":id,"status":self.s.monitors[id].state}))
            }
            "start" => {
                let m = Monitor::create(r, a, call)?;
                let id = m.id.clone();
                let title = m.title.clone();
                let mode = if m.interval > 0 {
                    format!("每 {} 秒检查一次，变化时通知", m.interval / 1000)
                } else {
                    "持续监听命令输出".into()
                };
                self.s.monitors.insert(id.clone(), m);
                self.streams.insert(id.clone(), Stream::default());
                self.run_monitor(&id);
                self.event(
                    &r.id,
                    "monitorStart",
                    format!("已启动监控 · {title}"),
                    mode,
                    &id,
                );
                Ok(
                    json!({"dispatch_id":id,"task_id":id,"owner_terra_id":r.id,"type":"monitor","monitor_id":id,"status":"running","delivery":"Terra will inject changes and termination into this exact session. Return immediately and end your turn. No need to wait or poll."}),
                )
            }
            _ => Err("action 只能是 start、list 或 stop".into()),
        }
    }
    fn run_monitor(&mut self, id: &str) {
        let Some(m) = self.s.monitors.get_mut(id).filter(|m| m.state == "running") else {
            return;
        };
        m.next = 0;
        let src = self.s.rooms[&m.room].source.clone();
        let params = json!({"command":m.command,"cwd":m.cwd,"processId":m.id,"streamStdoutStderr":true,
   "disableOutputCap":true,"disableTimeout":true});
        self.rpc(&src, Op::Monitor(id.into()), "command/exec", params)
    }
    pub(crate) fn monitor_bytes(&mut self, id: &str, err: bool, data: &[u8]) {
        if let (Some(m), Some(stream)) = (self.s.monitors.get(id), self.streams.get_mut(id)) {
            if m.state == "running" {
                stream.consume(m, err, data, false)
            }
        }
    }
    fn flush_monitor(&mut self, id: &str, ending: &str, deliver: bool) -> bool {
        let t = now();
        let Some((count, body)) = self.streams.get_mut(id).and_then(|s| s.drain(t)) else {
            return false;
        };
        let m = self.s.monitors.get_mut(id).unwrap();
        m.events += count;
        m.batches += 1;
        m.last = t;
        m.recent.push_back(Entry {
            at: t,
            n: count,
            text: body.clone(),
        });
        while m.recent.len() > 18 {
            m.recent.pop_front();
        }
        let room = m.room.clone();
        let label = if count > 1 {
            format!("{} · {count} 条变化", m.title)
        } else {
            format!("{} · 监控事件", m.title)
        };
        let payload = json!({"type":"monitor","monitor_id":id,"title":m.title,"count":count,"status":m.state,
            "end_reason":ending,"requested_response":brief(&m.prompt,500)});
        if deliver {
            self.inject(&room, "monitor", &label, &body, id, payload)
        } else {
            self.event(&room, "monitor", label, body, id)
        }
        true
    }
    pub(crate) fn monitor_tick(&mut self, t: i64) {
        let live: Vec<_> = self
            .s
            .monitors
            .values()
            .filter(|m| m.state == "running")
            .map(|m| m.id.clone())
            .collect();
        for id in live {
            let m = &self.s.monitors[&id];
            let room = m.room.clone();
            let src = self.s.rooms[&room].source.clone();
            if m.deadline > 0 && m.deadline <= t {
                let _ = self.stop_monitor(&room, &id, "已到监控截止时间");
                continue;
            }
            let run = m.next > 0 && m.next <= t;
            if self
                .streams
                .get(&id)
                .is_some_and(|s| s.after > 0 && s.after <= t)
            {
                self.flush_monitor(&id, "", true);
            }
            if run {
                if self.ready(&src) {
                    self.run_monitor(&id)
                } else if let Err(e) = self.start(&src) {
                    self.monitor_done(&id, None, "", &e)
                }
            }
        }
    }
}

impl Core {
    pub(crate) fn monitor_done(&mut self, id: &str, exit: Option<i64>, out: &str, err: &str) {
        let t = now();
        let Some(m) = self.s.monitors.get_mut(id).filter(|m| m.live()) else {
            return;
        };
        let stopping = m.state == "stopping";
        let expired = stopping && m.reason == "已到监控截止时间";
        m.exit = exit;
        if let Some(stream) = self.streams.get_mut(id) {
            if !stopping {
                stream.consume(m, false, out.as_bytes(), true);
                if exit.is_some() {
                    stream.consume(m, true, err.as_bytes(), true)
                }
                if m.interval > 0 {
                    if let Some(code) = exit {
                        stream.end_sample(m, code, t);
                        m.next = t + m.interval;
                        return;
                    }
                }
            }
        }
        m.ended = t;
        m.next = 0;
        m.state = if stopping {
            "stopped"
        } else if exit == Some(0) {
            "done"
        } else {
            "failed"
        }
        .into();
        if !stopping {
            m.reason = if let Some(code) = exit {
                format!("命令退出码 {code}")
            } else {
                brief(err, 800)
            };
        }
        let reason = m.reason.clone();
        let state = m.state.clone();
        let room = m.room.clone();
        let title = format!(
            "{} · {}",
            m.title,
            if expired {
                "监控已到期"
            } else if stopping {
                "监控已停止"
            } else if state == "done" {
                "监控已结束"
            } else {
                "监控异常"
            }
        );
        let flushed = self.flush_monitor(id, &reason, !stopping || expired);
        self.streams.remove(id);
        let kind = if state == "failed" {
            "failure"
        } else {
            "monitorEnd"
        };
        if flushed || stopping && !expired {
            self.event(&room, kind, title, reason, id)
        } else {
            let payload = json!({"type":"monitor","monitor_id":id,"title":title,"status":state});
            self.inject(&room, kind, &title, &reason, id, payload)
        }
    }
    pub(crate) fn stop_monitor(&mut self, room: &str, id: &str, reason: &str) -> Res<()> {
        let m = self
            .s
            .monitors
            .get_mut(id)
            .filter(|m| m.room == room)
            .ok_or("找不到当前会话的监控")?;
        if m.state != "running" {
            return Ok(());
        }
        m.state = "stopping".into();
        m.reason = reason.into();
        let src = self.s.rooms[room].source.clone();
        if self
            .pending
            .values()
            .any(|f| matches!(&f.op,Op::Monitor(mid) if mid==id))
            && self.ready(&src)
        {
            self.rpc(
                &src,
                Op::StopMonitor(id.into()),
                "command/exec/terminate",
                json!({"processId":id}),
            );
            self.changed();
        } else {
            self.monitor_done(id, None, "", "")
        }
        Ok(())
    }
    pub(crate) fn stop_monitor_error(&mut self, id: &str, e: &str) {
        let Some(m) = self
            .s
            .monitors
            .get_mut(id)
            .filter(|m| m.state == "stopping")
        else {
            return;
        };
        m.state = "running".into();
        m.reason.clear();
        m.deadline = 0;
        let room = m.room.clone();
        self.event(&room, "error", "未能停止监控", e, id)
    }
    pub(crate) fn recover_monitors(&mut self) {
        let mut old = Vec::new();
        for m in self.s.monitors.values_mut().filter(|m| m.live()) {
            m.state = "interrupted".into();
            m.ended = now();
            m.reason = "上次退出应用时已停止，未自动重新执行命令。".into();
            old.push((
                m.id.clone(),
                m.room.clone(),
                m.title.clone(),
                m.reason.clone(),
            ));
        }
        for (id, room, title, reason) in old {
            self.event(
                &room,
                "monitorEnd",
                format!("{title} · 监控已停止"),
                reason,
                &id,
            )
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn split_utf8_crlf_filter_and_eof() {
        let mut s = Stream::default();
        let m = Monitor {
            contains: "错误".into(),
            include_stderr: true,
            changes_only: true,
            ..Default::default()
        };
        let text = "段落\n错误1\r\n错误1\n错误2".as_bytes();
        for byte in text {
            s.consume(&m, false, &[*byte], false)
        }
        s.consume(&m, false, &[], true);
        s.consume(&m, true, "错误3\n".as_bytes(), false);
        assert_eq!(
            s.drain(10000),
            Some((3, "错误1\n错误2\n[stderr] 错误3".into()))
        );
    }
    #[test]
    fn first_snapshot_is_a_baseline() {
        let mut s = Stream::default();
        let m = Monitor {
            interval: 1000,
            ..Default::default()
        };
        for line in ["a", "a", "b"] {
            s.consume(&m, false, line.as_bytes(), true);
            s.end_sample(&m, 0, 10)
        }
        assert_eq!(s.drain(20), Some((1, "退出码 0\nb".into())))
    }
    #[test]
    fn bounded_burst() {
        let mut s = Stream::default();
        for i in 0..12000 {
            s.record(i.to_string(), 1)
        }
        assert_eq!(s.batch.len(), MAX_LINES);
        let (n, msg) = s.drain(5).unwrap();
        assert_eq!(n, 12000);
        assert!(msg.ends_with("11999"));
        assert!(msg.len() < BATCH_BYTES)
    }
}
