use crate::ai::cli_request_on;
use crate::specs::needed;
use crate::*;
use chrono::{Local, TimeZone};
impl Core {
    pub(crate) fn tool_reply(&mut self, src: &str, room: &str, rid: V, p: &V, result: Res<V>) {
        let (ok, value) = match result {
            Ok(v) => (true, v),
            Err(e) => (false, json!({"error":e})),
        };
        let body =
            json!({"success":ok,"contentItems":[{"type":"inputText","text":value.to_string()}]});
        let call = st(p, "callId");
        if !call.is_empty() {
            if let Err(e) = self.store.save_call(src, room, call, &body) {
                self.failures.push(e);
                return;
            }
        }
        self.answer(src, rid, body);
    }
    pub(crate) fn tool_call(&mut self, src: &str, room: &str, rid: V, p: &V, approved: bool) {
        let call = st(p, "callId");
        if let Some(v) = self.store.call(src, room, call) {
            self.answer(src, rid, v);
            return;
        }
        let tool = crate::specs::tool_name(st(p, "tool"));
        if (tool == "terra-background"
            || tool == "terra-monitor" && st(&p["arguments"], "action") == "start")
            && !approved
            && self
                .profiles
                .get(src)
                .is_none_or(|p| p.approvals != "never")
        {
            self.ask(src, rid, room, "background", p);
            return;
        }
        if tool == "terra-read-session" && p["arguments"]["artifact_id"].is_string() {
            if let Err(e) = self.read_artifact(src, rid.clone(), room, p) {
                self.tool_reply(src, room, rid, p, Err(e))
            }
            return;
        }
        let result = self.perform(room, tool, &p["arguments"], call, st(p, "turnId"));
        self.tool_reply(src, room, rid, p, result)
    }
    fn perform(&mut self, room: &str, tool: &str, a: &V, call: &str, turn: &str) -> Res<V> {
        let r = self.s.room(room)?.clone();
        if r.external {
            return Err("该会话由 CLI 自行管理".into());
        }
        if tool != "terra-attach" && self.s.depth(room) >= 5 {
            return Err("已达到嵌套调度上限，请将结果返回上一级".into());
        }
        if call.is_empty() {
            return Err("缺少工具调用 ID".into());
        }
        match tool {
            "terra-attach" => {
                if windows::route(&r.source).is_some() {
                    return Err("Windows 附件需先传回本机，不可直接引用 Mac 文件".into());
                }
                let file = self
                    .store
                    .workspace_file(&r.cwd, needed(a, "path")?, false)?;
                let mut m = Message::new(room, "ai", "");
                m.turn = turn.into();
                m.id = format!("attach-{call}");
                m.kind = file.kind.clone();
                m.file = Some(file.clone());
                self.put(&m);
                self.touch(room);
                if let Some(r) = self.s.rooms.get_mut(room) {
                    r.preview = format!("[附件] {}", file.name)
                }
                Ok(json!({"attached":file.name}))
            }
            "terra-register-session" => self.register(&r, a, call),
            "terra-read-session" => self.read_registered(room, a),
            "terra-notifications" => self.store.notification_page(room, a),
            "terra-subagent" => {
                if let Some(receipt) = self.try_cli_ai(&r, a, call, turn)? {
                    return Ok(receipt);
                }
                self.delegate(&r, a, turn, call)
            }
            "terra-background" => {
                let title = brief(needed(a, "title")?, 72);
                let argv: Vec<String> = serde_json::from_value(a["argv"].clone())
                    .map_err(|_| "请提供命令参数数组 argv")?;
                if argv.is_empty() || argv.iter().any(|s| s.contains('\0')) || argv[0].is_empty() {
                    return Err("命令参数无效".into());
                }
                if argv[0] == "terra" && argv.get(1).is_some_and(|s| s == "notifications") {
                    let arg: V = serde_json::from_str(argv.get(2).ok_or("缺少通知查询参数")?)
                        .map_err(|_| "请传入 JSON 参数")?;
                    return self.store.notification_page(room, &arg);
                }
                if argv[0] == "terra" && argv.get(1).is_some_and(|s| s == "monitor") {
                    let operation = argv.get(2).map(String::as_str).unwrap_or("list");
                    let mut args = match operation {
                        "start" if argv.len() == 4 && argv[3].trim_start().starts_with('{') => {
                            serde_json::from_str(&argv[3])
                                .map_err(|_| "监控参数必须为 JSON 对象")?
                        }
                        "start" if argv.len() > 3 => json!({"argv":&argv[3..]}),
                        "list" => json!({}),
                        "stop" => json!({"monitor_id":argv.get(3)}),
                        _ => return Err("请使用 terra monitor start、list 或 stop".into()),
                    };
                    if !args.is_object() {
                        return Err("监控参数应为对象".into());
                    }
                    args["title"] = json!(title);
                    args["action"] = json!(operation);
                    if args["cwd"].is_null() {
                        args["cwd"] = a["cwd"].clone()
                    }
                    return self.monitor_tool(&r, &args, call);
                }
                if let Some(mut params) = cli_request_on(&title, &argv, &r.source)? {
                    if params["cwd"].is_null() && windows::route(st(&params, "source")).is_none() {
                        params["cwd"] = a["cwd"].clone()
                    }
                    return self.delegate(&r, &params, turn, call);
                }
                if let Some(receipt) = self.try_cli_ai(&r, a, call, turn)? {
                    return Ok(receipt);
                }
                let cwd = r.task_dir(st(a, "cwd"))?;
                let id = uid();
                let task = Task {
                    id: id.clone(),
                    room: room.into(),
                    title: title.clone(),
                    command: argv,
                    cwd,
                    state: "running".into(),
                    started: now(),
                    request_id: call.into(),
                    parent_turn: turn.into(),
                    ..Default::default()
                };
                let mut params = json!({"processId":id,"command":task.command,"cwd":task.cwd,"streamStdoutStderr":true,"outputBytesCap":2_097_152});
                if let Some(n) = a["timeout_seconds"].as_u64() {
                    params["timeoutMs"] = json!(n.saturating_mul(1000))
                } else {
                    params["disableTimeout"] = json!(true)
                }
                self.s.jobs.insert(id.clone(), task);
                self.rpc(&r.source, Op::Command(id.clone()), "command/exec", params);
                self.event(
                    room,
                    "dispatch",
                    format!("已派发 · {title}"),
                    "后台命令",
                    &id,
                );
                Ok(
                    json!({"dispatch_id":id,"task_id":id,"owner_terra_id":room,"type":"command","job_id":id,"status":"running","completion":"Terra will automatically deliver the exit status and output to this thread."}),
                )
            }
            "terra-monitor" => self.monitor_tool(&r, a, call),
            "terra-loop" => {
                let local = st(a, "terra_id").trim();
                let remote = st(a, "session_id").trim();
                let target = if (local.is_empty() || local == room)
                    && (remote.is_empty()
                        || remote == r.thread
                        || remote == r.session
                        || local.is_empty() && remote == room)
                {
                    room.to_owned()
                } else {
                    self.s
                        .resolve_child(room, a)
                        .ok_or("目标会话不明确，请使用当前调度者或子会话的 Terra ID")?
                };
                if self.s.room(&target)?.external {
                    return Err("外部会话需要先由 Terra 接管，才能设置定时提醒".into());
                }
                let timer = Timer::build(room, &target, a, call, now())?;
                let id = timer.id.clone();
                let title = timer.title.clone();
                let next = Local
                    .timestamp_millis_opt(timer.next)
                    .single()
                    .ok_or("时间无效")?
                    .to_rfc3339();
                self.s.timers.insert(id.clone(), timer);
                self.event(
                    room,
                    "schedule",
                    format!("已设置定时任务 · {title}"),
                    &next,
                    &id,
                );
                Ok(
                    json!({"dispatch_id":id,"task_id":id,"owner_terra_id":room,"type":"timer","timer_id":id,"target_terra_id":target,"next":next,"requires":"Terra must be running"}),
                )
            }
            "terra-tasks" => {
                let act = st(a, "action");
                if !act.is_empty() && act != "list" {
                    let id = needed(a, "timer_id")?;
                    self.timer_action(room, id, act)?;
                    return Ok(json!({"timer_id":id,"task_id":id,"action":act}));
                }
                Ok(self.task_page(room, a, false))
            }
            _ => Err("未知的 Terra 工具".into()),
        }
    }
    pub(crate) fn finish_job(&mut self, id: &str, exit: Option<i64>, tail: &str) {
        let Some(job) = self.s.jobs.get_mut(id) else {
            return;
        };
        if job.state != "running" {
            return;
        }
        let mut bytes = self.output.remove(id).unwrap_or_default();
        bytes.extend_from_slice(tail.as_bytes());
        let truncated = bytes.len() > 32000;
        let raw = &bytes[bytes.len().saturating_sub(32000)..];
        let output = format!(
            "{}{}",
            if truncated { "…\n" } else { "" },
            String::from_utf8_lossy(raw)
        );
        job.output = output.clone();
        job.exit = exit;
        job.ended = now();
        job.state = if exit == Some(0) { "done" } else { "failed" }.into();
        let room = job.room.clone();
        let label = if exit == Some(0) {
            "已完成"
        } else {
            "执行失败"
        };
        let title = format!("{} · {label}", job.title);
        let content = json!({"type":"command","title":job.title,"job_id":id,"exit_code":exit,"status":job.state,"parent_turn_id":job.parent_turn});
        self.inject(
            &room,
            if exit == Some(0) { "done" } else { "failure" },
            &title,
            &output,
            id,
            content,
        );
    }
    pub(crate) fn timer_action(&mut self, room: &str, id: &str, action: &str) -> Res<()> {
        let t = self
            .s
            .timers
            .get_mut(id)
            .filter(|t| t.room == room)
            .ok_or("找不到定时任务")?;
        if t.cancelled != 0 || t.next == 0 {
            return Err("该定时任务已结束".into());
        }
        let title = t.title.clone();
        let verb = match action {
            "pause" => {
                t.enabled = false;
                "已暂停"
            }
            "resume" => {
                if t.next <= now() {
                    t.advance(now())
                } else {
                    t.enabled = true
                }
                if !t.enabled {
                    return Err("单次任务时间已过".into());
                }
                "已恢复"
            }
            "cancel" => {
                t.enabled = false;
                t.next = 0;
                t.cancelled = now();
                "已取消"
            }
            _ => return Err("无效操作".into()),
        };
        self.event(room, "schedule", format!("{verb} · {title}"), "", id);
        Ok(())
    }
    pub(crate) fn due(&mut self, t: i64) {
        let mut send = vec![];
        for task in self
            .s
            .timers
            .values_mut()
            .filter(|a| a.enabled && a.next <= t)
        {
            task.last = t;
            // A sleeping machine catches up at most once; keep the original interval phase.
            task.advance(t);
            send.push(task.clone())
        }
        for t in send {
            let input = json!({"type":"timer","status":"triggered","timer_id":t.id,"title":t.title,"scheduled_by_terra_id":t.room,"target_terra_id":t.target});
            self.inject(
                &t.target,
                "timer",
                &format!("定时提醒 · {}", t.title),
                &t.prompt,
                &t.id,
                input,
            );
            if t.room != t.target {
                self.event(
                    &t.room,
                    "schedule",
                    format!("已提醒子会话 · {}", t.title),
                    &t.prompt,
                    &t.id,
                )
            }
        }
    }
}

// Keep list calls small even when the session has hundreds of past jobs. Current
// work comes first. IDs are the same ones returned from the dispatch calls.
impl Core {
    pub(crate) fn task_page(&self, room: &str, args: &V, monitors_only: bool) -> V {
        use std::cmp::Reverse;
        let mut rows = Vec::new();
        if !monitors_only {
            for r in self.s.rooms.values().filter(|c| c.parent == room) {
                rows.push((
                    matches!(r.state.as_str(), "running" | "queued" | "waiting"),
                    r.at,
                    "children",
                    &r.id,
                ));
            }
            for j in self.s.jobs.values().filter(|j| j.room == room) {
                rows.push((j.state == "running", j.started, "jobs", &j.id));
            }
            for a in self.s.timers.values().filter(|t| t.room == room) {
                rows.push((a.enabled, a.start, "timers", &a.id));
            }
        }
        for m in self.s.monitors.values().filter(|m| m.room == room) {
            rows.push((m.live(), m.started, "monitors", &m.id));
        }
        rows.sort_by_key(|r| (Reverse(r.0), Reverse(r.1)));
        let total = rows.len();
        let limit = args["limit"].as_u64().unwrap_or(12).clamp(1, 20) as usize;
        let cursor = (args["cursor"].as_u64().unwrap_or(0) as usize).min(total);
        let next = cursor + limit;
        let mut response = json!({"owner_terra_id":room,"total":total,"next_cursor":if next<total{Some(next)}else{None},
            "children":[],"jobs":[],"monitors":[],"timers":[]});
        for (_, _, kind, id) in rows.into_iter().skip(cursor).take(limit) {
            let item = match kind {
                "children" => {
                    let r = &self.s.rooms[id];
                    let receipt = r.latest_task(&self.s.outbox);
                    r.with_ids(json!({"task_id":receipt,"dispatch_id":receipt,"source":r.source,"origin":r.origin(),"title":r.title,"state":r.state,"model":r.effective.model,"effort":r.effective.effort,"last":brief(&r.preview,140)}))
                }
                "jobs" => {
                    let j = &self.s.jobs[id];
                    json!({"job_id":id,"task_id":id,"dispatch_id":id,"title":j.title,"state":j.state,"exit":j.exit})
                }
                "timers" => {
                    let t = &self.s.timers[id];
                    json!({"timer_id":id,"task_id":id,"dispatch_id":id,"title":t.title,"next_ms":t.next,"enabled":t.enabled,"cancelled":t.cancelled>0,"target_terra_id":t.target})
                }
                _ => {
                    let m = &self.s.monitors[id];
                    json!({"monitor_id":id,"id":id,"task_id":id,"dispatch_id":id,"title":m.title,"state":m.state,"events":m.events,"batches":m.batches})
                }
            };
            response[kind].as_array_mut().unwrap().push(item);
        }
        response
    }
}
