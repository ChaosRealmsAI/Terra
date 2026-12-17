//! Recognition at the two available boundaries. Terra owns explicit background
//! commands. A provider-owned shell has already run when its command is persisted,
//! so it is only indexed, never spawned again or echoed as a second AI turn.
use crate::invocation::{self, Invocation};
use crate::*;

struct Request {
    source: String,
    prompt: String,
    settings: Settings,
    cwd: String,
    resume: String,
    json: bool,
    ephemeral: bool,
}

fn identifier(value: &str) -> Option<String> {
    let s = value.trim();
    (!s.is_empty()
        && s.len() <= 160
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.')))
    .then(|| s.to_owned())
}

fn request(owner: &Room, argv: &[String]) -> Option<Request> {
    let mut call = invocation::parse_on(argv, &owner.source).ok()??;
    if call.args[1..].iter().any(|s| {
        matches!(
            s.as_str(),
            "--help" | "-h" | "-V" | "--version" | "&&" | ";" | "||" | "|" | "&" | ">" | "<"
        )
    }) {
        return None;
    }
    let source = call.source();
    let mut parsed = Request {
        source,
        prompt: String::new(),
        settings: Settings::default(),
        cwd: std::mem::take(&mut call.cwd),
        resume: String::new(),
        json: false,
        ephemeral: false,
    };
    if ai::is_codex_source(&parsed.source) {
        // Keep the managed parser strict. Passive recognition can also accept
        // display/storage flags, but never re-executes them or changes policy.
        let mut clean = vec![call.cli.clone()];
        let mut iter = call.args.iter().skip(1);
        let mut exec = false;
        while let Some(arg) = iter.next() {
            match arg.as_str() {
                "exec" | "e" if !exec => exec = true,
                "--json" => parsed.json = true,
                "--full-auto" | "--oss" | "--quiet" | "--ignore-user-config" | "--ignore-rules" => {
                }
                "--ephemeral" => parsed.ephemeral = true,
                "-o"
                | "--output-last-message"
                | "--output-schema"
                | "-s"
                | "--sandbox"
                | "-a"
                | "--ask-for-approval"
                | "-p"
                | "--profile"
                | "-i"
                | "--image"
                | "--add-dir"
                | "--enable"
                | "--disable" => {
                    iter.next()?;
                }
                "-c" | "--config" => {
                    let setting = iter.next()?;
                    if matches!(
                        setting.split('=').next(),
                        Some("model_reasoning_effort" | "model" | "service_tier")
                    ) {
                        clean.extend([arg.clone(), setting.clone()]);
                    }
                }
                _ => clean.push(arg.clone()),
            }
        }
        if !exec && !clean.iter().any(|s| s == "resume") {
            return None;
        }
        let a = ai::cli_request_on("", &clean, &parsed.source).ok()??;
        parsed.prompt = string(&a, "prompt");
        parsed.resume = string(&a, "session_id");
        if !st(&a, "cwd").is_empty() {
            parsed.cwd = string(&a, "cwd")
        }
        parsed.settings = Settings::read(&a).ok()?;
    } else {
        print_request(&call, &mut parsed)?;
    }
    if parsed.prompt.trim().is_empty() || parsed.prompt.len() > 2_097_152 {
        return None;
    }
    Some(parsed)
}

// A print-mode flag is required. The presence of an executable name or a
// provider-looking JSON object by itself is never evidence of a conversation.
fn print_request(call: &Invocation, parsed: &mut Request) -> Option<()> {
    if !matches!(call.cli.as_str(), "claude" | "gemini" | "agy") {
        return None;
    }
    let mut args = call.args.iter().skip(1);
    let mut prompt = vec![];
    let mut print = false;
    while let Some(arg) = args.next() {
        let (flag, value) = arg
            .split_once('=')
            .map_or((arg.as_str(), None), |(k, v)| (k, Some(v)));
        let mut param = || value.or_else(|| args.next().map(String::as_str));
        match flag {
            "-p" | "--print" | "--prompt" => {
                print = true;
                if let Some(text) = value {
                    prompt.push(text);
                }
            }
            "-m" | "--model" => parsed.settings.model = brief(param()?, 128),
            "--effort" => parsed.settings.effort = brief(param()?, 64),
            "--resume" | "-r" | "--session-id" => parsed.resume = identifier(param()?)?,
            "-o" | "--output-format" => parsed.json = matches!(param()?, "json" | "stream-json"),
            "--json" => parsed.json = true,
            "--cwd" | "--cd" | "-C" => parsed.cwd = param()?.to_owned(),
            "--permission-mode"
            | "--max-turns"
            | "--max-budget-usd"
            | "--input-format"
            | "--system-prompt"
            | "--append-system-prompt"
            | "--approval-mode"
            | "--allowedTools"
            | "--allowed-tools"
            | "--add-dir" => {
                param()?;
            }
            "--dangerously-skip-permissions"
            | "--verbose"
            | "--no-session-persistence"
            | "--yolo"
            | "-y"
            | "--bare"
            | "--include-partial-messages"
            | "--continue"
            | "-c" => {}
            "--" => {
                prompt.extend(args.map(String::as_str));
                break;
            }
            _ if arg.starts_with('-') => return None,
            _ => prompt.push(arg),
        }
    }
    if !print {
        return None;
    }
    parsed.prompt = prompt.join(" ");
    Some(())
}

#[derive(Default)]
struct ResultData {
    thread: String,
    session: String,
    model: String,
    answer: String,
    failure: String,
    events: Vec<V>,
    conflict: bool,
}
impl ResultData {
    fn set_id(&mut self, raw: &str, thread: bool) {
        let Some(value) = identifier(raw) else { return };
        let slot = if thread {
            &mut self.thread
        } else {
            &mut self.session
        };
        if !slot.is_empty() && *slot != value {
            self.conflict = true;
        } else {
            *slot = value
        }
    }
    fn json_row(&mut self, v: &V, codex: bool) {
        if !v.is_object() {
            return;
        }
        let kind = st(v, "type");
        if codex {
            match kind {
                "thread.started" => {
                    if let Ok(tid) = uuid::Uuid::parse_str(st(v, "thread_id")) {
                        self.set_id(&tid.to_string(), true);
                        self.set_id(st(v, "session_id"), false);
                    }
                }
                "item.completed" => {
                    let i = &v["item"];
                    match st(i, "type") {
                        "agent_message" if st(i, "phase") != "commentary" => {
                            self.answer = string(i, "text")
                        }
                        "command_execution" if self.events.len() < 100 => {
                            self.events.push(json!({"type":"commandExecution","id":st(i,"id"),"command":st(i,"command"),"aggregatedOutput":brief(st(i,"aggregated_output"),16000),"exitCode":i["exit_code"],"status":i["status"]}));
                        }
                        _ => {}
                    }
                }
                "turn.failed" | "error" => self.failure = message(v),
                _ => {}
            }
        } else {
            for field in ["session_id", "sessionId", "sessionID"] {
                self.set_id(st(v, field), false)
            }
            if !st(v, "model").is_empty() {
                self.model = brief(st(v, "model"), 128)
            }
            if v["is_error"] == true
                || kind == "error"
                || st(v, "status") == "error"
                || v["error"].is_object()
            {
                self.failure = message(v);
            } else if !st(v, "result").is_empty() {
                self.answer = string(v, "result")
            } else if !st(v, "response").is_empty() {
                self.answer = string(v, "response")
            } else if kind == "message" && st(v, "role") == "assistant" {
                self.answer.push_str(st(v, "content"))
            } else if kind == "assistant" {
                self.answer = v["message"]["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|m| st(m, "type") == "text")
                    .map(|m| st(m, "text"))
                    .collect::<Vec<_>>()
                    .join("\n")
            }
        }
    }
}
fn message(v: &V) -> String {
    [
        st(&v["error"], "message"),
        st(v, "message"),
        st(v, "result"),
        st(v, "error"),
    ]
    .into_iter()
    .find(|s| !s.is_empty())
    .unwrap_or("AI CLI 调用失败")
    .to_owned()
}

fn output(
    source: &str,
    stdout: &str,
    stderr: &str,
    exit: Option<i64>,
    json_output: bool,
) -> ResultData {
    let codex = ai::is_codex_source(source);
    let mut out = ResultData::default();
    let mut last_marker = None;
    if !codex && stdout.trim_start().starts_with('{') && stdout.trim().contains('\n') {
        if let Ok(v) = serde_json::from_str::<V>(stdout.trim()) {
            out.json_row(&v, false)
        }
    }
    for line in stdout.lines().chain(stderr.lines()) {
        let row = line.trim().trim_start_matches('\u{feff}');
        if row.starts_with('{') {
            if let Ok(v) = serde_json::from_str::<V>(row) {
                out.json_row(&v, codex);
            }
        } else if codex && !json_output {
            if let Some(tid) = row
                .strip_prefix("session id:")
                .and_then(|s| uuid::Uuid::parse_str(s.trim()).ok())
            {
                // The text CLI labels its resume handle "session id".
                out.set_id(&tid.to_string(), true);
            } else if let Some(s) = row.strip_prefix("model:") {
                out.model = brief(s.trim(), 128);
            } else if row == "codex" {
                last_marker = Some(String::new());
            } else if row == "tokens used" {
                if let Some(response) = last_marker.take() {
                    out.answer = response
                }
            } else if let Some(buffer) = &mut last_marker {
                buffer.push_str(line);
                buffer.push('\n')
            }
        }
    }
    if !json_output && out.answer.is_empty() && exit == Some(0) {
        if !codex {
            out.answer = stdout.trim().to_owned()
        } else if let Some(s) = last_marker {
            out.answer = s
        }
    }
    if out.conflict {
        out.thread.clear();
        out.session.clear()
    }
    if exit != Some(0) && out.failure.is_empty() {
        let detail = if stderr.trim().is_empty() {
            stdout
        } else {
            stderr
        };
        out.failure = detail
            .lines()
            .rev()
            .map(str::trim)
            .find(|s| !s.is_empty() && !s.starts_with('{'))
            .map(|s| brief(s, 1800))
            .unwrap_or_else(|| "AI CLI 未正常结束".into());
    }
    if !out.failure.is_empty() {
        out.failure = brief(&out.failure, 6000)
    }
    out.answer = brief(out.answer.trim(), 1_048_576);
    out
}

impl Core {
    // Bind a declared resume handle only to a finished child of the
    // same owner, account and host. Never adopt a sibling or an active watch.
    fn cli_room(&self, owner: &Room, req: &Request, handle: &str, title: &str) -> Res<Room> {
        let handle = if !handle.is_empty() {
            handle
        } else {
            &req.resume
        };
        if !handle.is_empty() {
            let mut matches = self.s.rooms.values().filter(|r| {
                r.source == req.source
                    && (r.thread == handle || r.session == handle || r.requested == handle)
            });
            if let Some(known) = matches.next() {
                let resumed_managed = !known.external
                    && !req.resume.is_empty()
                    && handle == known.thread
                    && (req.resume == known.thread || req.resume == known.session);
                if known.parent != owner.id
                    || !(known.cli_observed && known.external || resumed_managed)
                    || !known.active.is_empty()
                    || !matches!(known.state.as_str(), "done" | "failed" | "interrupted")
                    || self.s.outbox.iter().any(|d| d.room == known.id)
                    || known.watch
                    || matches.next().is_some()
                {
                    return Err("该 AI 会话已绑定或正在运行，无法重复关联".into());
                }
                let mut r = known.clone();
                r.cli_observed = true;
                if !req.settings.model.is_empty() {
                    r.effective.model = req.settings.model.clone()
                }
                if !req.settings.effort.is_empty() {
                    r.effective.effort = req.settings.effort.clone()
                }
                return Ok(r);
            }
        }
        let cwd = if req.source.contains('@') {
            if req.cwd.is_empty() {
                String::new()
            } else {
                windows::cwd(&req.cwd, None).unwrap_or_default()
            }
        } else {
            owner
                .task_dir(&req.cwd)
                .unwrap_or_else(|_| owner.cwd.clone())
        };
        let mut room = Room::new(&req.source, &cwd, Settings::default());
        room.effective = req.settings.clone();
        room.parent = owner.id.clone();
        room.session_kind = owner.session_kind;
        room.title = if title.trim().is_empty() {
            brief(req.prompt.lines().next().unwrap_or("AI 任务"), 42)
        } else {
            brief(title.trim(), 72)
        };
        room.cli_observed = true;
        room.external = true;
        Ok(room)
    }
    fn start_cli_round(
        &mut self,
        mut child: Room,
        req: &Request,
        turn: &str,
        call: &str,
        at: Option<i64>,
    ) -> String {
        let task = uid();
        let id = child.id.clone();
        child.active_parent_turn = turn.into();
        child.request_id = call.into();
        child.last_dispatch = task.clone();
        child.active = task.clone();
        child.turn_count += 1;
        child.state = "running".into();
        child.preview = brief(&req.prompt, 130);
        let mut prompt = Message::new(&id, "me", &req.prompt);
        prompt.kind = "dispatch".into();
        prompt.status = "read".into();
        prompt.turn = task.clone();
        prompt.dispatch_id = task.clone();
        prompt.parameters = Some(child.effective.clone());
        if let Some(ts) = at.filter(|v| *v > 0) {
            prompt.at = ts;
            if child.turn_count == 1 {
                child.created = ts
            }
        }
        self.s.rooms.insert(id.clone(), child);
        self.put(&prompt);
        self.touch(&id);
        task
    }
    pub(crate) fn observe_command(
        &mut self,
        id: &str,
        turn: &str,
        item: &V,
        at: Option<i64>,
    ) -> bool {
        let owner = &self.s.rooms[id];
        let key = st(item, "id");
        if key.is_empty() || owner.external || self.s.depth(id) >= 5 {
            return false;
        }
        let Some(argv) = item["command"].as_array().and_then(|a| {
            a.iter()
                .map(|v| v.as_str().map(str::to_owned))
                .collect::<Option<Vec<_>>>()
        }) else {
            return false;
        };
        let Some(mut req) = request(owner, &argv) else {
            return false;
        };
        let mid = format!("shell-ai:{turn}:{key}");
        if self.store.get(id, &mid).is_some() {
            return true;
        }
        let exit = item["exit_code"].as_i64();
        let body = st(item, "aggregated_output");
        let mut parsed = output(&req.source, body, "", exit, req.json);
        if req.ephemeral {
            parsed.thread.clear();
            parsed.session.clear()
        }
        if !req.resume.is_empty()
            && !parsed.thread.is_empty()
            && parsed.thread != req.resume
            && parsed.session != req.resume
        {
            return false;
        }
        let handle = if parsed.thread.is_empty() {
            &parsed.session
        } else {
            &parsed.thread
        };
        if req.cwd.is_empty() && !req.source.contains('@') {
            req.cwd = string(item, "cwd")
        }
        let Ok(child) = self.cli_room(owner, &req, handle, "") else {
            return true;
        };
        let sid = child.id.clone();
        if !child.external && self.loaded.remove(&sid) {
            self.last_active.remove(&sid);
            if self.ready(&child.source) {
                self.rpc(
                    &child.source,
                    Op::Detach(sid.clone()),
                    "thread/unsubscribe",
                    json!({"threadId":child.thread}),
                );
            }
        }
        let task = self.start_cli_round(child, &req, turn, key, at);
        self.commit_cli(&sid, &task, parsed, Some(&mid));
        let r = &self.s.rooms[&sid];
        if r.external && !r.thread.is_empty() && windows::route(&r.source).is_some() {
            self.remote.discovered.insert(sid, now() + 18000);
        }
        true
    }

    pub(crate) fn try_cli_ai(
        &mut self,
        owner: &Room,
        a: &V,
        call: &str,
        turn: &str,
    ) -> Res<Option<V>> {
        let argv: Vec<String> = if !a["argv"].is_null() {
            serde_json::from_value(a["argv"].clone()).map_err(|_| "命令参数无效")?
        } else if !st(a, "command").trim().is_empty() {
            invocation::tokens(st(a, "command"), false)?
        } else {
            return Ok(None);
        };
        let Some(mut req) = request(owner, &argv) else {
            return Ok(None);
        };
        if ai::is_codex_source(&req.source) {
            return Ok(None);
        }
        if !st(a, "prompt").trim().is_empty()
            || !a["argv"].is_null() && !st(a, "command").trim().is_empty()
            || [
                "source",
                "model",
                "effort",
                "fast",
                "terra_id",
                "session_id",
            ]
            .iter()
            .any(|k| !a[k].is_null())
        {
            return Err("第三方 AI 的模型、续聊等参数应直接放在原 CLI 命令中".into());
        }
        let cwd = owner.task_dir(st(a, "cwd"))?;
        if req.cwd.is_empty() && !req.source.contains('@') {
            req.cwd = cwd.clone()
        }
        let child = self.cli_room(owner, &req, "", st(a, "title"))?;
        let id = child.id.clone();
        let mut event = Message::event(
            &owner.id,
            "dispatch",
            format!("已派发 AI · {}", child.title),
        );
        let task = self.start_cli_round(child, &req, turn, call, None);
        event.link = id.clone();
        event.dispatch_id = task.clone();
        self.put(&event);
        let mut params = json!({"processId":task,"command":argv,"cwd":cwd,"streamStdoutStderr":false,"outputBytesCap":2_097_152});
        if let Some(seconds) = a["timeout_seconds"].as_u64() {
            params["timeoutMs"] = json!(seconds.saturating_mul(1000))
        } else {
            params["disableTimeout"] = json!(true)
        }
        self.rpc(
            &owner.source,
            Op::CliAi(id.clone(), task.clone(), req.json),
            "command/exec",
            params,
        );
        Ok(Some(self.s.rooms[&id].with_ids(json!({"type":"ai","origin":"cli","source":req.source,"task_id":task,"dispatch_id":task,"owner_terra_id":owner.id,"status":"dispatched","delivery":"The command runs once. The result and any provider session ID return here automatically. Use the original CLI resume flag for a follow-up."}))))
    }
    pub(crate) fn finish_cli_ai(
        &mut self,
        id: &str,
        task: &str,
        exit: Option<i64>,
        stdout: &str,
        stderr: &str,
        json_output: bool,
    ) {
        let Some(r) = self
            .s
            .rooms
            .get(id)
            .filter(|r| r.active == task && r.cli_observed)
        else {
            return;
        };
        let parsed = output(&r.source, stdout, stderr, exit, json_output);
        self.commit_cli(id, task, parsed, None)
    }

    fn commit_cli(&mut self, id: &str, task: &str, mut data: ResultData, foreground: Option<&str>) {
        let r = &self.s.rooms[id];
        let collision = self.s.rooms.values().any(|other| {
            other.id != id
                && other.source == r.source
                && ((!data.thread.is_empty() && other.thread == data.thread)
                    || (!data.session.is_empty() && other.session == data.session))
        });
        if collision
            || data.conflict
            || !r.session.is_empty() && !data.session.is_empty() && r.session != data.session
        {
            data.session.clear();
            data.thread.clear();
            data.failure = "CLI 返回的会话标识不唯一或与原会话不符，已停止关联。".into();
        }
        let r = self.s.rooms.get_mut(id).unwrap();
        if !data.thread.is_empty() {
            r.thread = data.thread
        }
        if !data.session.is_empty() {
            r.session = data.session
        }
        if !data.model.is_empty() {
            r.effective.model = data.model
        }
        if let Some(info) = r.recorded_identity() {
            r.session = string(&info, "sessionId");
            r.set_provider_path(&info);
            if !st(&info, "cwd").is_empty() {
                r.cwd = string(&info, "cwd")
            }
        }
        let failed = !data.failure.is_empty();
        let state = if failed { "failed" } else { "done" };
        let answer = if failed {
            data.failure
        } else if data.answer.is_empty() {
            "命令已结束，记录中未包含最终答复。".into()
        } else {
            data.answer
        };
        r.state = state.into();
        r.last_done = task.into();
        r.active.clear();
        r.last_answer = registry::summary(&answer);
        r.preview = brief(&answer, 130);
        r.notified = task.into();
        let mut event = Message::event(
            &r.parent,
            if failed { "failure" } else { "done" },
            format!("{} · {}", r.title, if failed { "失败" } else { "已完成" }),
        );
        event.turn = r.active_parent_turn.clone();
        event.link = id.into();
        event.dispatch_id = task.into();
        event.detail = r.last_answer.clone();
        for x in data.events {
            self.item(id, task, &x, true, false)
        }
        let mut msg = if failed {
            let mut m = Message::event(id, "error", "AI CLI 调用失败");
            m.detail = answer.clone();
            m
        } else {
            let mut m = Message::new(id, "ai", &answer);
            m.kind = "final_answer".into();
            m
        };
        msg.status = state.into();
        msg.turn = task.into();
        self.put(&msg);
        self.touch(id);
        if let Some(mid) = foreground {
            // The owning shell already delivered this result to the coordinator.
            event.id = mid.into();
            self.put(&event);
        } else {
            self.child_result_turn(id, task, state, &answer, &[task.to_owned()]);
        }
    }
}
