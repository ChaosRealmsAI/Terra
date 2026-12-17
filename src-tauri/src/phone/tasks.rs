use super::*;

fn timer_state(t: &Timer) -> &'static str {
    if t.enabled {
        "scheduled"
    } else if t.cancelled > 0 {
        "cancelled"
    } else if t.next != 0 {
        "paused"
    } else {
        "done"
    }
}
impl Core {
    pub(super) fn phone_tasks(&self, root: &str, offset: usize) -> V {
        let mut rows = Vec::new();
        let mut add = |kind: &str, key: &str, id: &str, title: &str, state: &str, at: i64| {
            rows.push(json!({"kind":kind,"key":key,"id":id,"title":brief(title,80),"state":state,"at":at}));
        };
        for r in self
            .s
            .rooms
            .values()
            .filter(|r| !r.parent.is_empty() && !r.is_debug() && self.s.owner(&r.id) == root)
        {
            add(
                "AI",
                "ai",
                &r.id,
                &r.title,
                if r.forward.is_some() {
                    "waiting"
                } else {
                    &r.state
                },
                r.at,
            )
        }
        for j in self
            .s
            .jobs
            .values()
            .filter(|j| self.s.owner(&j.room) == root)
        {
            add("后台任务", "job", &j.id, &j.title, &j.state, j.started)
        }
        for m in self
            .s
            .monitors
            .values()
            .filter(|m| self.s.owner(&m.room) == root)
        {
            add("监控", "monitor", &m.id, &m.title, &m.state, m.started)
        }
        for t in self
            .s
            .timers
            .values()
            .filter(|t| self.s.owner(&t.room) == root)
        {
            add(
                "定时任务",
                "timer",
                &t.id,
                &t.title,
                timer_state(t),
                t.start,
            )
        }
        rows.sort_by_key(|t| std::cmp::Reverse(t["at"].as_i64().unwrap_or(0)));
        let total = rows.len();
        let tasks: Vec<_> = rows.into_iter().skip(offset).take(40).collect();
        json!({"tasks":tasks,"taskCount":total})
    }
    fn phone_task_scope(&self, root: &str, kind: &str, id: &str) -> Res<()> {
        let owner = match kind {
            "ai" => self
                .s
                .rooms
                .get(id)
                .filter(|r| !r.parent.is_empty())
                .map(|r| &r.id),
            "job" => self.s.jobs.get(id).map(|r| &r.room),
            "monitor" => self.s.monitors.get(id).map(|r| &r.room),
            "timer" => self.s.timers.get(id).map(|r| &r.room),
            _ => None,
        }
        .ok_or("任务不存在")?;
        if self.s.owner(owner) != root || self.s.room(owner)?.is_debug() {
            return Err("任务不存在".into());
        }
        Ok(())
    }
    pub(super) fn phone_task_message(&self, root: &str, v: &V) -> Res<V> {
        let child = st(v, "task");
        self.phone_task_scope(root, "ai", child)?;
        self.phone_message(child, v)
    }
    pub(super) fn phone_task(&self, root: &str, v: &V) -> Res<V> {
        let (kind, id) = (st(v, "kind"), st(v, "id"));
        self.phone_task_scope(root, kind, id)?;
        let mut result = match kind {
            "ai" => {
                let r = self.s.room(id)?;
                let mut page = self.phone_page(r, v["before"].as_i64().unwrap_or(0), false)?;
                page["state"] = json!(if r.forward.is_some() {
                    "waiting"
                } else {
                    &r.state
                });
                page["canContinue"] = json!(
                    (!r.external || r.provider_managed() || r.observed_resumable())
                        && r.forward.is_none()
                );
                page["turn"] = json!(if r.external { String::new() } else { turn(r) });
                page["source"] = json!(r.source);
                page["canExpand"] = json!(true);
                page
            }
            "job" => {
                let j = &self.s.jobs[id];
                let tail: String = j.output.chars().rev().take(12000).collect();
                json!({"state":j.state,"exit":j.exit,"output":tail.chars().rev().collect::<String>(),"partial":tail.len()<j.output.len()})
            }
            "monitor" => {
                let m = &self.s.monitors[id];
                let mut recent = vec![];
                let mut bytes = 0;
                for e in m.recent.iter().rev().take(50) {
                    let row = json!(e);
                    bytes += row.to_string().len();
                    if bytes > 80_000 {
                        break;
                    }
                    recent.push(row);
                }
                recent.reverse();
                json!({"state":m.state,"events":m.events,"recent":recent,"reason":brief(&m.reason,256)})
            }
            "timer" => {
                let t = &self.s.timers[id];
                json!({"state":timer_state(t),"prompt":brief(&t.prompt,6000),"next":t.next,"last":t.last,"interval":t.interval,"daily":t.daily})
            }
            _ => return Err("任务不存在".into()),
        };
        result["id"] = json!(id);
        Ok(result)
    }
    pub(super) fn phone_task_action(&mut self, root: &str, v: &V) -> Res<()> {
        let (kind, id) = (st(v, "kind"), st(v, "id"));
        self.phone_task_scope(root, kind, id)?;
        match (kind, st(v, "action")) {
            ("ai", "stop") => self.phone_stop(root, id, st(v, "turn"))?,
            ("ai", "continue") => {
                let text = st(v, "text").trim();
                if text.is_empty() || text.chars().count() > 16_000 {
                    return Err("消息格式或长度不正确".into());
                }
                let child = self.s.room(id)?;
                if child.forward.is_some()
                    || (child.external && !child.provider_managed() && !child.observed_resumable())
                {
                    return Err("此会话不允许手机续聊".into());
                }
                let draft = child.draft.clone();
                let output =
                    self.phone_board(root, &json!({"type":"continueChild","room":id,"text":text}));
                if let Some(r) = self.s.rooms.get_mut(id) {
                    r.draft = draft;
                }
                output?;
            }
            ("job", "stop") => {
                self.phone_board(root, &json!({"type":"stopJob","id":id}))?;
            }
            ("monitor", "stop") => {
                self.phone_board(root, &json!({"type":"stopMonitor","id":id}))?;
            }
            ("timer", action @ ("pause" | "resume" | "cancel")) => {
                let t = &self.s.timers[id];
                if action == "pause" && !t.enabled || action == "resume" && t.enabled {
                    return Err("任务已结束".into());
                }
                self.phone_board(
                    root,
                    &json!({"type":"timer","room":t.room,"id":id,"action":action}),
                )?;
            }
            _ => return Err("手机不支持该操作".into()),
        }
        Ok(())
    }
}
