//! Conversation API for a paired phone. Desktop grants are attached by
//! SessionHost. No remote filesystem paths, raw IPC types or provider handles.
use crate::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};
use std::io::{Read, Seek, SeekFrom};

mod controls;
mod tasks;

const CHUNK: usize = 60 * 1024;
const SYNC_VERSION: u8 = 3;
// Stream JSON into the receipt digest instead of allocating another copy of
// all the base64 data while a large attachment batch is pending.
#[derive(Default)]
struct ReceiptHash(Sha256);
impl std::io::Write for ReceiptHash {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.update(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
fn fingerprint(s: &str) -> String {
    STANDARD.encode(Sha256::digest(s.as_bytes()))
}
fn turn(r: &Room) -> String {
    if r.active.is_empty() {
        String::new()
    } else {
        fingerprint(&format!("{}\0{}", r.id, r.active))
    }
}
fn card(r: &Room) -> V {
    let model =
        if r.effective.model.is_empty() || r.active.is_empty() && !r.settings.model.is_empty() {
            &r.settings.model
        } else {
            &r.effective.model
        };
    json!({"id":r.id, "title":brief(&r.title,80), "preview":brief(&r.preview,100),
        "at":r.at, "pinned":r.pinned, "state":r.state, "activity":r.activity(), "unread":r.unread,
        "record":false, "source":r.source, "readOnly":r.external, "model":brief(model,128)})
}
fn visible(m: &Message) -> bool {
    m.file.is_some()
        || m.role == "me"
        || m.role == "ai"
        || (m.role == "event"
            && (matches!(
                m.kind.as_str(),
                "done"
                    | "dispatch"
                    | "reminder"
                    | "timer"
                    | "monitor"
                    | "failure"
                    | "error"
                    | "failed"
                    | "interrupted"
                    | "info"
                    | "schedule"
                    | "monitorStart"
                    | "monitorEnd"
            ) || m.notification.is_some()))
}
fn position(v: &V, key: &str) -> usize {
    v[key].as_u64().unwrap_or(0) as usize
}

impl Core {
    fn phone_root(&self, id: &str) -> Res<&Room> {
        let room = self.s.room(id)?;
        if room.is_debug() || !room.parent.is_empty() {
            return Err("会话不存在".into());
        }
        Ok(room)
    }
    pub(crate) fn phone(&mut self, v: &V) -> Res<V> {
        let op = st(v, "op");
        let id = st(v, "room");
        let manage = v["manage"] == true;
        if op == "list" {
            let mut rooms: Vec<_> = self
                .s
                .rooms
                .values()
                .filter(|r| r.parent.is_empty() && !r.is_debug())
                .collect();
            rooms.sort_by_key(|r| (!r.pinned, std::cmp::Reverse(r.at), &r.id));
            let offset = position(v, "offset").min(rooms.len());
            let page: Vec<_> = rooms
                .iter()
                .skip(offset)
                .take(40)
                .map(|r| card(r))
                .collect();
            return Ok(
                json!({"rooms":page,"total":rooms.len(),"offset":offset,"sync":SYNC_VERSION,"canDelete":true}),
            );
        }
        if manage && id.is_empty() {
            match op {
                "setup" => return self.phone_setup(v),
                "quota" => {
                    if v["refresh"] == true {
                        self.refresh_quotas();
                    }
                    return Ok(json!({"accounts":self.phone_accounts(true)}));
                }
                "create" if v["setup"].is_object() => return self.phone_commit(v),
                _ => {}
            }
        }
        // Check idempotency before looking up a room that may already be gone.
        if op == "delete" && manage && !id.is_empty() {
            return self.phone_commit(v);
        }
        if op != "send" || !id.is_empty() {
            self.phone_root(id)?;
        }
        match op {
            "read" => {
                if manage && v["open"] == true && !self.s.room(id)?.external {
                    self.connect_room(id);
                }
                self.phone_read(id, v["before"].as_i64().unwrap_or(0), manage)
            }
            "tasks" => Ok(self.phone_tasks(id, position(v, "offset"))),
            "message" => self.phone_message(id, v),
            "media" if manage => self.phone_media(id, v),
            "question" if manage => self.phone_question(id, st(v, "id")),
            "task" if manage => self.phone_task(id, v),
            "taskMessage" if manage => self.phone_task_message(id, v),
            "seen" if manage => {
                let r = self.s.rooms.get_mut(id).unwrap();
                if r.unread && v["at"].as_i64() == Some(r.at) {
                    r.unread = false;
                    self.changed();
                }
                Ok(json!({"ok":true}))
            }
            "send" => self.phone_commit(v),
            "settings" | "pin" | "rename" | "stop" | "retry" | "respond" | "taskAction"
                if manage && !self.s.room(id)?.external =>
            {
                self.phone_commit(v)
            }
            _ => Err("手机不支持该操作".into()),
        }
    }

    fn phone_page(&self, room: &Room, before: i64, manage: bool) -> Res<V> {
        let page = self
            .store
            .page(room, if before > 0 { before } else { i64::MAX }, 41)?;
        let mut messages = Vec::new();
        let mut size = 0;
        let mut older = 0;
        let mut first = 0;
        for (seq, m) in page.into_iter().rev() {
            if first > 0 && (messages.len() >= 40 || size >= 42_000) {
                older = first;
                break;
            }
            first = seq;
            if !visible(&m) {
                continue;
            }
            let text = match &m.file {
                Some(f) => format!("[附件] {}", brief(&f.name, 128)),
                None => brief(&m.text, 4000),
            };
            if text.trim().is_empty() {
                continue;
            }
            let short = m.file.is_none() && text != m.text;
            let mut msg = json!({"id":m.id,"role":m.role,"kind":m.kind,"text":text,"at":m.at,
                "short":short,"status":m.status,"seq":seq});
            if let Some(p) = &m.parameters {
                msg["parameters"] = json!(p);
            }
            if manage && room.parent.is_empty() {
                if let Some(f) = &m.file {
                    msg["file"] = json!(f);
                }
                if m.role == "me" && !m.group.is_empty() {
                    msg["group"] = json!(m.group);
                }
            }
            size += msg.to_string().len();
            messages.push(msg);
        }
        if older == 0 && first > 0 && !self.store.page(room, first, 1)?.is_empty() {
            older = first
        }
        messages.reverse();
        Ok(json!({"messages":messages,"older":older}))
    }
    fn phone_read(&self, id: &str, before: i64, manage: bool) -> Res<V> {
        let room = self.phone_root(id)?;
        let mut result = self.phone_page(room, before, manage)?;
        result["room"] = card(room);
        result["sync"] = json!(SYNC_VERSION);
        if before > 0 {
            return Ok(result);
        }
        let mut tasks = self.phone_tasks(id, 0);
        result["tasks"] = tasks["tasks"].take();
        result["taskCount"] = tasks["taskCount"].take();
        if manage {
            result["controls"] = self.phone_controls(room);
            result["questions"] = self.phone_questions(id);
            result["retry"] = json!(self
                .s
                .outbox
                .iter()
                .rev()
                .filter(|d| d.room == id
                    && d.category == "chat"
                    && matches!(d.stage.as_str(), "failed" | "uncertain"))
                .take(24)
                .map(|d| json!({"id":d.id,"stage":d.stage,"title":brief(&d.text,56)}))
                .collect::<Vec<_>>());
        }
        Ok(result)
    }
    fn phone_message(&self, id: &str, v: &V) -> Res<V> {
        let m = self
            .store
            .get(id, st(v, "id"))
            .filter(visible)
            .ok_or("消息不存在")?;
        if m.file.is_some() {
            return Err("请读取附件".into());
        }
        let offset = position(v, "offset");
        let rest = m.text.get(offset..).ok_or("无效位置")?;
        let mut n = rest.len().min(18_000);
        while !rest.is_char_boundary(n) {
            n -= 1
        }
        Ok(json!({"text":&rest[..n],"next":if n<rest.len(){offset+n}else{0}}))
    }
    fn phone_media(&self, id: &str, v: &V) -> Res<V> {
        let f = self.store.owned_file(id, st(v, "id"))?;
        let offset = position(v, "offset");
        if offset >= f.size as usize || !offset.is_multiple_of(CHUNK) {
            return Err("无效位置".into());
        }
        let mut file = std::fs::File::open(self.store.path(&f)).map_err(strerr)?;
        file.seek(SeekFrom::Start(offset as u64)).map_err(strerr)?;
        let mut chunk = vec![0u8; (f.size as usize - offset).min(CHUNK)];
        file.read_exact(&mut chunk).map_err(strerr)?;
        Ok(json!({"id":f.id,"total":f.size,"offset":offset,"chunk":STANDARD.encode(chunk)}))
    }

    // An ACK may get lost while swapping networks. A retry reuses the original
    // request ID and must not queue a second turn or approve a later request.
    fn phone_commit(&mut self, v: &V) -> Res<V> {
        let uid = st(v, "request");
        if uuid::Uuid::parse_str(uid).is_err() {
            return Err("无效请求".into());
        }
        let op = st(v, "op");
        let legacy = op == "send"
            && v["uploads"].is_null()
            && v["setup"].is_null()
            && v["expected"].is_null();
        let digest = if legacy {
            fingerprint(&format!("{}\0{}", st(v, "room"), st(v, "text").trim()))
        } else {
            let mut hash = ReceiptHash::default();
            serde_json::to_writer(&mut hash, v).map_err(strerr)?;
            STANDARD.encode(hash.0.finalize())
        };
        let category = if op == "send" { "text" } else { op };
        if let Some(prior) = self.store.call("terra-mobile", category, uid) {
            if prior["digest"] != digest {
                return Err("重复请求内容不一致".into());
            }
            return Ok(prior["ack"].clone());
        }
        let ack = match op {
            "send" => self.phone_send(v)?,
            "create" => {
                // Keep the Mac's active room, draft and outbox independent.
                let room = self.phone_new(&v["setup"])?;
                let id = room.id.clone();
                self.s.rooms.insert(id.clone(), room);
                self.changed();
                json!({"room":id})
            }
            "delete" if v["manage"] == true => {
                self.delete_conversation(st(v, "room"), v)?;
                json!({"ok":true})
            }
            _ => self.phone_change(v)?,
        };
        if let Err(e) = self.store.save_call(
            "terra-mobile",
            category,
            uid,
            &json!({"digest":digest,"ack":ack}),
        ) {
            self.failures.push(e);
            return Err("保存手机消息回执失败".into());
        }
        Ok(ack)
    }
    fn phone_send(&mut self, v: &V) -> Res<V> {
        let text = st(v, "text").trim();
        let origin = st(v, "room");
        let uploads = v["uploads"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        if (text.is_empty() && uploads.is_empty())
            || text.chars().count() > 16_000
            || text.contains('\0')
            || uploads.len() > 12
            || uploads.iter().map(|f| st(f, "data").len()).sum::<usize>() > 32 * 1024 * 1024 + 48
        {
            return Err("消息格式或长度不正确".into());
        }
        if !v["room"].is_string()
            || origin.len() > 128
            || (origin.is_empty() && v["new"] != true)
            || (v["manage"] != true && (!uploads.is_empty() || !v["setup"].is_null()))
        {
            return Err("请选择会话".into());
        }
        let fresh = if origin.is_empty() {
            Some(self.phone_new(&v["setup"])?)
        } else {
            let room = self.phone_root(origin)?;
            if room.external {
                return Err("此会话不允许手机续聊".into());
            }
            if !v["expected"].is_null() {
                self.check_version(room, st(v, "expected"))?;
            }
            None
        };
        let mut batch = Vec::new();
        for f in uploads {
            let name = st(f, "name");
            let lower = name.to_lowercase();
            if name.is_empty()
                || name.contains(['/', '\\', '\0'])
                || name.chars().count() > 220
                || st(f, "data").is_empty()
            {
                return Err("附件内容不完整".into());
            }
            batch.push((
                name,
                st(f, "data"),
                lower.ends_with(".html") || lower.ends_with(".htm"),
            ));
        }
        let files = self.store.add_uploads(&batch)?;
        let id = if let Some(room) = fresh {
            let id = room.id.clone();
            self.s.rooms.insert(id.clone(), room);
            id
        } else {
            origin.to_owned()
        };
        let draft = self.s.room(&id)?.draft.clone();
        let job = self.queue(&id, text, files, "chat", "")?;
        if let Some(r) = self.s.rooms.get_mut(&id) {
            r.draft = draft
        }
        Ok(json!({"room":id,"delivery":job}))
    }
}
