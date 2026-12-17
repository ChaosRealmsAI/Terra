use super::*;
use std::path::Path;

fn version(r: &Room) -> String {
    fingerprint(&json!([r.id, r.source, r.settings]).to_string())
}
fn folder(path: &str) -> String {
    if Path::new(path) == home() {
        return "个人目录".into();
    }
    brief(
        path.trim_end_matches(['/', '\\'])
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(""),
        80,
    )
}
impl Core {
    // Use the same registered local sources as the desktop. Never serialize a
    // Profile, provider identity, CLI error text or account credentials here.
    pub(super) fn phone_accounts(&self, quota: bool) -> Vec<V> {
        ai::SOURCES
            .into_iter()
            .map(|source| {
                let profile = self.profiles.get(source);
                let state = match profile {
                    Some(p) if p.mode == "error" => "unavailable",
                    Some(p) if p.mode == "connecting" => "loading",
                    Some(p) if p.login == "需要登录" => "login",
                    Some(p) if p.mode == "ready" => "ready",
                    _ => "idle",
                };
                let mut info = json!({"source":source, "state":state});
                if quota && !matches!(state, "login" | "unavailable") {
                    let pending = self.quota_wanted.contains(source)
                        || self
                            .pending
                            .values()
                            .any(|f| f.source == source && matches!(f.op, Op::Quota));
                    info["pending"] = json!(pending);
                    if let Some(p) = profile {
                        info["stale"] = json!(!p.quota_error.is_empty());
                        info["refreshedAt"] = json!(p.last_refresh);
                        info["used"] = json!(p.weekly["used"]
                            .as_f64()
                            .filter(|v| (0.0..=100.0).contains(v)));
                        info["resetsAt"] = json!(p.weekly["resetsAt"].as_i64());
                    }
                }
                info
            })
            .collect()
    }
    pub(super) fn check_version(&self, r: &Room, expected: &str) -> Res<()> {
        if version(r) != expected {
            return Err("电脑上的参数已变更，请确认后重试".into());
        }
        Ok(())
    }
    fn defaults<'a>(&'a self, src: &str, cwd: &str) -> Option<&'a Settings> {
        self.profiles
            .get(src)
            .map(|p| p.workspace_defaults.get(cwd).unwrap_or(&p.defaults))
    }
    pub(super) fn phone_controls(&self, r: &Room) -> V {
        let profile = self.profiles.get(&r.source);
        let mut left = 18_000usize;
        let models: Vec<_> = profile
            .and_then(|p| p.models.as_array())
            .into_iter()
            .flatten()
            .take_while(|m| {
                let size = m.to_string().len();
                left = left.saturating_sub(size);
                left > 0
            })
            .collect();
        let lock = !r.active.is_empty()
            || self
                .s
                .outbox
                .iter()
                .any(|d| d.room == r.id && matches!(d.stage.as_str(), "queued" | "sending"));
        json!({"source":r.source,"workspace":r.id,"folder":folder(&r.cwd),
            "models":models,"defaults":self.defaults(&r.source,&r.cwd),"settings":r.settings,
            "effective":r.effective,"locked":lock,"turn":turn(r),"version":version(r),
            "mode":profile.map(|p|p.mode.as_str()).unwrap_or(""),
            "loginRequired":profile.is_some_and(|p|p.login=="需要登录")})
    }
    fn validate_settings(&self, src: &str, cwd: &str, v: &V) -> Res<Settings> {
        let s = Settings::read(v)?;
        if s.model.is_empty() && s.effort.is_empty() && s.fast.is_none() {
            return Ok(s);
        }
        let models = self
            .profiles
            .get(src)
            .and_then(|p| p.models.as_array())
            .ok_or("当前模型不可用")?;
        let default = self
            .defaults(src, cwd)
            .map(|s| s.model.as_str())
            .unwrap_or("");
        let name = if s.model.is_empty() {
            default
        } else {
            &s.model
        };
        let m = models
            .iter()
            .find(|m| {
                if name.is_empty() {
                    m["default"] == true
                } else {
                    st(m, "id") == name
                }
            })
            .ok_or("当前模型不可用")?;
        if !s.effort.is_empty()
            && !m["efforts"]
                .as_array()
                .is_some_and(|a| a.iter().any(|e| e == &s.effort))
        {
            return Err("当前模型不支持此推理强度".into());
        }
        if s.fast == Some(true) && m["fast"] != true {
            return Err("当前模型不支持 Fast".into());
        }
        Ok(s)
    }
    // Only use a current Terra folder or Home. A phone cannot supply a path.
    fn phone_directory(&self, workspace: &str) -> Res<String> {
        if workspace == "home" {
            return Ok(home().to_string_lossy().into_owned());
        }
        let r = self.phone_root(workspace)?;
        if r.external || !ai::SOURCES.contains(&r.source.as_str()) {
            return Err("工作目录已不可用".into());
        }
        // Keep the desktop's exact key for workspace_defaults (e.g. macOS
        // /var and /private/var can name the same directory).
        if !Path::new(&r.cwd).is_absolute() || !Path::new(&r.cwd).is_dir() {
            return Err("工作目录已不可用".into());
        }
        Ok(r.cwd.clone())
    }
    pub(super) fn phone_setup(&mut self, v: &V) -> Res<V> {
        let selected = self.phone_root(&self.s.selected).ok();
        let initial = st(v, "workspace").is_empty() && st(v, "source").is_empty();
        let workspace = match st(v, "workspace") {
            "" => selected
                .filter(|r| self.phone_directory(&r.id).is_ok())
                .map_or_else(|| "home".to_owned(), |r| r.id.clone()),
            id => id.to_owned(),
        };
        let cwd = self.phone_directory(&workspace)?;
        let source = match st(v, "source") {
            "" if v["creating"] == true => ai::SOURCES[0].to_owned(),
            "" => selected
                .filter(|r| ai::SOURCES.contains(&r.source.as_str()))
                .map_or_else(|| ai::SOURCES[0].to_owned(), |r| r.source.clone()),
            src => {
                valid_source(src)?;
                src.to_owned()
            }
        };
        let settings = selected
            .filter(|r| initial && v["creating"] != true && workspace == r.id && r.source == source)
            .map(|r| r.settings.clone())
            .unwrap_or_default();
        let mut template = Room::new(&source, &cwd, settings);
        template.id = workspace;
        let mut roots: Vec<_> = self
            .s
            .rooms
            .values()
            .filter(|r| {
                !r.is_debug()
                    && r.parent.is_empty()
                    && !r.external
                    && ai::SOURCES.contains(&r.source.as_str())
            })
            .collect();
        roots.sort_by_key(|r| std::cmp::Reverse(r.at));
        let mut seen = HashSet::new();
        let mut dirs = vec![];
        for (key, path, title) in std::iter::once((template.id.as_str(), cwd.as_str(), ""))
            .chain(std::iter::once(("home", home().to_str().unwrap_or(""), "")))
            .chain(
                roots
                    .iter()
                    .map(|r| (r.id.as_str(), r.cwd.as_str(), r.title.as_str())),
            )
        {
            if seen.insert(path.to_owned()) && Path::new(path).is_dir() {
                dirs.push(json!({"id":key,"name":folder(path),"title":brief(title,40)}));
                if dirs.len() >= 20 {
                    break;
                }
            }
        }
        // Configuration reads trigger change events. Do not restart one for
        // every refresh, otherwise an idle phone and Mac would ping-pong.
        if v["open"] == true {
            if v["creating"] == true && initial {
                for other in ai::SOURCES.into_iter().filter(|s| *s != source) {
                    let _ = self.start(other);
                }
            }
            if self.start(&source).is_ok() {
                self.refresh_config(&source, &cwd);
            }
        }
        let mut controls = self.phone_controls(&template);
        // A folder may be borrowed from a busy room, but the new conversation
        // has no pending turn of its own.
        controls["locked"] = json!(false);
        Ok(
            json!({"controls":controls,"workspaces":dirs,"sources":ai::SOURCES,
            "accounts":self.phone_accounts(false)}),
        )
    }
    pub(super) fn phone_new(&self, setup: &V) -> Res<Room> {
        if setup.is_null() {
            let current = self.phone_root(&self.s.selected)?;
            if current.external {
                return Err("此会话不允许手机续聊".into());
            }
            return Ok(Room::new(
                &current.source,
                &current.cwd,
                current.settings.clone(),
            ));
        }
        let src = st(setup, "source");
        valid_source(src)?;
        let cwd = self.phone_directory(st(setup, "workspace"))?;
        let params = self.validate_settings(src, &cwd, &setup["settings"])?;
        Ok(Room::new(src, &cwd, params))
    }
    pub(super) fn phone_change(&mut self, v: &V) -> Res<V> {
        let room = st(v, "room");
        let id = st(v, "id");
        let r = self.phone_root(room)?;
        match st(v, "op") {
            "settings" => {
                self.check_version(r, st(v, "expected"))?;
                let s = self.validate_settings(&r.source, &r.cwd, &v["settings"])?;
                self.phone_board(room, &json!({"type":"settings","room":room,"settings":s}))?;
                return Ok(json!({"controls":self.phone_controls(self.s.room(room)?)}));
            }
            "pin" => {
                self.s.rooms.get_mut(room).unwrap().pinned =
                    v["pinned"].as_bool().ok_or("置顶状态无效")?;
                self.changed()
            }
            "rename" => self.rename_conversation(room, st(v, "title"))?,
            "stop" => {
                self.phone_stop(room, room, st(v, "turn"))?;
            }
            "retry" => {
                self.s
                    .outbox
                    .iter()
                    .find(|d| {
                        d.room == room
                            && d.id == id
                            && d.category == "chat"
                            && matches!(d.stage.as_str(), "failed" | "uncertain")
                    })
                    .ok_or("消息已处理")?;
                self.phone_board(room, &json!({"type":"retry","id":id}))?;
            }
            "respond" => {
                let q = self.phone_question(room, id)?;
                let allow = v["allow"].as_bool().ok_or("无效回复")?;
                let mut answers = json!({});
                if allow {
                    for question in q["questions"].as_array().into_iter().flatten() {
                        let key = st(question, "id");
                        let response = st(&v["answers"], key).trim();
                        if response.is_empty() || response.chars().count() > 4096 {
                            return Err("请先回答全部问题".into());
                        }
                        answers[key] = json!(response);
                    }
                }
                self.phone_board(
                    room,
                    &json!({"type":"resolve","id":id,"allow":allow,"answers":answers}),
                )?;
            }
            "taskAction" => self.phone_task_action(room, v)?,
            _ => return Err("不支持此操作".into()),
        }
        Ok(json!({"ok":true}))
    }
    pub(super) fn phone_stop(&mut self, root: &str, id: &str, expected: &str) -> Res<()> {
        let r = self.s.room(id)?;
        if r.active.is_empty() || turn(r) != expected {
            return Err("该轮次已结束或已切换".into());
        }
        self.phone_board(root, &json!({"type":"stop","room":id}))?;
        Ok(())
    }
    pub(super) fn phone_questions(&self, root: &str) -> V {
        let mut rows: Vec<_> = self
            .waiting
            .iter()
            .filter(|(_, q)| self.s.owner(&q.room) == root)
            .map(|(id, q)| {
                json!({"id":id,"input":q.method=="item/tool/requestUserInput",
                "title":self.s.rooms.get(&q.room).map(|r|brief(&r.title,60))})
            })
            .collect();
        rows.sort_by_key(|r| string(r, "id"));
        rows.truncate(12);
        json!(rows)
    }
    pub(super) fn phone_question(&self, root: &str, id: &str) -> Res<V> {
        let q = self
            .waiting
            .get(id)
            .filter(|q| self.s.owner(&q.room) == root)
            .ok_or("请求已经处理")?;
        let p = &q.params;
        let questions = p["questions"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let limited = "请在电脑上处理这项请求";
        if questions.len() > 32
            || questions
                .iter()
                .any(|v| v["isSecret"] == true || st(v, "id").is_empty())
        {
            return Err(limited.into());
        }
        let detail = match q.method.as_str() {
            "item/tool/requestUserInput" if !questions.is_empty() => V::Null,
            "item/permissions/requestApproval" => p["permissions"].clone(),
            "background" => p["arguments"].clone(),
            "execCommandApproval" | "item/commandExecution/requestApproval" => p["command"].clone(),
            "applyPatchApproval" | "item/fileChange/requestApproval" => p["fileChanges"].clone(),
            _ => return Err(limited.into()),
        };
        if questions.is_empty() && (detail.is_null() || detail == "") {
            return Err(limited.into());
        }
        let response = json!({"id":id,"method":q.method,"questions":questions,"details":detail,
            "reason":p["reason"],"cwd":p["cwd"],"title":self.s.room(&q.room)?.title});
        if response.to_string().len() > 100_000 {
            return Err(limited.into());
        }
        Ok(response)
    }
}
