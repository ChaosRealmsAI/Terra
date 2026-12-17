use crate::*;
use std::{path::Path, time::UNIX_EPOCH};

fn stamp(path: &str) -> u128 {
    if path.is_empty() {
        return 0;
    }
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|n| n.as_nanos())
        .unwrap_or(0)
}
// Reading a live rollout from a *different* App Server can synthesize
// "interrupted" before the producing process has persisted its final item.
// Require a real terminal record before consuming the turn's deduplication key.
fn confirmed_abort(path: &str, tid: &str) -> bool {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let Ok(meta) = file.metadata() else {
        return false;
    };
    if !meta.is_file()
        || file
            .seek(SeekFrom::Start(meta.len().saturating_sub(128 * 1024)))
            .is_err()
    {
        return false;
    }
    let mut data = Vec::new();
    if file.take(128 * 1024).read_to_end(&mut data).is_err() {
        return false;
    }
    for line in data.rsplit(|b| *b == b'\n') {
        if !line.windows(12).any(|s| s == b"turn_aborted") {
            continue;
        }
        if let Ok(row) = serde_json::from_slice::<V>(line) {
            let p = &row["payload"];
            if st(&row, "type") == "event_msg"
                && st(p, "type") == "turn_aborted"
                && st(p, "turn_id") == tid
            {
                return true;
            }
        }
    }
    false
}
pub(crate) fn summary(text: &str) -> String {
    let text = text.trim();
    let length = text.chars().count();
    if length <= 2200 {
        return text.into();
    }
    let first: String = text.chars().take(1180).collect();
    let last: String = text.chars().skip(length - 880).collect();
    format!("{first}\n…（中段已省略，按需读取子会话）…\n{last}")
}
impl Core {
    pub(crate) fn register(&mut self, parent: &Room, a: &V, call: &str) -> Res<V> {
        let wanted = st(a, "session_id").trim();
        let tid = uuid::Uuid::parse_str(wanted)
            .map_err(|_| "请提供 CLI 返回的完整 Session ID 或 Thread ID")?
            .to_string();
        let raw = st(a, "source");
        let host = if a["host"].is_null() {
            ""
        } else {
            crate::specs::needed(a, "host")?
        };
        let src = if !host.is_empty() {
            windows::qualified(raw, host)?
        } else if let Some((_, remote)) = windows::route(&parent.source) {
            if raw.is_empty() {
                parent.source.clone()
            } else {
                windows::qualified(raw, remote)?
            }
        } else if !raw.is_empty() {
            windows::qualified(raw, "")?
        } else {
            String::new()
        };
        let source = src.as_str();
        let mut by_id = self
            .s
            .rooms
            .values()
            .filter(|r| r.thread == tid || r.requested == tid || r.session == tid);
        let bound = by_id.next().map(|r| r.id.clone());
        if by_id.next().is_some() {
            return Err("多个线程共享这个 Session ID，请提供具体的 Thread ID".into());
        }
        if self.s.rooms.contains_key(&tid) {
            return Err("注册需要 AI 的 Session ID 或 Thread ID，已有 Terra ID 可直接续聊".into());
        }
        if let Some(exist) = bound.and_then(|id| self.s.rooms.get_mut(&id)) {
            if exist.parent != parent.id {
                return Err("该 ID 已绑定到另一条会话".into());
            }
            if !source.is_empty()
                && !exist.source.is_empty()
                && !exist.thread.is_empty()
                && exist.source != source
            {
                return Err("已绑定的会话不能更换账号".into());
            }
            if exist.external
                && !exist.cli_observed
                && !exist.provider_managed()
                && (!exist.watch || !exist.watch_initialized)
            {
                exist.watch = true;
                exist.requested = if exist.thread.is_empty() {
                    tid
                } else {
                    exist.thread.clone()
                };
                exist.watch_next = 0;
                if exist.journal.is_some() {
                    self.journals.wake(&exist.id);
                }
                exist.misses = 0;
                if !source.is_empty() {
                    exist.source = source.to_string();
                }
            }
            if exist.latest_task(&self.s.outbox).is_none() {
                exist.last_dispatch = uid();
            }
            let task = exist.latest_task(&self.s.outbox);
            let result = exist.with_ids(json!({"dispatch_id":task,"task_id":task,"owner_terra_id":parent.id,"type":"ai","source":exist.source,"status":exist.state,"already_registered":true}));
            self.changed();
            return Ok(result);
        }
        let cwd = if windows::route(source).is_some() {
            windows::cwd("", None)?
        } else {
            parent.cwd.clone()
        };
        let mut r = Room::new(source, &cwd, Settings::default());
        r.watch = true;
        r.requested = tid.clone();
        r.external = true;
        r.parent = parent.id.clone();
        r.session_kind = parent.session_kind;
        r.request_id = call.into();
        let task = uid();
        r.last_dispatch = task.clone();
        r.state = "waiting".into();
        r.title = if st(a, "title").trim().is_empty() {
            "CLI 会话".to_string()
        } else {
            brief(st(a, "title"), 72)
        };
        r.preview = "正在定位 Codex 会话".into();
        let id = r.id.clone();
        self.s.rooms.insert(id.clone(), r);
        let mut event = Message::event(&parent.id, "dispatch", "正在注册 CLI 会话");
        event.link = id.clone();
        event.dispatch_id = task.clone();
        self.put(&event);
        self.touch(&parent.id);
        Ok(self.s.room(&id)?.with_ids(json!({"dispatch_id":task,"task_id":task,"owner_terra_id":parent.id,"type":"ai","requested_id":tid,"status":"locating","delivery":"Terra is monitoring this exact ID. Use terra_id to address this child. The last completed turn and future results will be delivered automatically. Do not poll."})))
    }
    pub(crate) fn poll_watches(&mut self, t: i64) {
        let due: Vec<_> = self
            .s
            .rooms
            .values()
            .filter(|r| r.watch && r.external && r.watch_next <= t && r.journal.is_none())
            .filter(|r| {
                !self
                    .pending
                    .values()
                    .any(|p| matches!(&p.op,Op::History(id,_,_)|Op::Find(id) if *id==r.id))
            })
            .take(8)
            .cloned()
            .collect();
        for r in due {
            let id = r.id.clone();
            if r.thread.is_empty() {
                let matches: Vec<_> = crate::ai::SOURCES
                    .into_iter()
                    .filter(|source| r.source.is_empty() || r.source == *source)
                    .filter_map(|source| {
                        let mut probe = r.clone();
                        probe.source = source.into();
                        probe.thread = probe.requested.clone();
                        probe.recorded_identity().map(|info| (source, info))
                    })
                    .collect();
                if let [(source, info)] = matches.as_slice() {
                    self.found(source, &id, &json!({"thread":info}));
                    continue;
                }
                if matches.len() > 1 {
                    if let Some(room) = self.s.rooms.get_mut(&id) {
                        room.misses = 11
                    }
                    self.lookup_failed(&id, "两个账号的本机索引都包含此线程，请指定来源");
                    continue;
                }
            }
            let first = !r.watch_initialized;
            let stat = stamp(&r.watch_path);
            if !first && stat != 0 && stat == r.watch_stamp && r.state != "running" {
                if let Some(cur) = self.s.rooms.get_mut(&id) {
                    cur.watch_next = t + 3500
                }
                continue;
            }
            let src = if r.source.is_empty() {
                let primary = self
                    .s
                    .room(&r.parent)
                    .map(|p| p.source.as_str())
                    .unwrap_or("codex");
                if r.misses % 2 == 0 {
                    primary.to_owned()
                } else if primary == "codex" {
                    "wcodex".into()
                } else {
                    "codex".into()
                }
            } else {
                r.source.clone()
            };
            if !self.ready(&src) {
                if let Err(e) = self.start(&src) {
                    self.lookup_failed(&id, &e)
                }
                continue;
            }
            if r.thread.is_empty() || r.watch_path.is_empty() && first {
                self.rpc(
                    &src,
                    Op::Find(id),
                    "thread/read",
                    json!({"threadId":r.requested,"includeTurns":false}),
                );
            } else {
                self.read_turns(&id, 0, None)
            }
        }
    }
    pub(crate) fn found(&mut self, src: &str, id: &str, v: &V) {
        let info = &v["thread"];
        let tid = st(info, "id");
        let Some(r) = self.s.rooms.get_mut(id) else {
            return;
        };
        if tid.is_empty() || (r.requested != tid && r.requested != st(info, "sessionId")) {
            self.lookup_failed(id, "无法核对 Thread ID");
            return;
        }
        r.source = src.into();
        r.thread = tid.into();
        if let Some(session) = info["sessionId"].as_str().filter(|s| !s.is_empty()) {
            r.session = session.to_owned();
        }
        let remote = st(info, "cwd");
        if windows::route(src).is_some() {
            if let Ok(cwd) = windows::cwd(windows::drive_path(remote), Some(&r.cwd)) {
                r.cwd = cwd
            }
        } else if !remote.is_empty() && Path::new(remote).is_dir() {
            r.cwd = remote.into()
        }
        r.set_provider_path(info);
        r.effective = Settings {
            model: string(info, "model"),
            effort: string(info, "reasoningEffort"),
            fast: None,
        };
        r.state = "running".into();
        r.misses = 0;
        r.preview = "已注册，等候本轮结果".into();
        let parent = r.parent.clone();
        let mut event = Message::event(&parent, "dispatch", format!("已注册 · {src}"));
        event.link = id.into();
        event.dispatch_id = r.last_dispatch.clone();
        self.put(&event);
        self.touch(&parent);
        if windows::route(src).is_some()
            || self.s.rooms[id]
                .checked_path(&self.s.rooms[id].watch_path)
                .is_some()
        {
            self.s.rooms.get_mut(id).unwrap().enable_journal(false);
            self.journals.wake(id);
        } else {
            self.read_turns(id, 0, None);
        }
    }
    pub(crate) fn read_turns(&mut self, id: &str, page: u32, cursor: Option<String>) {
        let Some(r) = self.s.rooms.get(id) else {
            return;
        };
        if r.thread.is_empty() || !self.ready(&r.source) {
            return;
        }
        let initial = !r.watch_initialized || page > 0;
        let src = r.source.clone();
        let mut params = json!({"threadId":r.thread,"limit":if initial{32}else{8},"itemsView":"full","deferImages":true,"sortDirection":if initial{"asc"}else{"desc"}});
        if let Some(c) = cursor.as_ref() {
            params["cursor"] = json!(c)
        }
        let mark = stamp(&r.watch_path);
        if let Some(r) = self.s.rooms.get_mut(id) {
            r.watch_stamp = mark
        }
        self.rpc(
            &src,
            Op::History(id.into(), page, cursor),
            "thread/turns/list",
            params,
        );
    }
    pub(crate) fn lookup_failed(&mut self, id: &str, e: &str) {
        let Some(r) = self.s.rooms.get_mut(id) else {
            return;
        };
        if !r.watch {
            self.event(id, "error", "无法读取会话历史", e, "");
            return;
        }
        r.misses += 1;
        r.watch_next = now() + if r.misses < 4 { 1000 } else { 5000 };
        if r.misses >= 12 {
            r.watch = false;
            r.state = "failed".into();
            r.preview = "无法定位 CLI 会话".into();
            let parent = r.parent.clone();
            self.event(id, "error", "会话查找失败", e, "");
            self.event(
                &parent,
                "error",
                "会话注册未完成",
                format!("请检查账号、会话 ID 和本地记录 · {e}"),
                id,
            );
            self.child_result(
                id,
                "failed",
                "未找到指定的 CLI 会话。请核对完整 Session ID，并确保没有使用 --ephemeral。",
            )
        }
    }
    pub(crate) fn history_received(&mut self, id: &str, page: u32, cursor: Option<String>, v: &V) {
        let Some(r) = self.s.rooms.get(id).cloned() else {
            return;
        };
        let initial = !r.watch_initialized || page > 0;
        let mut turns = v["data"].as_array().cloned().unwrap_or_default();
        if !initial {
            turns.reverse()
        }
        let mut n = 0;
        for turn in &turns {
            if !turn["id"].is_string() {
                continue;
            }
            if initial || st(turn, "status") == "inProgress" || st(turn, "id") != r.last_done {
                self.ingest_turn(id, turn)
            }
            n += 1;
        }
        if initial {
            if let Some(s) = self.s.rooms.get_mut(id) {
                s.turn_count = if page == 0 { n } else { s.turn_count + n };
            }
            if let Some(next) = v["nextCursor"]
                .as_str()
                .filter(|k| !k.is_empty() && Some(*k) != cursor.as_deref())
            {
                self.read_turns(id, page + 1, Some(next.into()));
                return;
            }
        }
        let Some(cur) = self.s.rooms.get_mut(id) else {
            return;
        };
        cur.watch_initialized = true;
        cur.misses = 0;
        let Some(latest) = turns.last() else {
            cur.watch_next = now() + 3000;
            self.dirty = true;
            return;
        };
        let tid = st(latest, "id").to_owned();
        if cur.external && tid != cur.last_done {
            cur.read_turn_permissions(&tid)
        }
        let provisional = st(latest, "status") == "interrupted"
            && if cur.watch_path.is_empty() {
                latest["completedAt"].is_null()
            } else {
                !confirmed_abort(&cur.watch_path, &tid)
            };
        let running = st(latest, "status") == "inProgress" || provisional;
        let status = match st(latest, "status") {
            _ if provisional => "running",
            "failed" => "failed",
            "interrupted" => "interrupted",
            "inProgress" => "running",
            _ => "done",
        };
        let answer = latest["items"]
            .as_array()
            .into_iter()
            .flatten()
            .rev()
            .find(|m| {
                st(m, "type") == "agentMessage"
                    && st(m, "phase") != "commentary"
                    && !st(m, "text").is_empty()
            })
            .map(|m| st(m, "text"))
            .unwrap_or("");
        let result = if status == "failed" {
            latest["error"]["message"]
                .as_str()
                .unwrap_or("子会话执行失败")
        } else if status == "interrupted" {
            "子会话被中断"
        } else if !answer.is_empty() {
            answer
        } else {
            "本轮没有文字答复，请查看子会话内的产物。"
        };
        if !initial && tid != cur.active && tid != cur.last_done {
            cur.turn_count += 1
        }
        let change = cur.state != status || (!running && cur.last_done != tid);
        cur.watch_next = now()
            + if running {
                2400
            } else if cur.watch_path.is_empty() {
                30_000
            } else {
                4500
            };
        // Keep the pre-read timestamp so writes that raced this RPC trigger another poll.
        if !cur.external {
            return;
        }
        cur.state = status.into();
        if running {
            cur.active = tid.clone();
        } else {
            cur.last_done = tid.clone();
            cur.active.clear();
        }
        if !answer.is_empty() {
            cur.preview = brief(answer, 120);
            cur.last_answer = summary(answer);
        }
        if change {
            self.touch(id)
        }
        if r.watch && !running && r.notified != tid {
            self.report_turn(id, &tid, status, result)
        }
    }
    pub(crate) fn report_turn(&mut self, id: &str, turn: &str, state: &str, text: &str) {
        let Some(r) = self.s.rooms.get_mut(id) else {
            return;
        };
        if r.parent.is_empty()
            || r.notified == turn
            || r.external && (!r.watch || !r.watch_initialized)
        {
            return;
        }
        r.notified = turn.into();
        let mut dispatch_ids = self.store.dispatch_ids(id, turn).unwrap_or_default();
        if dispatch_ids.is_empty() && !r.last_dispatch.is_empty() {
            dispatch_ids.push(r.last_dispatch.clone())
        }
        self.changed();
        self.s.reports.push(Report {
            dispatch_ids,
            room: id.into(),
            turn: turn.into(),
            status: state.into(),
            text: summary(text),
        });
    }
    pub(crate) fn flush_reports(&mut self) {
        if self.s.reports.is_empty() {
            return;
        }
        for report in std::mem::take(&mut self.s.reports) {
            let prefix = format!("cli:{}:", report.turn);
            if self.pending.values().any(|f|matches!(&f.op,Op::Image(room,mid) if room==&report.room&&mid.starts_with(&prefix))){
    self.s.reports.push(report);
   }else{
    self.child_result_turn(&report.room,&report.turn,&report.status,&report.text,&report.dispatch_ids);
    self.changed();
   }
        }
    }
    pub(crate) fn child_result(&mut self, id: &str, status: &str, result: &str) {
        self.child_result_turn(id, "", status, result, &[])
    }
    pub(crate) fn dispatch_failure(
        &mut self,
        id: &str,
        status: &str,
        result: &str,
        dispatch: &str,
    ) {
        self.child_result_turn(id, "", status, result, &[dispatch.to_owned()])
    }
    pub(crate) fn child_result_turn(
        &mut self,
        id: &str,
        turn: &str,
        status: &str,
        result: &str,
        dispatch_ids: &[String],
    ) {
        let Ok(r) = self.s.room(id).cloned() else {
            return;
        };
        if r.parent.is_empty() || r.provider_managed() {
            return;
        }
        let state = match status {
            "done" => "已完成",
            "interrupted" => "已中断",
            _ => "失败",
        };
        let title = format!("{} · {state}", brief(&r.title, 40));
        let detail = summary(result);
        let files = if turn.is_empty() {
            vec![]
        } else {
            self.store.artifacts(id, turn).unwrap_or_default()
        };
        let dispatch_id = dispatch_ids.last().map(String::as_str).unwrap_or_else(|| {
            if r.last_dispatch.is_empty() {
                id
            } else {
                &r.last_dispatch
            }
        });
        let mut msg = r.with_ids(json!({"type":"ai","dispatch_id":dispatch_id,
            "source":r.source,"title":r.title,"turn_id":turn,"status":status,"artifacts":files}));
        if dispatch_ids.len() > 1 {
            msg["task_ids"] = json!(dispatch_ids);
            msg["dispatch_ids"] = json!(dispatch_ids)
        }
        self.inject(
            &r.parent,
            if status == "done" { "done" } else { "failure" },
            &title,
            &detail,
            id,
            msg,
        );
    }
}
impl Core {
    pub(crate) fn read_registered(&self, room: &str, a: &V) -> Res<V> {
        let id = self
            .s
            .resolve_child(room, a)
            .ok_or("只能查看当前主线程的子会话")?;
        let r = self.s.room(&id)?;
        if let Some(mid) = a["message_id"].as_str() {
            let m = self.store.get(&id, mid).ok_or("子会话消息不存在")?;
            let offset = a["offset"].as_u64().unwrap_or(0) as usize;
            let part: String = m.text.chars().skip(offset).take(16000).collect();
            let next = offset.saturating_add(part.chars().count());
            return Ok(
                json!({"role":m.role,"text":part,"message_id":mid,"next_offset":if m.text.chars().count()>next{Some(next)}else{None}}),
            );
        }
        let before = a["before"].as_i64().unwrap_or(i64::MAX);
        let limit = a["limit"].as_i64().unwrap_or(10).clamp(1, 40);
        let mut rows = self.store.page(r, before, limit + 1)?;
        let more = rows.len() as i64 > limit;
        if more {
            rows.remove(0);
        }
        let cursor = if more {
            rows.first().map(|p| p.0)
        } else {
            None
        };
        let items:Vec<_>=rows.iter().map(|(_,m)|json!({
    "message_id":m.id,"role":m.role,"text":brief(&m.text,3500),"truncated":m.text.chars().count()>3500,"turn":m.turn,"time_ms":m.at,"type":m.kind,"status":m.status,"file":m.file,
    "detail":if m.kind=="command"{"".to_owned()}else{brief(&m.detail,600)}
  })).collect();
        Ok(r.with_ids(json!({"source":r.source,"state":r.state,"messages":items,"before":cursor})))
    }
    pub(crate) fn read_artifact(&mut self, src: &str, rid: V, room: &str, p: &V) -> Res<()> {
        let a = &p["arguments"];
        let id = self.s.resolve_child(room, a).ok_or("找不到该子会话")?;
        let f = self.store.owned_file(&id, st(a, "artifact_id"))?;
        if a["share_in_chat"] == true {
            let mut m = Message::new(room, "ai", "");
            m.turn = string(p, "turnId");
            m.id = format!("shared-{}", st(p, "callId"));
            m.file = Some(f.clone());
            m.kind = f.kind.clone();
            self.put(&m);
            self.touch(room);
            self.tool_reply(src, room, rid, p, Ok(json!({"shared":f.name})));
            return Ok(());
        }
        let item = if f.kind == "image" {
            json!({"type":"inputImage","imageUrl":self.store.data(&f.id)?})
        } else {
            let data = std::fs::read_to_string(self.store.path(&f)).map_err(strerr)?;
            json!({"type":"inputText","text":brief(&data,48000)})
        };
        self.answer(src, rid, json!({"success":true,"contentItems":[item]}));
        Ok(())
    }
}

// thread/read can omit the policy on a native or registered agent. Only
// consider the provider's local file for this exact thread and turn.
impl Room {
    pub(crate) fn checked_path(&self, raw: &str) -> Option<PathBuf> {
        if raw.is_empty() || uuid::Uuid::parse_str(&self.thread).is_err() {
            return None;
        }
        let root = home()
            .join(match self.source.as_str() {
                "codex" => ".codex",
                "wcodex" => ".wcodex",
                _ => return None,
            })
            .join("sessions")
            .canonicalize()
            .ok()?;
        let path = Path::new(raw).canonicalize().ok()?;
        (path.starts_with(root)
            && path.is_file()
            && path
                .file_name()?
                .to_str()?
                .ends_with(&format!("-{}.jsonl", self.thread)))
        .then_some(path)
    }
    pub(crate) fn set_provider_path(&mut self, info: &V) {
        if windows::route(&self.source).is_some() {
            self.watch_path = windows::drive_path(st(info, "path")).into();
            let path = windows::drive_path(st(info, "cwd"));
            if !path.is_empty() {
                if let Ok(cwd) = windows::cwd(path, None) {
                    self.cwd = cwd
                }
            }
        } else if let Some(path) = self.checked_path(st(info, "path")) {
            self.watch_path = path.to_string_lossy().into_owned();
        }
    }
    pub(crate) fn read_turn_permissions(&mut self, turn: &str) {
        use std::{
            io::{Read, Seek, SeekFrom},
            os::unix::fs::OpenOptionsExt,
        };
        if turn.is_empty() || !self.external {
            return;
        }
        let Some(path) = self.checked_path(&self.watch_path) else {
            return;
        };
        let Ok(mut file) = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
        else {
            return;
        };
        let Ok(meta) = file.metadata() else { return };
        const MAX: u64 = 256 * 1024;
        if !meta.is_file()
            || file
                .seek(SeekFrom::Start(meta.len().saturating_sub(MAX)))
                .is_err()
        {
            return;
        }
        let mut data = Vec::new();
        if file.take(MAX).read_to_end(&mut data).is_err() {
            return;
        }
        for line in data.rsplit(|b| *b == b'\n') {
            if line.len() > 32768 || !line.windows(12).any(|b| b == b"turn_context") {
                continue;
            }
            let Ok(record) = serde_json::from_slice::<V>(line) else {
                continue;
            };
            let p = &record["payload"];
            if st(&record, "type") != "turn_context" || st(p, "turn_id") != turn {
                continue;
            }
            if let Some(approval) = p["approval_policy"].as_str() {
                self.approval_policy = brief(approval, 40)
            }
            if let Some(sandbox) = p["sandbox_policy"]["type"].as_str() {
                self.sandbox = match sandbox {
                    "danger-full-access" => "dangerFullAccess".into(),
                    "workspace-write" => "workspaceWrite".into(),
                    "read-only" => "readOnly".into(),
                    _ => brief(sandbox, 64),
                }
            }
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_summary_preserves_both_ends() {
        let text = format!("开头{}结果报告", "一".repeat(12000));
        let v = summary(&text);
        assert!(v.starts_with("开头") && v.ends_with("结果报告") && v.chars().count() < 2200)
    }
}
