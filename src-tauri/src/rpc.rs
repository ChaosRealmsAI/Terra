use crate::*;
impl Core {
    pub(crate) fn start(&mut self, src: &str) -> Res<()> {
        if windows::route(src).is_some() {
            if !self.launches.contains_key(src) {
                self.launches.insert(src.to_owned(), Launch::windows(src)?);
            }
        } else {
            valid_source(src)?;
        }
        if self.links.contains_key(src) {
            return Ok(());
        }
        if self.retry_after.get(src).is_some_and(|n| *n > now()) {
            return Err("CLI 正在重新连接，请稍后重试".into());
        }
        self.seq += 1;
        let launch = self.launches.get(src).ok_or("未找到启动配置")?;
        let link = match Link::spawn(src, launch, self.tx.clone(), self.seq) {
            Ok(l) => l,
            Err(e) => {
                self.error_profile(src, &e);
                self.retry_after.insert(src.into(), now() + 10_000);
                return Err(e);
            }
        };
        self.links.insert(src.into(), link);
        let p = self.profiles.entry(src.into()).or_default();
        p.mode = "connecting".into();
        p.skill_ready = None;
        p.workspace_defaults.clear();
        p.detail.clear();
        self.rpc(
            src,
            Op::Init,
            "initialize",
            json!({
              "clientInfo":{"name":"terra","title":"Terra","version":env!("CARGO_PKG_VERSION")},
              "capabilities":{"experimentalApi":true}
            }),
        );
        self.notice = true;
        Ok(())
    }
    // Await registration before the first thread/start. This affects only
    // the private App Server connection and never writes the user's config.
    fn initialized(&mut self, src: &str, has_skill: bool) {
        let Some(link) = self.links.get_mut(src) else {
            return;
        };
        if link.ready {
            return;
        }
        link.ready = true;
        let p = self.profiles.entry(src.into()).or_default();
        p.mode = "ready".into();
        p.skill_ready = Some(has_skill);
        let requested = std::mem::take(&mut p.wanted_config);
        p.detail.clear();
        self.rpc(
            src,
            Op::Account,
            "account/read",
            json!({"refreshToken":false}),
        );
        self.rpc(src, Op::Models, "model/list", json!({"limit":100}));
        self.refresh_config(src, "");
        for cwd in requested {
            self.refresh_config(src, &cwd);
        }
        if self.quota_wanted.remove(src) {
            self.refresh_quota(src)
        }
        self.notice = true;
    }
    pub(crate) fn connect_room(&mut self, id: &str) {
        let Some(r) = self.s.rooms.get(id) else {
            return;
        };
        let (src, cwd) = (r.source.clone(), r.cwd.clone());
        if self.start(&src).is_ok() {
            self.refresh_config(&src, &cwd);
        }
    }
    pub(crate) fn refresh_config(&mut self, src: &str, cwd: &str) {
        if !self.ready(src) {
            self.profiles
                .entry(src.into())
                .or_default()
                .wanted_config
                .insert(cwd.into());
            return;
        }
        if self
            .pending
            .values()
            .any(|p| p.source == src && matches!(&p.op, Op::Config(path) if path==cwd))
        {
            return;
        }
        let mut params = json!({"includeLayers":false});
        if !cwd.is_empty() {
            params["cwd"] = json!(cwd);
        }
        self.rpc(src, Op::Config(cwd.into()), "config/read", params);
    }
    pub(crate) fn ready(&self, src: &str) -> bool {
        self.links.get(src).is_some_and(|l| l.ready)
    }
    pub(crate) fn rpc(&mut self, src: &str, op: Op, method: &str, params: V) {
        self.seq += 1;
        let id = self.seq;
        self.pending.insert(
            id,
            Flight {
                source: src.into(),
                op,
                at: now(),
            },
        );
        self.buffered
            .push((src.into(), json!({"id":id,"method":method,"params":params})));
    }
    pub(crate) fn answer(&mut self, src: &str, id: V, result: V) {
        self.buffered
            .push((src.into(), json!({"id":id,"result":result})))
    }
    pub(crate) fn error_profile(&mut self, src: &str, e: &str) {
        let p = self.profiles.entry(src.into()).or_default();
        p.mode = "error".into();
        p.detail = brief(e, 600);
        self.notice = true;
    }
    pub(crate) fn refresh_quotas(&mut self) {
        for src in ai::SOURCES {
            self.retry_after.remove(src);
            self.refresh_quota(src)
        }
    }
    pub(crate) fn refresh_quota(&mut self, src: &str) {
        if !self.ready(src) {
            self.quota_wanted.insert(src.into());
            let _ = self.start(src);
            return;
        }
        if !self
            .pending
            .values()
            .any(|f| f.source == src && matches!(f.op, Op::Quota))
        {
            self.rpc(src, Op::Quota, "account/rateLimits/read", json!({}));
        }
    }
    fn got_quota(&mut self, src: &str, x: &V) {
        let p = self.profiles.entry(src.into()).or_default();
        if let Some(w) = ["primary", "secondary"]
            .iter()
            .map(|k| &x[*k])
            .find(|v| v["windowDurationMins"].as_i64() == Some(10080))
        {
            p.weekly =
                json!({"used":w["usedPercent"],"resetsAt":w["resetsAt"],"plan":x["planType"]});
            p.quota_error.clear();
            p.last_refresh = now();
        } else {
            p.quota_error = "该来源没有返回周额度".into()
        }
        self.notice = true;
    }
    pub(crate) fn wire_message(&mut self, src: &str, v: V) -> Res<()> {
        if let Some(method) = v["method"].as_str() {
            if !v["id"].is_null() {
                self.server_request(src, method, &v["id"], &v["params"]);
                return Ok(());
            }
            match method {
                "account/rateLimits/updated" => {
                    let rates = &v["params"]["rateLimits"];
                    if matches!(st(rates, "limitId"), "" | "codex") {
                        self.got_quota(src, rates)
                    }
                }
                "account/updated" => self.rpc(
                    src,
                    Op::Account,
                    "account/read",
                    json!({"refreshToken":false}),
                ),
                "serverRequest/resolved" => {
                    let rid = &v["params"]["requestId"];
                    let mut resolved = vec![];
                    self.waiting.retain(|_, q| {
                        if q.source == src && q.rid == *rid {
                            resolved.push(q.room.clone());
                            false
                        } else {
                            true
                        }
                    });
                    for id in resolved {
                        self.unwait(&id)
                    }
                    self.notice = true;
                }
                _ => self.notification(src, method, &v["params"]),
            }
            return Ok(());
        }
        let Some(id) = v["id"].as_u64() else {
            return Ok(());
        };
        if !self.pending.get(&id).is_some_and(|f| f.source == src) {
            return Ok(());
        }
        let Some(f) = self.pending.remove(&id) else {
            return Ok(());
        };
        if !v["error"].is_null() {
            let message = rpc_error(&v["error"]);
            self.reject(src, f.op, &message, false);
            return Ok(());
        }
        let x = &v["result"];
        match f.op {
            Op::Init => {
                self.buffered
                    .push((src.into(), json!({"method":"initialized"})));
                if windows::route(src).is_some() {
                    if st(x, "platformOs") != "windows" || st(x, "codexHome").is_empty() {
                        self.disconnected(src, "未连接到预期的 Windows Codex 服务");
                        return Ok(());
                    }
                    self.remote
                        .roots
                        .insert(src.into(), windows::drive_path(st(x, "codexHome")).into());
                    // A local bundle path is not available on the other host.
                    // The regular additionalContext guidance still travels with the turn.
                    self.initialized(src, false);
                } else if let Some(root) = crate::specs::skill_root() {
                    self.rpc(
                        src,
                        Op::SkillRoots,
                        "skills/extraRoots/set",
                        json!({"extraRoots":[root]}),
                    );
                } else {
                    self.initialized(src, false)
                }
            }
            Op::SkillRoots => self.rpc(
                src,
                Op::SkillList,
                "skills/list",
                json!({"cwds":[home()],"forceReload":true}),
            ),
            Op::SkillList => self.initialized(src, crate::specs::skill_enabled(x)),
            Op::Account => {
                let p = self.profiles.entry(src.into()).or_default();
                p.login = if x["account"].is_null() {
                    "需要登录".into()
                } else {
                    string(&x["account"], "type")
                };
                self.notice = true;
            }
            Op::Models => {
                let p = self.profiles.entry(src.into()).or_default();
                let models:Vec<_>=x["data"].as_array().into_iter().flatten().filter(|m|!m["hidden"].as_bool().unwrap_or(false)).map(|m|{
     let efforts:Vec<_>=m["supportedReasoningEfforts"].as_array().into_iter().flatten().filter_map(|e|e["reasoningEffort"].as_str()).collect();
     let fast=m["serviceTiers"].as_array().into_iter().flatten().any(|v|st(v,"id")=="priority")||m["additionalSpeedTiers"].as_array().into_iter().flatten().any(|v|v=="fast");
     json!({"id":m["model"].as_str().unwrap_or(st(m,"id")),"name":m["displayName"],"default":m["isDefault"],"efforts":efforts,"effort":m["defaultReasoningEffort"],"fast":fast})
    }).collect();
                p.models = json!(models);
                self.notice = true;
            }
            Op::Config(cwd) => {
                let c = &x["config"];
                let p = self.profiles.entry(src.into()).or_default();
                let defaults = Settings {
                    model: string(c, "model"),
                    effort: string(c, "model_reasoning_effort"),
                    fast: c["service_tier"]
                        .as_str()
                        .map(|s| matches!(s, "priority" | "fast" | "ultrafast")),
                };
                if cwd.is_empty() {
                    p.defaults = defaults;
                } else {
                    p.workspace_defaults.insert(cwd, defaults);
                }
                p.approvals = string(c, "approval_policy");
                p.sandbox = string(c, "sandbox_mode");
                self.notice = true;
            }
            Op::Quota => self.got_quota(src, &x["rateLimits"]),
            Op::WindowsFile(id, offset) => self.remote_read_done(&id, offset, Ok(x)),
            Op::WindowsPath(id) => self.remote_location(&id, Ok(&x["thread"])),
            Op::NativeInfo(id) => self.native_info(&id, &x["thread"]),
            Op::Thread(sid, resume) => self.opened(&sid, resume, x),
            Op::Send(mid, steer) => self.delivered(
                &mid,
                if steer {
                    st(x, "turnId")
                } else {
                    st(&x["turn"], "id")
                },
            ),
            Op::Monitor(id) => self.monitor_done(
                &id,
                x["exitCode"].as_i64(),
                st(x, "stdout"),
                st(x, "stderr"),
            ),
            Op::StopMonitor(_) => {}
            Op::CliAi(id, task, json_output) => self.finish_cli_ai(
                &id,
                &task,
                x["exitCode"].as_i64(),
                st(x, "stdout"),
                st(x, "stderr"),
                json_output,
            ),
            Op::Command(job) => {
                let output = format!(
                    "{}{}{}",
                    st(x, "stdout"),
                    if !st(x, "stdout").is_empty() && !st(x, "stderr").is_empty() {
                        "\n"
                    } else {
                        ""
                    },
                    st(x, "stderr")
                );
                self.finish_job(&job, x["exitCode"].as_i64(), &output)
            }
            Op::Image(sid, mid) => self.fetched_image(&sid, &mid, x),
            Op::History(sid, page, cursor) => self.history_received(&sid, page, cursor, x),
            Op::Find(sid) => self.found(src, &sid, x),
            Op::Interrupt(_) | Op::StopCommand(_) | Op::Detach(_) => {}
        }
        Ok(())
    }
    pub(crate) fn reject(&mut self, src: &str, op: Op, e: &str, unknown: bool) {
        match op {
            Op::Init => self.disconnected(src, e),
            Op::SkillRoots | Op::SkillList => self.initialized(src, false),
            Op::Quota => {
                self.profiles.entry(src.into()).or_default().quota_error = e.into();
                self.notice = true;
            }
            Op::Config(cwd) => {
                let p = self.profiles.entry(src.into()).or_default();
                p.workspace_defaults.remove(&cwd);
                p.detail = e.into();
                self.notice = true;
            }
            Op::Models | Op::Account => {
                self.profiles.entry(src.into()).or_default().detail = e.into();
                self.notice = true;
            }
            Op::Thread(id, resume) => {
                self.opening.remove(&id);
                self.loaded.remove(&id);
                if let Some(r) = self.s.rooms.get_mut(&id) {
                    if resume
                        && r.turn_count == 0
                        && r.active.is_empty()
                        && e.contains("no rollout")
                    {
                        r.thread.clear();
                        r.session.clear();
                        self.changed();
                        return;
                    }
                }
                self.fail_room(&id, e);
            }
            Op::Send(id, steer) => {
                let text = e.to_lowercase();
                let stale = [
                    "no active turn",
                    "no turn in progress",
                    "turn is not active",
                    "turn has already completed",
                    "turn not found",
                    "active turn mismatch",
                    "no active task",
                    "turn has ended",
                ]
                .iter()
                .any(|s| text.contains(s));
                if steer && !unknown && stale {
                    if let Some(d) = self
                        .s
                        .outbox
                        .iter_mut()
                        .find(|d| d.id == id && d.stage == "sending")
                    {
                        d.stage = "queued".into();
                        if let Some(r) = self.s.rooms.get_mut(&d.room) {
                            r.active.clear();
                        }
                        self.changed()
                    }
                } else {
                    self.fail_send(&id, e, unknown)
                }
            }
            Op::Monitor(id) => self.monitor_done(&id, None, "", e),
            Op::StopMonitor(id) => self.stop_monitor_error(&id, e),
            Op::CliAi(id, task, json_output) => {
                self.finish_cli_ai(&id, &task, None, "", e, json_output)
            }
            Op::Command(id) => self.finish_job(&id, None, e),
            Op::Image(id, mid) => {
                if let Some(mut m) = self.store.get(&id, &mid) {
                    m.status = "failed".into();
                    m.kind = "error".into();
                    m.text = "绘画结果读取失败".into();
                    m.detail = format!("图片读取失败 · {e}");
                    self.put(&m);
                }
            }
            Op::Interrupt(id) => self.event(&id, "error", "停止失败", e, ""),
            Op::StopCommand(id) => {
                if let Some(j) = self.s.jobs.get(&id) {
                    self.event(&j.room.clone(), "error", "后台任务停止失败", e, &id)
                }
            }
            // Optional metadata may lag a just-created agent. Retry at completion.
            Op::WindowsFile(id, offset) => self.remote_read_done(&id, offset, Err(e.into())),
            Op::WindowsPath(id) => self.remote_location(&id, Err(e.into())),
            Op::NativeInfo(_) => {}
            Op::History(id, _, _) | Op::Find(id) => self.lookup_failed(&id, e),
            Op::Detach(id) => {
                let _ = id;
            }
        }
    }
    pub(crate) fn disconnected(&mut self, src: &str, reason: &str) {
        if let Some(link) = self.links.remove(src) {
            thread::spawn(move || link.stop());
        }
        self.retry_after.insert(src.into(), now() + 2500);
        self.buffered.retain(|(s, _)| s != src);
        let mut flights = Vec::new();
        self.pending.retain(|_, f| {
            if f.source == src {
                flights.push(f.op.clone());
                false
            } else {
                true
            }
        });
        self.waiting.retain(|_, q| q.source != src);
        for op in flights {
            if !matches!(op, Op::Init) {
                self.reject(src, op, reason, true)
            }
        }
        let ids: Vec<_> = self
            .s
            .rooms
            .values()
            .filter(|r| r.source == src)
            .map(|r| r.id.clone())
            .collect();
        for id in ids {
            self.loaded.remove(&id);
            self.opening.remove(&id);
            let room = &self.s.rooms[&id];
            if !room.external && !room.active.is_empty()
                || room.provider_managed() && matches!(room.state.as_str(), "running" | "waiting")
            {
                if room.journal.is_some() {
                    self.journals.drain(&id, reason);
                } else {
                    self.mark_interrupted(&id, reason);
                }
            }
            self.fail_room(&id, reason);
        }
        self.error_profile(src, reason);
    }
}
fn rpc_error(e: &V) -> String {
    let main = e["message"].as_str().unwrap_or("Codex 请求失败");
    let detail = st(&e["data"], "message");
    brief(
        &if detail.is_empty() || detail == main {
            main.to_string()
        } else {
            format!("{main} · {detail}")
        },
        1800,
    )
}
