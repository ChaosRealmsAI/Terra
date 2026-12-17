use crate::*;

impl Core {
    pub(crate) fn server_request(&mut self, src: &str, method: &str, rid: &V, p: &V) {
        let room = self
            .s
            .locate(src, st(p, "threadId"))
            .or_else(|| self.s.locate(src, st(p, "conversationId")));
        match (method,room) {
            ("item/tool/call",Some(id)) if !self.s.rooms[&id].external => {
                self.tool_call(src,&id,rid.clone(),p,false);
            },
            ("item/commandExecution/requestApproval"|"item/fileChange/requestApproval"|
             "item/permissions/requestApproval"|"item/tool/requestUserInput"|"execCommandApproval"|"applyPatchApproval",Some(id))=>{
                self.ask(src,rid.clone(),&id,method,p)
            }
            ("mcpServer/elicitation/request",room)=>{
                if let Some(id)=room{self.event(&id,"info","MCP 请求需要交互","此版本暂不支持外部表单，已拒绝本次请求。","")}
                self.answer(src,rid.clone(),json!({"action":"decline","content":null,"_meta":null}))
            }
            _=>self.buffered.push((src.to_owned(),json!({"id":rid,"error":{"code":-32601,"message":"Terra: no handler for this request or session"}})))
        }
    }
    pub(crate) fn ask(&mut self, src: &str, rid: V, room: &str, method: &str, p: &V) {
        if self
            .waiting
            .values()
            .any(|q| q.source == src && q.rid == rid)
        {
            return;
        }
        self.waiting.insert(
            uid(),
            Ask {
                source: src.into(),
                rid,
                room: room.into(),
                method: method.into(),
                params: p.clone(),
            },
        );
        if let Some(r) = self.s.rooms.get_mut(room) {
            r.activity_until = 0;
            r.state = "waiting".into()
        }
        self.touch(room);
    }
    pub(crate) fn resolve(&mut self, v: &V) -> Res<V> {
        let q = self.waiting.remove(st(v, "id")).ok_or("请求已经处理")?;
        let allow = v["allow"].as_bool() == Some(true);
        let p = &q.params;
        let decision = match q.method.as_str() {
            "item/tool/requestUserInput" => {
                let mut answers = json!({});
                for question in p["questions"].as_array().into_iter().flatten() {
                    let id = st(question, "id");
                    let s = st(&v["answers"], id).trim();
                    let list: Vec<&str> = if s.is_empty() || !allow {
                        vec![]
                    } else {
                        vec![s]
                    };
                    answers[id] = json!({"answers":list})
                }
                json!({"answers":answers})
            }
            "item/permissions/requestApproval" => {
                json!({"scope":"turn","permissions":if allow{p["permissions"].clone()}else{json!({})}})
            }
            "applyPatchApproval" | "execCommandApproval" => {
                json!({"decision":if allow{"approved"}else{"denied"}})
            }
            _ => json!({"decision":if allow{"accept"}else{"decline"}}),
        };
        if q.method == "background" {
            if allow {
                self.tool_call(&q.source, &q.room, q.rid, p, true)
            } else {
                self.tool_reply(&q.source, &q.room, q.rid, p, Err("用户拒绝后台执行".into()))
            }
        } else {
            self.answer(&q.source, q.rid, decision)
        }
        self.unwait(&q.room);
        self.event(
            &q.room,
            "info",
            if allow {
                "已回复 Codex 请求"
            } else {
                "已拒绝 Codex 请求"
            },
            "",
            "",
        );
        Ok(V::Null)
    }
    pub(crate) fn unwait(&mut self, room: &str) {
        if self.waiting.values().any(|q| q.room == room) {
            return;
        }
        if let Some(r) = self.s.rooms.get_mut(room).filter(|r| r.state == "waiting") {
            r.state = if r.active.is_empty() {
                "idle"
            } else {
                "running"
            }
            .into();
            self.changed()
        }
    }
}
