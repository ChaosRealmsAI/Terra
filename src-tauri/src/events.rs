use crate::*;
use base64::{engine::general_purpose::STANDARD, Engine as _};

fn item_id(turn: &str, item: &str) -> String {
    format!("cli:{turn}:{item}")
}
fn lines(v: &V) -> String {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| item.as_str().or_else(|| item["text"].as_str()))
        .collect::<Vec<_>>()
        .join("\n")
}
fn marker(s: &str) -> &str {
    match s {
        "completed" | "shutdown" => "done",
        "inProgress" | "running" | "pendingInit" => "running",
        "interrupted" | "cancelled" | "canceled" => "interrupted",
        "declined" | "failed" | "errored" | "notFound" => "failed",
        _ => "done",
    }
}
fn error_msg(v: &V) -> String {
    let s = v
        .as_str()
        .or_else(|| v["message"].as_str())
        .unwrap_or("本轮执行失败");
    brief(s, 2400)
}
impl Core {
    // A turn can remain open indefinitely to accept follow-ups. Its ID
    // controls Stop/Steer, never the duration of the typing indicator.
    pub(crate) fn note_progress(&mut self, id: &str, turn: &str, active: bool) {
        let Some(room) = self.s.rooms.get_mut(id) else {
            return;
        };
        if turn.is_empty() || turn != room.active || room.state != "running" {
            return;
        }
        if room.compacting.is_some() {
            return;
        }
        let before = room.activity_until != 0;
        room.activity_until = if active {
            now() + ACTIVITY_WINDOW_MS
        } else {
            0
        };
        if before != active {
            self.catalog = self.catalog.wrapping_add(1);
            self.notice = true;
        }
    }

    // Consume typed lifecycle events before the journal gate. A turn may
    // compact more than once. Deltas, playback and other turns cannot end it.
    pub(crate) fn compaction(&mut self, id: &str, turn: &str, item: &str, start: bool) {
        let Some(room) = self.s.rooms.get_mut(id) else {
            return;
        };
        if turn.is_empty() || room.active != turn || room.state != "running" {
            return;
        }
        // The journal can repeat an RPC event or contain only the completion.
        // The durable item ID prevents a replay from relighting the indicator.
        if !item.is_empty() && self.store.get(id, &item_id(turn, item)).is_some() {
            return;
        }
        if start {
            if item.is_empty() || room.compacting.as_ref().is_some_and(|(_, old)| old == item) {
                return;
            }
            room.compacting = Some((turn.into(), item.into()));
            room.activity_until = 0;
        } else {
            let current = match room.compacting.as_ref() {
                Some((active, current))
                    if active == turn && (item.is_empty() || current == item) =>
                {
                    current.as_str()
                }
                None if !item.is_empty() => item,
                _ => return,
            };
            let mut receipt = Message::event(id, "info", "上下文已压缩");
            receipt.id = item_id(turn, current);
            receipt.turn = turn.into();
            receipt.status = "done".into();
            if room.compacting.take().is_some() {
                room.activity_until = 0;
            }
            self.put(&receipt);
        }
        self.catalog = self.catalog.wrapping_add(1);
        self.notice = true;
    }

    pub(crate) fn expire_progress(&mut self, at: i64) {
        let mut changed = false;
        for room in self.s.rooms.values_mut() {
            if room.activity_until != 0 && room.activity_until <= at {
                room.activity_until = 0;
                changed = true;
            }
        }
        if changed {
            self.catalog = self.catalog.wrapping_add(1);
            self.notice = true;
        }
    }

    pub(crate) fn notification(&mut self, src: &str, method: &str, p: &V) {
        if method == "command/exec/outputDelta" {
            let id = st(p, "processId");
            if self
                .s
                .monitors
                .get(id)
                .is_some_and(|m| m.live() && self.s.rooms[&m.room].source == src)
            {
                if let Ok(bytes) = STANDARD.decode(st(p, "deltaBase64")) {
                    self.monitor_bytes(id, st(p, "stream") == "stderr", &bytes)
                }
                return;
            }
            if !self.s.jobs.get(id).is_some_and(|j| {
                j.state == "running" && self.s.rooms.get(&j.room).is_some_and(|r| r.source == src)
            }) {
                return;
            }
            if let Ok(bytes) = STANDARD.decode(st(p, "deltaBase64")) {
                let out = self.output.entry(id.into()).or_default();
                out.extend_from_slice(&bytes);
                if out.len() > 65536 {
                    out.drain(..out.len() - 38000);
                }
            }
            return;
        }
        let thread = st(p, "threadId");
        let Some(room) = self.s.locate(src, thread) else {
            return;
        };
        let sid = &room;
        self.last_active.insert(room.clone(), now());
        let turn = st(p, "turnId");
        if matches!(method, "item/started" | "item/completed")
            && st(&p["item"], "type") == "contextCompaction"
        {
            self.compaction(sid, turn, st(&p["item"], "id"), method == "item/started");
            return;
        }
        match method {
            "thread/compacted" => self.compaction(sid, turn, "", false),
            "thread/closed" | "error" if p["willRetry"] != true => {
                let r = self.s.rooms.get_mut(sid).unwrap();
                if (turn.is_empty() || r.active == turn) && r.compacting.take().is_some() {
                    r.activity_until = 0;
                    self.catalog = self.catalog.wrapping_add(1);
                    self.notice = true;
                }
            }
            "item/started"
            | "item/agentMessage/delta"
            | "item/plan/delta"
            | "item/commandExecution/outputDelta"
            | "item/reasoning/summaryTextDelta"
            | "item/reasoning/textDelta"
            | "turn/plan/updated" => self.note_progress(sid, turn, true),
            "turn/completed" => self.note_progress(sid, st(&p["turn"], "id"), false),
            _ => {}
        }
        // JSON-RPC handles control and tool calls. Completed conversation items
        // come exclusively from the verified local transcript for these rooms.
        if self.s.rooms[sid].journal.is_some()
            && !matches!(method, "thread/closed" | "error" | "model/rerouted")
        {
            if method == "turn/completed" {
                self.journals.terminal_hint(sid, st(&p["turn"], "id"));
            }
            return;
        }
        match method {
            "turn/started" => self.turn_started(sid, st(&p["turn"], "id")),
            "turn/completed" => self.turn_completed(sid, &p["turn"]),
            "item/started" | "item/completed" => {
                self.item(sid, turn, &p["item"], method == "item/completed", false)
            }
            "item/agentMessage/delta" | "item/plan/delta" | "item/commandExecution/outputDelta" => {
                let id = item_id(turn, st(p, "itemId"));
                let shell = method.contains("commandExecution");
                // Ordinary shell output belongs only to the child's detailed log.
                // Background process output has its own command/exec route above.
                if shell && self.s.rooms[sid].parent.is_empty() {
                    return;
                }
                let key = (room.clone(), id.clone());
                let entry = self.fragments.entry(key).or_insert_with(|| {
                    self.store.get(sid, &id).unwrap_or_else(|| {
                        let mut m = Message::new(sid, if shell { "event" } else { "ai" }, "");
                        m.id = id.clone();
                        m.turn = turn.to_owned();
                        m.status = "streaming".into();
                        if shell {
                            m.kind = "command".into();
                            m.text = "执行命令".into()
                        }
                        m
                    })
                });
                if shell {
                    entry.detail.push_str(st(p, "delta"));
                    if entry.detail.len() > 64000 {
                        entry.detail = entry
                            .detail
                            .chars()
                            .rev()
                            .take(30000)
                            .collect::<Vec<_>>()
                            .into_iter()
                            .rev()
                            .collect();
                    }
                } else {
                    entry.text.push_str(st(p, "delta"))
                }
            }
            "error" => {
                let e = error_msg(&p["error"]);
                if p["willRetry"].as_bool() == Some(true) {
                    self.event(sid, "info", "Codex 正在重试", &e, "")
                } else {
                    self.turn_error(sid, turn, &e);
                    if e.to_lowercase().contains("limit") || e.contains("额度") {
                        self.refresh_quota(src)
                    }
                }
            }
            "model/rerouted" => self.event(
                sid,
                "info",
                "Codex 已调整模型",
                format!("{} → {}", st(p, "fromModel"), st(p, "toModel")),
                "",
            ),
            "turn/plan/updated" if !self.s.rooms[sid].parent.is_empty() => {
                let list = p["plan"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|s| {
                        format!(
                            "{} {}",
                            if st(s, "status") == "completed" {
                                "✓"
                            } else {
                                "·"
                            },
                            st(s, "step")
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                let mut m = Message::event(sid, "plan", "工作计划");
                m.id = format!("plan:{turn}");
                m.turn = turn.into();
                m.detail = list;
                self.put(&m)
            }
            "thread/closed" => {
                self.loaded.remove(sid);
            }
            "thread/settings/updated" => {
                if let Some(r) = self.s.rooms.get_mut(sid) {
                    let s = &p["threadSettings"];
                    r.update_permissions(s);
                    if let Some(name) = s["model"].as_str() {
                        r.effective.model = name.to_owned()
                    }
                    if let Some(e) = s["effort"].as_str() {
                        r.effective.effort = e.to_owned()
                    }
                    if let Some(speed) = s["serviceTier"].as_str() {
                        r.effective.fast = Some(matches!(speed, "priority" | "fast" | "ultrafast"))
                    }
                    self.changed();
                }
            }
            _ => {}
        }
    }
    pub(crate) fn turn_error(&mut self, sid: &str, turn: &str, e: &str) {
        let mut m = Message::event(sid, "error", "Codex 系统消息");
        if !turn.is_empty() {
            m.id = format!("error:{turn}");
            m.turn = turn.into();
        }
        m.detail = e.to_owned();
        let reason = e.to_lowercase();
        if ["quota", "usage limit", "rate limit", "usage_limit", "额度"]
            .iter()
            .any(|p| reason.contains(p))
        {
            m.link = "quota".into()
        }
        self.put(&m);
        self.touch(sid);
    }
    pub(crate) fn turn_completed(&mut self, sid: &str, v: &V) {
        let turn = st(v, "id");
        if turn.is_empty() || self.s.rooms[sid].last_done == turn {
            return;
        }
        let state = marker(st(v, "status"));
        if state == "running" {
            return;
        }
        self.flush_streams();
        if let Some(items) = v["items"].as_array() {
            for item in items {
                let id = item_id(turn, st(item, "id"));
                if matches!(st(item, "type"), "agentMessage" | "imageGeneration")
                    && self.store.get(sid, &id).is_none()
                {
                    self.item(sid, turn, item, true, false);
                }
            }
        }
        for mut m in self.store.history(sid, 160).unwrap_or_default() {
            if m.turn != turn || !matches!(m.status.as_str(), "streaming" | "running") {
                continue;
            }
            if m.kind == "imageGeneration" && state == "done" {
                continue;
            }
            m.status = state.into();
            if m.role == "ai" && !m.text.is_empty() {
                self.note_reply(sid, &m.text)
            }
            self.put(&m);
        }
        self.waiting
            .retain(|_, q| q.room != sid || st(&q.params, "turnId") != turn);
        let err = if !v["error"].is_null() {
            error_msg(&v["error"])
        } else {
            "本轮执行失败".to_string()
        };
        let r = self.s.rooms.get_mut(sid).unwrap();
        let active_matches = r.active == turn || r.active.is_empty();
        r.last_done = turn.into();
        if active_matches {
            r.activity_until = 0;
            r.compacting = None;
            r.active.clear();
            r.state = state.into();
        }
        let result = if state == "done" {
            if !r.last_answer.is_empty() {
                r.last_answer.clone()
            } else if r.last_result.is_empty() {
                "本轮已完成，未返回文字。".into()
            } else {
                r.last_result.clone()
            }
        } else if state == "interrupted" {
            "本轮已停止。".into()
        } else {
            err.clone()
        };
        if state == "failed" {
            self.turn_error(sid, turn, &err)
        }
        if state == "interrupted" {
            self.event(sid, "info", "本轮已停止", "", "")
        }
        self.touch(sid);
        self.clear_unconfirmed_forwards(sid, turn);
        if active_matches {
            if self.s.rooms[sid].provider_managed() {
                self.native_finished(sid, state, "")
            } else {
                self.report_turn(sid, turn, state, &result)
            }
        }
    }
    fn note_reply(&mut self, sid: &str, text: &str) {
        if let Some(r) = self.s.rooms.get_mut(sid) {
            r.preview = brief(text.trim(), 130);
            r.last_result = crate::registry::summary(text);
        }
        self.touch(sid)
    }
    pub(crate) fn item(&mut self, sid: &str, turn: &str, x: &V, done: bool, history: bool) {
        let kind = st(x, "type");
        if !history && done && kind == "agentMessage" && st(x, "phase") != "commentary" {
            self.note_progress(sid, turn, false);
        }
        // Ordinary live provider items can never create an AI dispatch. A verified
        // command record, if present, is handled once by the disk reader.
        if matches!(kind, "subAgentActivity" | "collabAgentToolCall") {
            if done {
                self.native_activity(sid, turn, x);
            }
            return;
        }
        if self.s.rooms[sid].parent.is_empty()
            && matches!(
                kind,
                "commandExecution" | "fileChange" | "mcpToolCall" | "webSearch" | "imageView"
            )
        {
            return;
        }
        let item = st(x, "id");
        let id = item_id(turn, item);
        if item.is_empty() {
            return;
        }
        let old = self
            .fragments
            .remove(&(sid.into(), id.clone()))
            .or_else(|| self.store.get(sid, &id));
        if history
            && old.as_ref().is_some_and(|m| {
                !matches!(m.status.as_str(), "running" | "streaming" | "interrupted")
            })
        {
            return;
        }
        let mut m = old.unwrap_or_else(|| Message::event(sid, "info", ""));
        m.id = id;
        m.turn = turn.into();
        if let Some(at) = x["startedAtMs"].as_i64().filter(|t| *t > 0) {
            m.at = at
        }
        m.status = if done {
            marker(st(x, "status")).into()
        } else {
            "running".into()
        };
        match kind {
            "userMessage" => {
                let key = st(x, "clientId");
                if !key.is_empty() && self.s.outbox.iter().any(|d| d.room == sid && d.id == key) {
                    self.delivered(key, turn);
                }
                if !self.s.rooms[sid].external {
                    return;
                }
                m.role = "me".into();
                m.status = "read".into();
                m.text = lines(&x["content"]);
                if m.text.is_empty() {
                    return;
                }
            }
            "agentMessage" | "plan" => {
                m.role = "ai".into();
                m.kind = st(x, "phase").into();
                if !st(x, "text").is_empty() {
                    m.text = string(x, "text")
                }
                if !done {
                    m.status = "streaming".into()
                }
                if m.text.trim().is_empty() {
                    return;
                }
                if done && !history {
                    self.note_reply(sid, &m.text);
                    if m.kind != "commentary" && kind == "agentMessage" {
                        if let Some(r) = self.s.rooms.get_mut(sid) {
                            r.last_answer = crate::registry::summary(&m.text)
                        }
                    }
                }
            }
            "commandExecution" => {
                m.kind = "command".into();
                let cmd = st(x, "command");
                let code = x["exitCode"].as_i64();
                m.text = if !done {
                    "正在执行命令"
                } else if code == Some(0) {
                    "命令已完成"
                } else if m.status == "failed" {
                    "命令执行失败"
                } else {
                    "命令已结束"
                }
                .into();
                let out = x["aggregatedOutput"].as_str().unwrap_or(&m.detail);
                m.detail = format!(
                    "$ {cmd}\n{}{}",
                    if let Some(c) = code {
                        format!("退出码 {c}\n")
                    } else {
                        String::new()
                    },
                    brief(out, 20000)
                );
            }
            "imageGeneration" => {
                if m.file.is_some()
                    || self
                        .pending
                        .values()
                        .any(|f| matches!(&f.op,Op::Image(room,mid) if room==sid&&mid==&m.id))
                {
                    return;
                }
                m.kind = "imageGeneration".into();
                m.text = "正在绘图".into();
                if done {
                    let prompt = string(x, "revisedPrompt");
                    m.detail = prompt;
                    if m.status == "failed" || !x["failure"].is_null() {
                        m.text = "绘图失败".into();
                        m.kind = "error".into();
                        m.detail = error_msg(&x["failure"])
                    } else {
                        let r = &self.s.rooms[sid];
                        let file = if !st(x, "result").is_empty() {
                            self.store.add_b64("生成图片.png", st(x, "result"), false)
                        } else {
                            self.store.workspace_file(&r.cwd, st(x, "savedPath"), true)
                        };
                        if let Ok(f) = file {
                            self.attach_image(&mut m, f)
                        } else {
                            let r = self.s.rooms[sid].clone();
                            m.text = "正在读取绘画结果".into();
                            m.status = "running".into();
                            self.rpc(
                                &r.source,
                                Op::Image(sid.into(), m.id.clone()),
                                "thread/images/read",
                                json!({"threadId":r.thread,"turnId":turn,"itemId":item,"index":0}),
                            );
                        }
                    }
                }
            }
            "fileChange" => {
                let paths = x["changes"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|o| o["path"].as_str())
                    .collect::<Vec<_>>();
                m.kind = "files".into();
                m.text = format!(
                    "{} {} 个文件",
                    if done && m.status == "done" {
                        "已修改"
                    } else if done {
                        "文件操作结束 ·"
                    } else {
                        "正在修改"
                    },
                    paths.len()
                );
                m.detail = paths.join("\n");
            }
            "mcpToolCall" => {
                m.kind = "tool".into();
                m.text = format!("{} · {}", st(x, "server"), st(x, "tool"));
                m.detail = if !x["error"].is_null() {
                    error_msg(&x["error"])
                } else {
                    String::new()
                }
            }
            "webSearch" => {
                m.kind = "tool".into();
                m.text = if done {
                    "网页检索已结束"
                } else {
                    "正在检索网页"
                }
                .into();
                m.detail = string(x, "query")
            }
            "dynamicToolCall" => {
                if x["success"] != false || !crate::specs::is_terra_tool(st(x, "tool")) {
                    return;
                }
                m.kind = "error".into();
                m.text = format!("{} 调用未成功", st(x, "tool"));
                m.detail = brief(&lines(&x["contentItems"]), 1024);
            }
            "contextCompaction" => {
                m.kind = "info".into();
                m.text = if done {
                    "上下文已压缩"
                } else {
                    "正在压缩上下文"
                }
                .into()
            }
            "imageView" => {
                m.kind = "tool".into();
                m.text = "查看图片".into();
                m.detail = string(x, "path")
            }
            _ => return,
        }
        self.put(&m)
    }
    fn attach_image(&mut self, m: &mut Message, file: Attachment) {
        m.status = "done".into();
        m.role = "ai".into();
        m.kind = "image".into();
        m.text.clear();
        m.file = Some(file);
        if self.s.rooms[&m.room].active == m.turn {
            self.note_reply(&m.room, "[图片] 绘图已完成。")
        }
    }
    pub(crate) fn fetched_image(&mut self, sid: &str, id: &str, x: &V) {
        let Some(mut m) = self.store.get(sid, id) else {
            return;
        };
        let data = x["result"]
            .as_str()
            .or_else(|| x["url"].as_str())
            .unwrap_or("");
        match self.store.add_b64("生成图片.png", data, false) {
            Ok(file) => self.attach_image(&mut m, file),
            Err(e) => {
                m.status = "failed".into();
                m.text = "绘画结果读取失败".into();
                m.kind = "error".into();
                m.detail = e;
            }
        }
        self.put(&m)
    }

    pub(crate) fn ingest_turn(&mut self, id: &str, t: &V) {
        let turn = st(t, "id");
        if turn.is_empty() {
            return;
        }
        for x in t["items"].as_array().into_iter().flatten() {
            let mut x = x.clone();
            if x["startedAtMs"].is_null() {
                if let Some(start) = t["startedAt"].as_i64() {
                    x["startedAtMs"] = json!(start.saturating_mul(1000))
                }
            }
            self.item(id, turn, &x, true, true);
        }
    }
}
