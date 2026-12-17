use crate::*;
impl Core {
    pub(crate) fn mark_continued(&mut self, room: &str) {
        let owner = self.s.owner(room);
        if let Some(root) = self.s.rooms.get_mut(&owner) {
            root.continued |= !root.record.is_empty();
        }
    }
    pub(crate) fn queue(
        &mut self,
        room: &str,
        text: &str,
        files: Vec<Attachment>,
        kind: &str,
        parent_turn: &str,
    ) -> Res<String> {
        let r = self.s.room(room)?.clone();
        if r.external {
            return Err("该会话由 Codex 自主管理".into());
        }
        if text.trim().is_empty() && files.is_empty() {
            return Err("不能发送空消息".into());
        }
        if text.len() > 2 * 1024 * 1024 {
            return Err("消息过长，请拆分后再发".into());
        }
        let mut delivery = Delivery {
            id: uid(),
            room: room.into(),
            text: text.into(),
            files,
            stage: "queued".into(),
            category: kind.into(),
            settings: r.settings.clone(),
            parent_turn: parent_turn.into(),
            created: now(),
            ..Default::default()
        };
        if !text.is_empty() {
            let mut m = Message::new(room, "me", text);
            m.kind = kind.into();
            if kind == "dispatch" {
                m.dispatch_id = delivery.id.clone();
            }
            m.group = delivery.id.clone();
            m.status = "queued".into();
            delivery.ids.push(m.id.clone());
            self.put(&m);
        }
        for file in &delivery.files {
            let mut m = Message::new(room, "me", "");
            m.file = Some(file.clone());
            m.kind = file.kind.clone();
            m.status = "queued".into();
            m.group = delivery.id.clone();
            delivery.ids.push(m.id.clone());
            self.put(&m);
        }
        if let Some(r) = self.s.rooms.get_mut(room) {
            if r.title == "新会话" {
                r.title = if text.trim().is_empty() {
                    delivery
                        .files
                        .first()
                        .map(|f| brief(&f.name, 24))
                        .unwrap_or_else(|| "新会话".into())
                } else {
                    brief(text.lines().next().unwrap_or("").trim(), 21)
                };
            }
            r.preview = if text.trim().is_empty() {
                format!("[附件] {}", delivery.files[0].name)
            } else {
                brief(text, 100)
            };
            r.draft.clear();
            r.activity_until = now() + ACTIVITY_WINDOW_MS;
            if r.active.is_empty() {
                r.state = "queued".into()
            }
        }
        if kind == "chat" {
            self.mark_continued(room);
        }
        let key = delivery.id.clone();
        self.s.outbox.push(delivery);
        self.touch(room);
        Ok(key)
    }
    pub(crate) fn pump(&mut self) {
        let ready = self.ready_deliveries(now());
        for key in ready {
            let Some(d) = self.s.outbox.iter().find(|d| d.id == key).cloned() else {
                continue;
            };
            let Ok(r) = self.s.room(&d.room).cloned() else {
                continue;
            };
            if self.journals.draining(&r.id) {
                continue;
            }
            if self
                .retry_after
                .get(&r.source)
                .is_some_and(|ts| *ts > now())
            {
                continue;
            }
            if !self.ready(&r.source) {
                if let Err(e) = self.start(&r.source) {
                    self.fail_send(&d.id, &e, false)
                }
                continue;
            }
            if !self.loaded.contains(&r.id) {
                if self.opening.insert(r.id.clone()) {
                    let resume = !r.thread.is_empty();
                    // Resolve config in the thread's working directory, including
                    // children whose account or project differs from their parent.
                    if self
                        .profiles
                        .get(&r.source)
                        .is_none_or(|p| !p.workspace_defaults.contains_key(&r.cwd))
                    {
                        self.refresh_config(&r.source, &r.cwd);
                    }
                    let mut params = if resume {
                        let mut params = json!({"threadId":r.thread,"excludeTurns":true});
                        if !r.cwd.is_empty() {
                            params["cwd"] = json!(r.cwd)
                        }
                        params
                    } else {
                        json!({"cwd":r.cwd,"dynamicTools":crate::specs::specifications(self.s.depth(&r.id)>=5)})
                    };
                    if !d.settings.model.is_empty() {
                        params["model"] = json!(d.settings.model)
                    }
                    self.rpc(
                        &r.source,
                        Op::Thread(r.id, resume),
                        if resume {
                            "thread/resume"
                        } else {
                            "thread/start"
                        },
                        params,
                    )
                }
                continue;
            }
            if r.active.is_empty()
                && self.pending.values().any(|f| {
                    f.source == r.source && matches!(&f.op,Op::Config(cwd) if cwd == &r.cwd)
                })
            {
                continue;
            }
            let d = if d.collecting() {
                match self.seal_notifications(&key, now()) {
                    Ok(v) => v,
                    Err(e) => {
                        self.fail_send(&key, &e, false);
                        continue;
                    }
                }
            } else {
                d
            };
            let input = match self.store.input(&d) {
                Ok(x) => x,
                Err(e) => {
                    self.fail_send(&d.id, &e, false);
                    continue;
                }
            };
            let mut params = json!({"threadId":r.thread,"input":input,"clientUserMessageId":d.id});
            // Additional context is scoped to this input. It neither replaces the CLI's
            // original instructions nor turns application guidance into a user message.
            if (r.tools_version >= 1 || r.parent.is_empty()) && self.s.depth(&r.id) < 5 {
                let skill = self.profiles.get(&r.source).and_then(|p| p.skill_ready) == Some(true);
                params["additionalContext"]["terra.runtime"] = json!({"kind":"application","value":crate::specs::runtime(skill,r.tools_version)});
            }
            // App Server persists the original dynamic tool list. Older Terra threads
            // can route Monitor through their original background tool without a fork.
            if r.tools_version == 0 && r.parent.is_empty() {
                params["additionalContext"]["terra.monitor.compatibility"] = json!({"kind":"application","value":"Terra Monitor is a reusable local CLI watcher. This earlier session can access it by calling terra_run_background with title and argv [\"terra\",\"monitor\",\"start\",PROGRAM,ARG...], or [\"terra\",\"monitor\",\"start\",JSON_STRING] where JSON_STRING encodes an object with argv or command and optionally contains, include_stderr, changes_only, interval_seconds, timeout_seconds or prompt. Use [\"terra\",\"monitor\",\"list\"] to list, [\"terra\",\"monitor\",\"stop\",MONITOR_ID] to stop. These are virtual commands only inside terra_run_background. Use only when the user requests monitoring. The watcher injects events back here automatically. Return immediately and never poll."});
            }
            if self.s.depth(&r.id) < 5 {
                let ids = r.with_ids(json!({"source":r.source}));
                let compat = if r.tools_version < 3 {
                    " Your original tool schema may only expose session_id. In that case pass the child's terra_id in that input for follow-ups, reading history or targeting a reminder. For terra_register_session always pass the provider ID."
                } else {
                    ""
                };
                params["additionalContext"]["terra.identity"] = json!({"kind":"application","value":format!("The Session ID shown to the user is terra_id, the unique and stable local ID. In tool data session_id and thread_id are private provider routing fields. Never confuse a shared provider session with an individual child. Use terra_id for follow-ups and user references. {ids}{compat}")});
            }
            if d.category == "dispatch" {
                let context = r.with_ids(json!({"task_id":d.id,"dispatch_id":d.id,"owner_terra_id":r.parent,"parent_turn_id":d.parent_turn}));
                params["additionalContext"]["terra.dispatch"] = json!({"kind":"application","value":format!("Terra assigned this instruction to this child session. The result goes to the parent automatically. No polling or ID echo is needed. {context}")});
            }
            let steer = !r.active.is_empty();
            if steer {
                params["expectedTurnId"] = json!(r.active);
            } else {
                let config = self
                    .profiles
                    .get(&r.source)
                    .and_then(|p| p.workspace_defaults.get(&r.cwd))
                    .cloned()
                    .unwrap_or_default();
                let model = if d.settings.model.is_empty() {
                    &config.model
                } else {
                    &d.settings.model
                };
                if !model.is_empty() {
                    params["model"] = json!(model)
                }
                let effort = if d.settings.effort.is_empty() {
                    &config.effort
                } else {
                    &d.settings.effort
                };
                if !effort.is_empty() {
                    params["effort"] = json!(effort)
                }
                if let Some(fast) = d.settings.fast.or(config.fast) {
                    params["serviceTier"] = json!(if fast { "priority" } else { "default" })
                }
                if !d.parent_turn.is_empty() {
                    params["parentTurnId"] = json!(d.parent_turn)
                }
            }
            if let Some(delivery) = self.s.outbox.iter_mut().find(|v| v.id == key) {
                delivery.stage = "sending".into();
                // Snapshot the values actually used for this message. Keep the
                // room's empty overrides empty so later turns inherit changes.
                delivery.settings = if steer {
                    r.effective.clone()
                } else {
                    Settings {
                        model: string(&params, "model"),
                        effort: string(&params, "effort"),
                        fast: params["serviceTier"].as_str().map(|s| s == "priority"),
                    }
                };
            }
            self.changed();
            self.last_active.insert(r.id.clone(), now());
            self.rpc(
                &r.source,
                Op::Send(d.id, steer),
                if steer { "turn/steer" } else { "turn/start" },
                params,
            );
        }
    }
    pub(crate) fn opened(&mut self, id: &str, resume: bool, x: &V) {
        self.opening.remove(id);
        let thread = st(&x["thread"], "id");
        let Some(r) = self.s.rooms.get_mut(id) else {
            return;
        };
        if thread.is_empty() || (resume && r.thread != thread) {
            self.fail_room(id, "CLI 返回的 Thread ID 不匹配，已停止发送");
            return;
        }
        if !resume {
            r.tools_version = crate::specs::TOOLS_VERSION;
        }
        r.thread = thread.into();
        if let Some(session) = x["thread"]["sessionId"].as_str().filter(|s| !s.is_empty()) {
            r.session = session.into();
        }
        r.effective = Settings {
            model: string(x, "model"),
            effort: string(x, "reasoningEffort"),
            fast: x["serviceTier"]
                .as_str()
                .map(|s| matches!(s, "priority" | "fast" | "ultrafast")),
        };
        r.update_permissions(x);
        r.set_provider_path(&x["thread"]);
        r.enable_journal(resume);
        if let Some(p) = self.profiles.get_mut(&r.source) {
            if let Some(policy) = x["approvalPolicy"].as_str() {
                p.approvals = policy.into()
            }
        }
        self.loaded.insert(id.into());
        self.last_active.insert(id.into(), now());
        self.changed();
    }
    pub(crate) fn delivered(&mut self, key: &str, turn: &str) {
        if turn.is_empty() {
            self.fail_send(key, "Codex 未返回轮次 ID，送达状态待确认", true);
            return;
        }
        let Some(index) = self.s.outbox.iter().position(|d| d.id == key) else {
            return;
        };
        let d = self.s.outbox.remove(index);
        self.turn_started(&d.room, turn);
        self.note_progress(&d.room, turn, true);
        if d.category == "native" {
            if let Some(f) = self
                .s
                .rooms
                .values_mut()
                .filter_map(|r| r.forward.as_mut())
                .find(|f| f.task == d.id && f.owner == d.room)
            {
                f.turn = turn.into();
            }
        }
        self.notice_status(&d, "read", turn);
        if let Some(r) = self.s.rooms.get_mut(&d.room) {
            if d.category == "dispatch" {
                r.last_dispatch = d.id.clone();
            }
            if !d.settings.model.is_empty() {
                r.effective.model = d.settings.model
            }
            if !d.settings.effort.is_empty() {
                r.effective.effort = d.settings.effort
            }
            if d.settings.fast.is_some() {
                r.effective.fast = d.settings.fast;
            }
        }
        for id in &d.ids {
            if let Some(mut m) = self.store.get(&d.room, id) {
                m.status = "read".into();
                m.turn = turn.into();
                m.parameters = self.s.rooms.get(&d.room).map(|r| r.effective.clone());
                self.put(&m);
            }
        }
        self.journals.wake(&d.room);
        self.touch(&d.room);
    }
    pub(crate) fn turn_started(&mut self, room: &str, turn: &str) {
        if turn.is_empty() {
            return;
        }
        if let Some(r) = self.s.rooms.get_mut(room) {
            if r.last_done == turn || r.active == turn {
                return;
            }
            r.compacting = None;
            r.active = turn.into();
            r.activity_until = now() + ACTIVITY_WINDOW_MS;
            r.state = "running".into();
            r.turn_count += 1;
            r.last_result.clear();
            r.last_answer.clear();
            self.last_active.insert(room.into(), now());
            if r.provider_managed() {
                self.bind_native_turn(room, turn)
            }
            self.touch(room);
        }
    }
    pub(crate) fn fail_room(&mut self, sid: &str, e: &str) {
        let ids: Vec<_> = self
            .s
            .outbox
            .iter()
            .filter(|d| d.room == sid && matches!(d.stage.as_str(), "queued" | "sending"))
            .map(|d| d.id.clone())
            .collect();
        for id in ids {
            self.fail_send(&id, e, false)
        }
    }
    pub(crate) fn fail_send(&mut self, key: &str, reason: &str, unknown: bool) {
        let Some(d) = self.s.outbox.iter_mut().find(|d| d.id == key) else {
            return;
        };
        d.stage = if unknown { "uncertain" } else { "failed" }.into();
        let d = d.clone();
        self.notice_status(&d, &d.stage, "");
        for id in &d.ids {
            if let Some(mut m) = self.store.get(&d.room, id) {
                m.status = d.stage.clone();
                self.put(&m)
            }
        }
        if let Some(r) = self.s.rooms.get_mut(&d.room) {
            if r.active.is_empty() {
                r.state = "failed".into()
            }
        }
        self.event(
            &d.room,
            "error",
            if unknown {
                "送达状态待确认"
            } else {
                "Codex 消息未送达"
            },
            reason,
            &d.id,
        );
        if d.category == "dispatch" {
            self.dispatch_failure(&d.room, "failed", reason, &d.id)
        } else if d.category == "native" {
            self.native_send_failed(&d, reason);
        }
    }
    pub(crate) fn retry(&mut self, key: &str) -> Res<()> {
        let i = self
            .s
            .outbox
            .iter()
            .position(|d| d.id == key && matches!(d.stage.as_str(), "failed" | "uncertain"))
            .ok_or("消息已发送或正在处理")?;
        let mut d = self.s.outbox[i].clone();
        if d.category == "native" {
            self.retry_native(&d)?;
        }
        self.s.outbox[i].stage = "queued".into();
        d.stage = "queued".into();
        self.notice_status(&d, &d.stage, "");
        for id in &d.ids {
            if let Some(mut m) = self.store.get(&d.room, id) {
                m.status = "queued".into();
                self.put(&m)
            }
        }
        if let Some(r) = self.s.rooms.get_mut(&d.room) {
            if r.active.is_empty() {
                r.state = "queued".into();
                r.activity_until = now() + ACTIVITY_WINDOW_MS;
            }
        }
        self.touch(&d.room);
        Ok(())
    }
    pub(crate) fn mark_interrupted(&mut self, id: &str, e: &str) {
        self.clear_unconfirmed_forwards(id, "");
        if let Some(s) = self.s.rooms.get_mut(id) {
            s.active.clear();
            s.compacting = None;
            s.activity_until = 0;
            s.state = "interrupted".into();
        }
        for mut m in self.store.history(id, 120).unwrap_or_default() {
            if matches!(m.status.as_str(), "streaming" | "running" | "waiting") {
                m.status = "interrupted".into();
                self.put(&m)
            }
        }
        self.event(id, "error", "会话已中断", e, "");
        if self
            .s
            .rooms
            .get(id)
            .is_some_and(|r| r.provider_managed() && !r.last_dispatch.is_empty())
        {
            self.native_finished(id, "interrupted", e);
        } else {
            self.child_result(id, "interrupted", e);
        }
    }
}
