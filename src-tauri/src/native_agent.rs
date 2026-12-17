//! Native delegation is observed through the provider's typed events. The
//! provider owns delivery. A second Terra wake-up would duplicate the result.
use crate::*;

impl Core {
    pub(crate) fn native_activity(&mut self, owner: &str, turn: &str, x: &V) {
        if st(x, "id").is_empty() || turn.is_empty() {
            return;
        }
        let parent = &self.s.rooms[owner];
        if parent.thread.is_empty() {
            return;
        }
        if st(x, "type") == "subAgentActivity" {
            self.native_target(owner, turn, x, st(x, "agentThreadId"), st(x, "kind"), "");
            return;
        }
        // Older providers report a typed collaboration tool call instead.
        if st(x, "senderThreadId") != parent.thread || st(x, "status") != "completed" {
            return;
        }
        let action = match st(x, "tool") {
            "spawnAgent" => "started",
            "sendInput" | "followupTask" | "sendMessage" => "interacted",
            "interruptAgent" => "interrupted",
            "wait" | "closeAgent" | "listAgents" => "status",
            _ => return,
        };
        for thread in x["receiverThreadIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(V::as_str)
        {
            if action != "status" {
                self.native_target(owner, turn, x, thread, action, "");
            }
        }
        // Wait/list snapshots may only finish known children. Seeing an arbitrary
        // ID in a result never enrolls a new thread.
        for (thread, state) in x["agentsStates"].as_object().into_iter().flatten() {
            let kind = match st(state, "status") {
                "completed" => "completed",
                "errored" | "notFound" => "failed",
                "interrupted" | "shutdown" => "interrupted",
                _ => continue,
            };
            self.native_target(owner, turn, x, thread, kind, st(state, "message"))
        }
    }

    fn native_target(
        &mut self,
        owner: &str,
        turn: &str,
        x: &V,
        tid: &str,
        action: &str,
        answer: &str,
    ) {
        let parent = &self.s.rooms[owner];
        if tid == parent.thread || uuid::Uuid::parse_str(tid).is_err() {
            return;
        }
        let id = if let Some(id) = self.s.locate(&parent.source, tid) {
            let child = &self.s.rooms[&id];
            if !child.provider_managed()
                || (child.parent != owner
                    && !child
                        .forward
                        .as_ref()
                        .is_some_and(|f| f.owner == owner && f.turn == turn))
            {
                return;
            }
            id
        } else {
            if action != "started" || self.s.depth(owner) >= 16 {
                return;
            }
            let mut child = Room::new(&parent.source, &parent.cwd, Settings::default());
            child.thread = tid.to_owned();
            child.parent = owner.to_owned();
            child.session_kind = parent.session_kind;
            child.external = true;
            child.agent_path = brief(st(x, "agentPath"), 256);
            if child.agent_path.is_empty() {
                child.agent_path = format!("agent-{}", brief(tid, 8))
            }
            child.title = brief(
                child.agent_path.rsplit('/').next().unwrap_or("原生子代理"),
                72,
            );
            if let Some(t) = x["startedAtMs"].as_i64().filter(|v| *v > 0) {
                child.created = t
            }
            let id = child.id.clone();
            self.s.rooms.insert(id.clone(), child);
            id
        };
        let use_journal = self.s.rooms[owner].journal.is_some();
        let key = format!("native:{turn}:{}", st(x, "id"));
        match action {
            "started" | "interacted" => {
                if self.store.get(&id, &key).is_some() {
                    return;
                }
                let forwarded = self.s.rooms[&id]
                    .forward
                    .as_ref()
                    .filter(|f| f.owner == owner && f.turn == turn)
                    .and_then(|f| self.store.get(owner, &f.task));
                let r = self.s.rooms.get_mut(&id).unwrap();
                if action == "started" && !r.request_id.is_empty() {
                    return;
                }
                if use_journal {
                    r.enable_journal(!r.last_done.is_empty());
                    if self.journals.draining(owner) {
                        self.journals.drain(&id, "上次退出时原生子会话未结束");
                    } else {
                        self.journals.wake(&id);
                    }
                }
                r.active_parent_turn = turn.into();
                r.request_id = key.clone();
                r.last_dispatch = if let Some(m) = &forwarded {
                    r.forward = None;
                    m.dispatch_id.clone()
                } else {
                    uid()
                };
                if let Some(value) = x["model"].as_str() {
                    r.effective.model = brief(value, 128)
                }
                if let Some(value) = x["reasoningEffort"].as_str() {
                    r.effective.effort = brief(value, 64)
                }
                r.state = "running".into();
                let label = if action == "started" {
                    "原生子代理已启动"
                } else {
                    "原生子代理收到追加消息"
                };
                let prompt = forwarded
                    .as_ref()
                    .map(|m| m.detail.as_str())
                    .unwrap_or_else(|| st(x, "prompt"));
                let mut m = if prompt.is_empty() {
                    Message::event(&id, "dispatch", label)
                } else {
                    let mut msg = Message::new(&id, "me", prompt);
                    msg.kind = "dispatch".into();
                    msg.status = "read".into();
                    msg
                };
                m.id = key;
                m.turn = r.active.clone();
                m.parameters = Some(r.effective.clone());
                m.dispatch_id = r.last_dispatch.clone();
                if let Some(t) = x["startedAtMs"].as_i64().filter(|v| *v > 0) {
                    m.at = t
                }
                r.preview = brief(&m.text, 130);
                self.put(&m);
                self.touch(&id);
                self.request_native_info(&id);
            }
            "completed" | "interrupted" | "failed" => {
                let r = &self.s.rooms[&id];
                if !matches!(r.state.as_str(), "running" | "waiting") {
                    return;
                }
                // Activity summaries and native turn notifications can arrive in
                // either order. Keep the actual turn as the source of its output.
                if r.journal.is_some()
                    || action == "completed" && !r.active.is_empty() && answer.is_empty()
                {
                    return;
                }
                self.native_finished(
                    &id,
                    if action == "completed" {
                        "done"
                    } else {
                        action
                    },
                    answer,
                );
            }
            _ => {}
        }
    }

    pub(crate) fn bind_native_turn(&mut self, id: &str, turn: &str) {
        let r = &self.s.rooms[id];
        if let Some(mut m) = self
            .store
            .get(id, &r.request_id)
            .filter(|m| m.turn.is_empty())
        {
            m.turn = turn.into();
            m.parameters = Some(r.effective.clone());
            self.put(&m);
        }
    }

    pub(crate) fn native_finished(&mut self, id: &str, status: &str, answer: &str) {
        let r = &self.s.rooms[id];
        let key = format!("native-result:{}", r.last_dispatch);
        if self.store.get(id, &key).is_some() {
            return;
        }
        let request = self.store.get(id, &r.request_id);
        let r = self.s.rooms.get_mut(id).unwrap();
        let turn = request.as_ref().map(|m| m.turn.clone()).unwrap_or_default();
        if turn.is_empty() {
            r.turn_count += 1
        } else if r.journal.is_none() {
            r.read_turn_permissions(&turn);
        }
        r.state = status.into();
        r.active.clear();
        let label = match status {
            "done" => "原生子代理已完成",
            "interrupted" => "原生子代理已中断",
            _ => "原生子代理执行失败",
        };
        let mut m = Message::event(id, if status == "done" { "done" } else { "failure" }, label);
        m.id = key;
        m.status = status.into();
        m.turn = turn;
        m.dispatch_id = r.last_dispatch.clone();
        if !answer.is_empty() && r.last_answer.trim() != answer.trim() {
            m.detail = brief(answer, 20000);
            r.preview = brief(answer, 130);
            r.last_answer = crate::registry::summary(answer);
        }
        // The provider delivers its own result to the supervising AI. Show a
        // durable receipt to the human without creating a second AI turn.
        let state = match status {
            "done" => "已完成",
            "interrupted" => "已中断",
            _ => "失败",
        };
        let mut receipt = Message::event(
            &r.parent,
            &m.kind,
            format!("{} · {state}", brief(&r.title, 40)),
        );
        receipt.id = format!("native-notice:{}", r.last_dispatch);
        receipt.dispatch_id = r.last_dispatch.clone();
        receipt.turn = r.active_parent_turn.clone();
        receipt.link = id.into();
        receipt.status = status.into();
        self.put(&m);
        self.put(&receipt);
        self.touch(id);
        self.request_native_info(id);
    }

    fn request_native_info(&mut self, id: &str) {
        let r = &self.s.rooms[id];
        if r.journal.is_some() {
            return;
        }
        if (r.session.is_empty() || r.sandbox.is_empty() && r.watch_path.is_empty())
            && self.ready(&r.source)
            && !self
                .pending
                .values()
                .any(|p| matches!(&p.op,Op::NativeInfo(key) if key==id))
        {
            self.rpc(
                &r.source.clone(),
                Op::NativeInfo(id.into()),
                "thread/read",
                json!({"threadId":r.thread,"includeTurns":false}),
            );
        }
    }

    pub(crate) fn native_info(&mut self, id: &str, info: &V) {
        let Some(r) = self.s.rooms.get(id) else {
            return;
        };
        let parent = st(info, "parentThreadId");
        if !r.provider_managed()
            || st(info, "id") != r.thread
            || !parent.is_empty()
                && self
                    .s
                    .rooms
                    .get(&r.parent)
                    .is_none_or(|p| p.thread != parent)
        {
            return;
        }
        let r = self.s.rooms.get_mut(id).unwrap();
        r.session = string(info, "sessionId");
        r.agent_name = brief(st(info, "agentNickname"), 72);
        if let Some(cwd) = info["cwd"]
            .as_str()
            .filter(|d| std::path::Path::new(d).is_absolute())
        {
            r.cwd = cwd.into()
        }
        if let Some(model) = info["model"].as_str() {
            r.effective.model = brief(model, 128)
        }
        if let Some(effort) = info["reasoningEffort"].as_str() {
            r.effective.effort = brief(effort, 64)
        }
        r.update_permissions(info);
        r.set_provider_path(info);
        if !r.last_done.is_empty() {
            r.read_turn_permissions(&r.last_done.clone())
        }
        self.changed();
    }
}

impl Core {
    // App Server v2 owns native threads and reports canAcceptDirectInput=false.
    // Resume their controlling conversation and let the provider route the
    // follow-up. Only a matching typed activity confirms the hand-off.
    pub(crate) fn forward_native(&mut self, id: &str, text: &str) -> Res<V> {
        let r = self.s.room(id)?;
        if !r.provider_managed()
            || r.forward.is_some()
            || !matches!(r.state.as_str(), "done" | "failed" | "interrupted")
        {
            return Err("请等当前原生任务结束再追问".into());
        }
        if text.len() > 2 * 1024 * 1024 {
            return Err("追问内容过长".into());
        }
        let mut parent = self.s.room(&r.parent)?;
        while parent.provider_managed() {
            parent = self.s.room(&parent.parent)?
        }
        if parent.external || parent.source != r.source || parent.thread.is_empty() {
            return Err("请先在 Terra 里继续上级会话".into());
        }
        let owner = parent.id.clone();
        let task = uid();
        let target = json!({"agent_path":r.agent_path,"thread_id":r.thread,"message":text});
        let mut event = Message::event(&owner, "dispatch", format!("追问原生子代理 · {}", r.title));
        event.id = task.clone();
        event.dispatch_id = task.clone();
        event.group = task.clone();
        event.status = "queued".into();
        event.link = id.into();
        event.detail = text.to_owned();
        let delivery=Delivery{
            id:task.clone(),room:owner.clone(),category:"native".into(),stage:"queued".into(),
            text:format!("用户在 Terra 里明确要求继续同一个 Codex 原生子代理。请通过原生 followup_task 将下面的 message 原样发给指定目标，接收原生结果后转告用户。仅续用目标，不创建新代理，不改用 Terra 派发。若无法转交请报告原因。目标和用户消息如下\n{target}"),
            settings:parent.settings.clone(),created:now(),ids:vec![task.clone()],..Default::default()
        };
        let receipt=r.with_ids(json!({"type":"ai","origin":"native","status":"forwarding","task_id":task,"dispatch_id":task,"owner_terra_id":owner}));
        let r = self.s.rooms.get_mut(id).unwrap();
        r.draft.clear();
        r.forward = Some(NativeForward {
            task,
            owner: owner.clone(),
            turn: String::new(),
        });
        if let Some(parent) = self.s.rooms.get_mut(&owner).filter(|p| p.active.is_empty()) {
            parent.state = "queued".into()
        }
        self.put(&event);
        self.s.outbox.push(delivery);
        self.mark_continued(id);
        self.touch(id);
        Ok(receipt)
    }

    pub(crate) fn native_send_failed(&mut self, delivery: &Delivery, reason: &str) {
        let Some(event) = self.store.get(&delivery.room, &delivery.id) else {
            return;
        };
        let Some(child) = self.s.rooms.get_mut(&event.link) else {
            return;
        };
        if !child
            .forward
            .as_ref()
            .is_some_and(|f| f.task == delivery.id && f.owner == delivery.room)
        {
            return;
        }
        child.forward = None;
        let mut m = Message::event(
            &event.link,
            "error",
            if delivery.stage == "uncertain" {
                "追问送达待确认"
            } else {
                "追问未能送达上级会话"
            },
        );
        m.id = format!("native-forward-error:{}", delivery.id);
        m.detail = reason.to_owned();
        m.dispatch_id = delivery.id.clone();
        m.group = delivery.id.clone();
        self.put(&m);
        self.touch(&event.link);
    }

    pub(crate) fn retry_native(&mut self, delivery: &Delivery) -> Res<()> {
        let event = self
            .store
            .get(&delivery.room, &delivery.id)
            .ok_or("找不到原追问")?;
        let r = self.s.room(&event.link)?;
        if !r.provider_managed()
            || r.forward.as_ref().is_some_and(|f| f.task != delivery.id)
            || !matches!(r.state.as_str(), "done" | "failed" | "interrupted")
            || self.s.owner(&r.id) != self.s.owner(&delivery.room)
        {
            return Err("原生子代理忙或已变更，请检查目标会话".into());
        }
        self.s.rooms.get_mut(&event.link).unwrap().forward = Some(NativeForward {
            task: delivery.id.clone(),
            owner: delivery.room.clone(),
            turn: String::new(),
        });
        self.touch(&event.link);
        Ok(())
    }

    pub(crate) fn clear_unconfirmed_forwards(&mut self, owner: &str, turn: &str) {
        let pending: Vec<_> = self
            .s
            .rooms
            .values()
            .filter_map(|r| {
                let f = r.forward.as_ref()?;
                (f.owner == owner && !f.turn.is_empty() && (turn.is_empty() || f.turn == turn))
                    .then(|| (r.id.clone(), f.task.clone()))
            })
            .collect();
        for (id, task) in pending {
            let Some(r) = self.s.rooms.get_mut(&id) else {
                continue;
            };
            r.forward = None;
            let mut note = Message::event(&id, "error", "未收到原生追问回执，请查看上级会话");
            note.dispatch_id = task.clone();
            if let Some(mut sent) = self.store.get(owner, &task) {
                note.detail = sent.detail.clone();
                sent.text = format!("未确认转交 · {}", r.title);
                sent.kind = "failure".into();
                self.put(&sent);
            }
            self.put(&note);
            self.touch(&id);
        }
    }
}
