use crate::specs::needed;
use crate::*;

fn room_card(r: &Room) -> V {
    json!({"id":r.id,"source":r.source,"title":r.title,"parent":r.parent,"session":r.session,"thread":r.thread,
  "cwd":r.cwd,"at":r.at,"created":r.created,"preview":r.preview,"pinned":r.pinned,"unread":r.unread,
  "sessionKind":r.session_kind,"record":r.record,"recordOrder":r.record_order,"continued":r.continued,"settings":r.settings,"effective":r.effective,"active":r.active,"activity":r.activity(),"state":if r.forward.is_some() {"waiting"} else {r.state.as_str()},
  "origin":r.origin(),"observedResumable":r.observed_resumable(),"forwarding":r.forward.is_some(),"agentPath":r.agent_path,"agentName":r.agent_name,
  "approvalPolicy":r.approval_policy,"sandbox":r.sandbox,
  "turnCount":r.turn_count,"external":r.external,"watch":r.watch,"requested":r.requested})
}
impl Core {
    pub(crate) fn tick(&mut self) {
        let t = now();
        self.expire_progress(t);
        self.due(t);
        self.monitor_tick(t);
        self.poll_watches(t);
        self.resolve_discovered(t);
        let expired: Vec<_> = self
            .pending
            .iter()
            .filter(|(_, p)| match p.op {
                Op::Command(_) | Op::Monitor(_) | Op::CliAi(..) => false,
                Op::SkillRoots | Op::SkillList => t - p.at > 5_000,
                Op::WindowsFile(_, _) | Op::WindowsPath(_) => t - p.at > 16_000,
                _ => t - p.at > 90_000,
            })
            .map(|(key, _)| *key)
            .collect();
        for key in expired {
            if let Some(f) = self.pending.remove(&key) {
                self.reject(&f.source, f.op, "Codex 请求超时", true)
            }
        }
        let stale: Vec<_> =
            self.loaded
                .iter()
                .filter_map(|id| {
                    let r = self.s.rooms.get(id)?;
                    if t - *self.last_active.get(id).unwrap_or(&t) > 300_000
                        && r.active.is_empty()
                        && !self.s.outbox.iter().any(|d| {
                            d.room == *id && matches!(d.stage.as_str(), "sending" | "queued")
                        })
                    {
                        Some((id.clone(), r.source.clone(), r.thread.clone()))
                    } else {
                        None
                    }
                })
                .collect();
        for (id, src, tid) in stale {
            self.loaded.remove(&id);
            self.last_active.remove(&id);
            if self.ready(&src) {
                self.rpc(
                    &src,
                    Op::Detach(id),
                    "thread/unsubscribe",
                    json!({"threadId":tid}),
                );
            }
        }
        let idle: Vec<_> = self
            .links
            .iter()
            .filter(|(src, l)| {
                t - l.last > 180_000
                    && !self.pending.values().any(|f| f.source == **src)
                    && !self.waiting.values().any(|q| q.source == **src)
                    && !self.s.rooms.values().any(|r| {
                        r.source == **src
                            && ((!r.external
                                && (!r.active.is_empty() || self.opening.contains(&r.id)))
                                || (r.provider_managed()
                                    && matches!(r.state.as_str(), "running" | "waiting")))
                    })
            })
            .map(|(key, _)| key.clone())
            .collect();
        for src in idle {
            if let Some(link) = self.links.remove(&src) {
                thread::spawn(move || link.stop());
            }
            self.loaded.retain(|id| self.s.rooms[id].source != src);
            if let Some(p) = self.profiles.get_mut(&src) {
                p.mode = "idle".into()
            }
            self.notice = true;
        }
    }
    pub(crate) fn desktop_selected(&self) -> &str {
        if self.debug_open {
            &self.s.debug_selected
        } else {
            &self.s.selected
        }
    }
    fn debug_sessions(&mut self, enable: bool) -> Res<V> {
        if enable == self.debug_open {
            return Ok(json!(self.debug_open));
        }
        if enable {
            if !self
                .s
                .rooms
                .get(&self.s.debug_selected)
                .is_some_and(|r| r.parent.is_empty() && r.is_debug())
            {
                let Some(first) = self
                    .s
                    .rooms
                    .values()
                    .filter(|r| r.parent.is_empty() && r.is_debug())
                    .min_by_key(|r| (!r.pinned, r.record_order, std::cmp::Reverse(r.at)))
                else {
                    return Ok(json!(false));
                };
                self.s.debug_selected = first.id.clone();
            }
            let id = self.s.debug_selected.clone();
            self.s.rooms.get_mut(&id).unwrap().unread = false;
            self.connect_room(&id);
        }
        self.debug_open = enable;
        self.changed();
        Ok(json!(enable))
    }
    fn catalog_snapshot(&self, compact: bool) -> V {
        let sid = self.desktop_selected();
        let rooms: Vec<_> = self
            .s
            .rooms
            .values()
            .filter(|r| {
                if r.parent.is_empty() {
                    self.debug_open || !r.is_debug()
                } else {
                    self.s.owner(&r.id) == sid
                }
            })
            .map(room_card)
            .collect();
        let jobs:Vec<_>=self.s.jobs.values().filter(|j|self.s.owner(&j.room)==*sid).map(|j|json!({
    "id":j.id,"room":j.room,"title":j.title,"state":j.state,"started":j.started,"ended":j.ended,"exit":j.exit
  })).collect();
        let monitors: Vec<_> = self
            .s
            .monitors
            .values()
            .filter(|m| self.s.owner(&m.room) == sid)
            .map(|m| m.card())
            .collect();
        let timers: Vec<_> = self
            .s
            .timers
            .values()
            .filter(|a| self.s.owner(&a.room) == sid)
            .map(|a| if compact {json!({"id":a.id,"title":a.title,"room":a.room,"target":a.target,"start":a.start,
                 "next":a.next,"interval":a.interval,"daily":a.daily,"enabled":a.enabled,"last":a.last,"cancelled":a.cancelled})}else{json!(a)})
            .collect();
        json!({"home":home(),"rooms":rooms,"jobs":jobs,"timers":timers,"monitors":monitors})
    }
    fn snapshot(&self, v: &V) -> Res<V> {
        let sid = self.desktop_selected();
        let selected = self.s.room(sid)?;
        let profiles: HashMap<_, _> = self
            .profiles
            .iter()
            .map(|(src, p)| (src, p.snapshot(&selected.cwd)))
            .collect();
        let setup = v.get("setup").and_then(|req| {
            let src = st(req, "source");
            let raw = st(req, "cwd");
            let profile = self.profiles.get(src)?;
            let cwd = working_dir(raw, &home()).ok()?;
            let defaults = profile
                .workspace_defaults
                .get(&cwd)
                .unwrap_or(&profile.defaults);
            Some(json!({"source":src,"cwd":raw,"defaults":defaults}))
        });
        let questions:Vec<_>=self.waiting.iter().filter(|(_,q)| self.s.owner(&q.room) == sid).map(|(id,q)|json!({
   "id":id,"room":q.room,"owner":self.s.owner(&q.room),"source":q.source,"method":q.method,
   "questions":q.params["questions"],"reason":q.params["reason"],"command":q.params["command"],
   "permissions":q.params["permissions"],"arguments":q.params["arguments"],"cwd":q.params["cwd"]
  })).collect();
        let retry: Vec<_> = self
            .s
            .outbox
            .iter()
            .filter(|d| {
                self.s.owner(&d.room) == sid && matches!(d.stage.as_str(), "failed" | "uncertain")
            })
            .map(|d| json!({"id":d.id,"room":d.room,"stage":d.stage,"category":d.category}))
            .collect();
        let limit = v["limit"].as_i64().unwrap_or(96).clamp(1, 1200);
        let compact = v["compact"] == true;
        let mut page = V::Null;
        let mut child_page = V::Null;
        let messages = if compact {
            page = self.store.display_page(selected, 0, 0, None, false)?;
            page["items"].take()
        } else {
            json!(self
                .store
                .page(selected, i64::MAX, limit)?
                .into_iter()
                .map(|(_, m)| m)
                .collect::<Vec<_>>())
        };
        let child = st(v, "child");
        let child = self
            .s
            .rooms
            .get(child)
            .filter(|c| !c.parent.is_empty() && self.s.owner(&c.id) == sid)
            .map_or("", |c| c.id.as_str());
        let child_draft = self
            .s
            .rooms
            .get(child)
            .map(|c| c.draft.as_str())
            .unwrap_or_default();
        let details = if !child.is_empty() {
            if compact {
                child_page = self.store.display_page(
                    self.s.room(child)?,
                    0,
                    0,
                    None,
                    v["keyEvents"] == true,
                )?;
                child_page["items"].take()
            } else {
                json!(self.store.history(
                    child,
                    v["childLimit"].as_i64().unwrap_or(150).clamp(1, 1500)
                )?)
            }
        } else {
            json!([])
        };
        // Streaming text does not change the conversation list and task board.
        let mut data = json!({"sources":crate::ai::SOURCES,"selected":sid,"debugOpen":self.debug_open,"catalog":self.catalog,"profiles":profiles,"setup":setup,"questions":questions,"retry":retry,
            "messages":messages,"child":child,"childDraft":child_draft,"details":details,"childKeyEvents":compact && v["keyEvents"]==true,"page":page,"childPage":child_page});
        if !compact || v["catalog"].as_u64() != Some(self.catalog) {
            data["draft"] = json!(selected.draft);
            if let V::Object(cards) = self.catalog_snapshot(compact) {
                data.as_object_mut().unwrap().extend(cards)
            }
        }
        Ok(data)
    }
    fn primary(&self, id: &str) -> Res<&Room> {
        let r = self.s.room(id)?;
        if r.is_debug() && !self.debug_open {
            return Err("会话不存在".into());
        }
        if !r.parent.is_empty() {
            return Err("请选择主会话".into());
        }
        Ok(r)
    }
    // Every board operation is scoped to the caller's root. A mobile request
    // must never change the desktop's selection, even temporarily.
    fn check_board_scope(&self, action: &str, v: &V, owner: &str) -> Res<()> {
        let key = st(v, "id");
        let outside = "该内容不在当前会话中";
        let room = match action {
            "job" | "stopJob" => &self.s.jobs.get(key).ok_or(outside)?.room,
            "monitor" | "stopMonitor" => &self.s.monitors.get(key).ok_or(outside)?.room,
            "timerInfo" | "timer" => &self.s.timers.get(key).ok_or(outside)?.room,
            "page" if v["monitor"].is_string() => {
                &self.s.monitors.get(st(v, "monitor")).ok_or(outside)?.room
            }
            "resolve" => &self.waiting.get(key).ok_or(outside)?.room,
            "retry" => {
                &self
                    .s
                    .outbox
                    .iter()
                    .find(|d| d.id == key)
                    .ok_or(outside)?
                    .room
            }
            "stage" if !v["room"].is_string() => self.desktop_selected(),
            "page" | "message" | "history" | "stop" | "send" | "stage" | "settings"
            | "continueChild" | "childDraft" => &self.s.rooms.get(st(v, "room")).ok_or(outside)?.id,
            _ => return Ok(()),
        };
        if self.s.owner(room) != owner {
            return Err(outside.into());
        }
        Ok(())
    }
    fn check_file_scope(&self, file: &str) -> Res<()> {
        if self
            .store
            .file_rooms(file)?
            .iter()
            .any(|r| self.s.owner(r) == self.desktop_selected())
        {
            return Ok(());
        }
        Err("附件不在当前会话中".into())
    }
    pub(crate) fn action(&mut self, v: &V) -> Res<V> {
        self.check_board_scope(st(v, "type"), v, self.desktop_selected())?;
        self.run_action(v)
    }
    // Called only with actions constructed locally by the phone adapter.
    pub(crate) fn phone_board(&mut self, owner: &str, v: &V) -> Res<V> {
        let r = self.s.room(owner)?;
        if r.is_debug()
            || !r.parent.is_empty()
            || r.external
            || !matches!(
                st(v, "type"),
                "settings"
                    | "stop"
                    | "resolve"
                    | "retry"
                    | "stopJob"
                    | "stopMonitor"
                    | "timer"
                    | "continueChild"
            )
        {
            return Err("手机不支持该操作".into());
        }
        self.check_board_scope(st(v, "type"), v, owner)?;
        self.run_action(v)
    }
    fn run_action(&mut self, v: &V) -> Res<V> {
        let id = st(v, "room");
        let action = st(v, "type");
        match action {
            "debugSessions" => self.debug_sessions(v["enabled"] == true),
            "boot" => {
                self.debug_sessions(false)?;
                let id = self.s.selected.clone();
                self.connect_room(&id);
                self.snapshot(v)
            }
            "snapshot" => self.snapshot(v),
            "phone" => self.phone(v),
            "source" => {
                let src = needed(v, "source")?;
                valid_source(src)?;
                self.retry_after.remove(src);
                self.start(src)?;
                if let Ok(cwd) = working_dir(st(v, "cwd"), &home()) {
                    self.refresh_config(src, &cwd);
                }
                Ok(V::Null)
            }
            "quota" => {
                self.refresh_quotas();
                Ok(V::Null)
            }
            "select" => {
                if self.primary(id)?.is_debug() {
                    self.s.debug_selected = id.into();
                } else {
                    self.debug_open = false;
                    self.s.selected = id.into();
                }
                self.s.rooms.get_mut(id).unwrap().unread = false;
                self.connect_room(id);
                self.changed();
                Ok(json!(id))
            }
            "create" => {
                let src = needed(v, "source")?;
                valid_source(src)?;
                let cwd = working_dir(st(v, "cwd"), &home())?;
                let mut room = Room::new(src, &cwd, Settings::read(&v["settings"])?);
                if !st(v, "title").trim().is_empty() {
                    room.title = brief(st(v, "title").trim(), 68)
                }
                let id = room.id.clone();
                self.debug_open = false;
                self.s.selected = id.clone();
                self.s.rooms.insert(id.clone(), room);
                self.connect_room(&id);
                self.changed();
                Ok(json!(id))
            }
            "draft" => {
                self.primary(id)?;
                let r = self.s.rooms.get_mut(id).unwrap();
                r.draft = brief(st(v, "text"), 250000);
                self.dirty = true;
                Ok(V::Null)
            }
            "delete" => {
                self.delete_conversation(id, v)?;
                Ok(V::Null)
            }
            "rename" => {
                self.primary(id)?;
                self.rename_conversation(id, st(v, "title"))?;
                Ok(V::Null)
            }
            "pin" => {
                self.primary(id)?;
                let r = self.s.rooms.get_mut(id).unwrap();
                r.pinned = !r.pinned;
                self.changed();
                Ok(V::Null)
            }
            "settings" => {
                let r = self.primary(id)?;
                if !r.active.is_empty()
                    || self
                        .s
                        .outbox
                        .iter()
                        .any(|d| d.room == id && matches!(d.stage.as_str(), "queued" | "sending"))
                {
                    return Err("本轮结束后可修改参数".into());
                }
                let settings = Settings::read(&v["settings"])?;
                self.s.rooms.get_mut(id).unwrap().settings = settings;
                self.connect_room(id);
                self.changed();
                Ok(V::Null)
            }
            "stage" => {
                let name = needed(v, "name")?;
                let lower = name.to_lowercase();
                let file = self.store.add_b64(
                    name,
                    needed(v, "data")?,
                    lower.ends_with(".html") || lower.ends_with(".htm"),
                )?;
                self.store.stage_file(self.desktop_selected(), &file.id)?;
                Ok(json!(file))
            }
            "media" => {
                let key = needed(v, "id")?;
                self.check_file_scope(key)?;
                self.store.data(key).map(V::String)
            }
            "job" => {
                let j = self.s.jobs.get(needed(v, "id")?).ok_or("任务不存在")?;
                Ok(json!(j))
            }
            "page" => {
                let before = v["before"].as_i64().unwrap_or_default();
                let after = v["after"].as_i64().unwrap_or_default();
                let monitor = v["monitor"].as_str();
                if let Some(task) = v["task"].as_str().filter(|_| monitor.is_none()) {
                    return self.store.receipt_page(
                        self.s.room(id)?,
                        task,
                        st(v, "turn"),
                        v["keyEvents"] == true,
                    );
                }
                let room = if let Some(key) = monitor {
                    self.s.monitors.get(key).ok_or("监控不存在")?.room.as_str()
                } else {
                    self.s.room(id)?.id.as_str()
                };
                self.store.display_page(
                    self.s.room(room)?,
                    before,
                    after,
                    monitor,
                    v["keyEvents"] == true,
                )
            }
            "message" => {
                let m = self.store.get(id, needed(v, "id")?).ok_or("消息不存在")?;
                Ok(json!(m))
            }
            "history" => {
                let room = self.s.room(id)?;
                let before = v["before"].as_i64().unwrap_or(i64::MAX);
                let limit = v["limit"].as_i64().unwrap_or(100).clamp(1, 500);
                let rows = self.store.page(room, before, limit)?;
                Ok(
                    json!({"messages":rows.iter().map(|(_,m)|m).collect::<Vec<_>>(),"before":rows.first().map(|r|r.0)}),
                )
            }
            "childDraft" => {
                let child = self.s.rooms.get_mut(id).ok_or("找不到子会话")?;
                if child.parent.is_empty() {
                    return Err("请选择子会话".into());
                }
                child.draft = brief(st(v, "text"), 250000);
                self.dirty = true;
                Ok(V::Null)
            }
            "continueChild" => {
                let child = self.s.room(id)?;
                if child.provider_managed() {
                    return self.forward_native(id, needed(v, "text")?);
                }
                let parent = self.s.room(&child.parent)?.clone();
                let args = json!({"terra_id":id,"prompt":needed(v,"text")?});
                let receipt = self.delegate(&parent, &args, "", &uid())?;
                self.mark_continued(id);
                Ok(receipt)
            }
            "send" => {
                self.primary(id)?;
                let mut files = vec![];
                for f in v["files"].as_array().into_iter().flatten() {
                    if files.len() >= 12 {
                        return Err("每次最多 12 个附件".into());
                    }
                    let file = f.as_str().ok_or("附件 ID 无效")?;
                    self.check_file_scope(file)?;
                    files.push(self.store.media(file)?)
                }
                self.queue(id, st(v, "text"), files, "chat", "")
                    .map(V::String)
            }
            "retry" => {
                self.retry(needed(v, "id")?)?;
                Ok(V::Null)
            }
            "stop" => {
                let r = self.s.room(id)?;
                if r.external || r.active.is_empty() || !self.ready(&r.source) {
                    return Err("没有可停止的轮次".into());
                }
                let src = r.source.clone();
                let params = json!({"threadId":r.thread,"turnId":r.active});
                self.rpc(&src, Op::Interrupt(id.into()), "turn/interrupt", params);
                Ok(V::Null)
            }
            "monitor" => {
                let m = self.s.monitors.get(needed(v, "id")?).ok_or("监控不存在")?;
                Ok(json!(m))
            }
            "stopMonitor" => {
                let key = needed(v, "id")?;
                let owner = self.s.monitors.get(key).ok_or("监控不存在")?.room.clone();
                self.stop_monitor(&owner, key, "已手动停止")?;
                Ok(V::Null)
            }
            "stopJob" => {
                let job = needed(v, "id")?;
                let j = self.s.jobs.get(job).ok_or("任务不存在")?;
                let src = self.s.room(&j.room)?.source.clone();
                if j.state != "running" || !self.ready(&src) {
                    return Err("任务已结束".into());
                }
                self.rpc(
                    &src,
                    Op::StopCommand(job.into()),
                    "command/exec/terminate",
                    json!({"processId":job}),
                );
                Ok(V::Null)
            }
            "resolve" => self.resolve(v),
            "timerInfo" => Ok(json!(self
                .s
                .timers
                .get(needed(v, "id")?)
                .ok_or("定时任务不存在")?)),
            "timer" => {
                self.timer_action(id, needed(v, "id")?, needed(v, "action")?)?;
                Ok(V::Null)
            }
            _ => Err("不支持此操作".into()),
        }
    }
}
