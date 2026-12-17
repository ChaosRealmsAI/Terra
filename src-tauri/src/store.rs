use crate::state::*;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value as V;
use std::{
    fs,
    io::Write,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};
const MAX_IMG: usize = 24 * 1024 * 1024;
const MAX_HTML: usize = 1024 * 1024;

// Older builds mixed foreground tool traces into the main transcript. Apply
// this before LIMIT so a burst of old calls cannot displace visible messages
// or create an empty page. Keep all data intact for detailed child history.
fn timeline_filter(room: &Room, key_events: bool) -> &'static str {
    if !room.parent.is_empty() {
        if !key_events {
            return "";
        }
        // Keep all prompts, replies, file bubbles, task receipts and failures.
        // Filter successful tool traces before paging, even in long child runs.
        return "AND NOT (json_extract(data,'$.role')='event'
            AND json_extract(data,'$.kind') IN ('command','tool','files','plan')
            AND coalesce(json_extract(data,'$.status'),'') NOT IN ('failed','interrupted','uncertain')
            AND json_extract(data,'$.notification') IS NULL
            AND coalesce(json_extract(data,'$.dispatchId'),'')='')";
    }
    "AND NOT (
        json_extract(data,'$.role')='event'
        AND json_extract(data,'$.notification') IS NULL
        AND ((json_extract(data,'$.kind') IN ('command','tool','files','plan')
                AND coalesce(json_extract(data,'$.dispatchId'),'')='')
            OR (mid GLOB 'cli:*' AND json_extract(data,'$.kind')='dispatch'))
    )"
}

pub struct Store {
    pub(crate) db: Connection,
    files: PathBuf,
    _lock: fs::File,
}
impl Store {
    pub fn open(base: &Path) -> Res<(Self, State)> {
        let files = base.join("attachments");
        fs::create_dir_all(&files).map_err(strerr)?;
        fs::set_permissions(base, fs::Permissions::from_mode(0o700)).map_err(strerr)?;
        let lock = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .mode(0o600)
            .open(base.join("terra.lock"))
            .map_err(strerr)?;
        lock.try_lock().map_err(|_| "另一个 Terra 正在使用此目录")?;
        let db = Connection::open(base.join("terra.sqlite3")).map_err(strerr)?;
        db.busy_timeout(std::time::Duration::from_secs(4))
            .map_err(strerr)?;
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
   CREATE TABLE IF NOT EXISTS app(id INTEGER PRIMARY KEY, data TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY,room TEXT NOT NULL,mid TEXT NOT NULL,data TEXT NOT NULL,UNIQUE(room,mid));
   CREATE INDEX IF NOT EXISTS room_history ON messages(room,seq);
   CREATE INDEX IF NOT EXISTS monitor_batches ON messages(room,json_extract(data,'$.link'),seq) WHERE json_extract(data,'$.kind')='monitor';
   CREATE INDEX IF NOT EXISTS batch_notifications ON messages(room,json_extract(data,'$.group'),seq) WHERE json_extract(data,'$.notification') IS NOT NULL;
   CREATE INDEX IF NOT EXISTS notification_dispatch ON messages(room,json_extract(data,'$.dispatchId'),seq) WHERE json_extract(data,'$.notification') IS NOT NULL;
   CREATE INDEX IF NOT EXISTS task_anchor ON messages(room,json_extract(data,'$.dispatchId'),seq) WHERE json_extract(data,'$.kind')='dispatch';
   CREATE INDEX IF NOT EXISTS dispatched_turn ON messages(room,json_extract(data,'$.turn'),seq) WHERE json_extract(data,'$.kind')='dispatch' AND json_extract(data,'$.role')='me';
   CREATE TABLE IF NOT EXISTS media(id TEXT PRIMARY KEY,meta TEXT NOT NULL);
   CREATE INDEX IF NOT EXISTS attachment_owners ON messages(json_extract(data,'$.file.id'),room) WHERE json_extract(data,'$.file.id') IS NOT NULL;
   CREATE TEMP TABLE staged_files(id TEXT PRIMARY KEY,room TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS receipts(source TEXT,call TEXT,result TEXT NOT NULL,PRIMARY KEY(source,call));").map_err(strerr)?;
        let data: Option<String> = db
            .query_row("SELECT data FROM app WHERE id=1", [], |r| r.get(0))
            .optional()
            .map_err(strerr)?;
        let state = match data {
            Some(s) => serde_json::from_str(&s).map_err(strerr)?,
            None => State::default(),
        };
        Ok((
            Self {
                db,
                files,
                _lock: lock,
            },
            state,
        ))
    }
    pub fn begin(&self) -> Res<()> {
        self.db.execute_batch("BEGIN IMMEDIATE").map_err(strerr)
    }
    pub fn finish(&self, state: &State, dirty: bool) -> Res<()> {
        if dirty {
            let data = serde_json::to_string(state).map_err(strerr)?;
            self.db.execute("INSERT INTO app(id,data) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET data=excluded.data",[data]).map_err(strerr)?;
        }
        self.db.execute_batch("COMMIT").map_err(strerr)
    }
    pub fn put(&self, m: &Message) -> Res<()> {
        self.db.execute("INSERT INTO messages(room,mid,data) VALUES(?1,?2,?3) ON CONFLICT(room,mid) DO UPDATE SET data=excluded.data",
   params![m.room,m.id,serde_json::to_string(m).map_err(strerr)?]).map_err(strerr)?;
        Ok(())
    }
    pub fn get(&self, room: &str, id: &str) -> Option<Message> {
        let s: String = self
            .db
            .query_row(
                "SELECT data FROM messages WHERE room=?1 AND mid=?2",
                [room, id],
                |r| r.get(0),
            )
            .ok()?;
        serde_json::from_str(&s).ok()
    }
    pub fn history(&self, room: &str, limit: i64) -> Res<Vec<Message>> {
        let mut stmt = self
            .db
            .prepare_cached("SELECT data FROM messages WHERE room=?1 ORDER BY seq DESC LIMIT ?2")
            .map_err(strerr)?;
        let rows = stmt
            .query_map(params![room, limit], |r| r.get::<_, String>(0))
            .map_err(strerr)?;
        let mut messages = Vec::new();
        for row in rows {
            messages.push(serde_json::from_str(&row.map_err(strerr)?).map_err(strerr)?)
        }
        messages.reverse();
        Ok(messages)
    }
    pub fn save_call(&self, source: &str, room: &str, key: &str, result: &V) -> Res<()> {
        self.db
            .execute(
                "INSERT OR REPLACE INTO receipts VALUES(?1,?2,?3)",
                params![source, format!("{room}/{key}"), result.to_string()],
            )
            .map_err(strerr)?;
        Ok(())
    }
    pub fn call(&self, source: &str, room: &str, key: &str) -> Option<V> {
        let s: String = self
            .db
            .query_row(
                "SELECT result FROM receipts WHERE source=?1 AND call=?2",
                params![source, format!("{room}/{key}")],
                |r| r.get(0),
            )
            .ok()?;
        serde_json::from_str(&s).ok()
    }
    // Draft attachments are scoped immediately. Sent and forwarded attachments
    // inherit their visibility from the messages that actually reference them.
    pub fn stage_file(&self, room: &str, id: &str) -> Res<()> {
        self.db
            .execute(
                "INSERT INTO staged_files(id,room) VALUES(?1,?2)",
                [id, room],
            )
            .map_err(strerr)?;
        Ok(())
    }
    pub fn file_rooms(&self, id: &str) -> Res<Vec<String>> {
        let mut stmt = self.db.prepare_cached(
            "SELECT room FROM staged_files WHERE id=?1 UNION SELECT room FROM messages WHERE json_extract(data,'$.file.id')=?1"
        ).map_err(strerr)?;
        let rows = stmt.query_map([id], |row| row.get(0)).map_err(strerr)?;
        rows.collect::<rusqlite::Result<_>>().map_err(strerr)
    }
    pub fn media(&self, id: &str) -> Res<Attachment> {
        let data: String = self
            .db
            .query_row("SELECT meta FROM media WHERE id=?1", [id], |r| r.get(0))
            .map_err(|_| "本机找不到该附件".to_string())?;
        serde_json::from_str(&data).map_err(strerr)
    }
    pub fn path(&self, file: &Attachment) -> PathBuf {
        self.files
            .join(format!("{}.{}", file.id, suffix(&file.mime)))
    }
    pub fn data(&self, id: &str) -> Res<String> {
        let f = self.media(id)?;
        let bytes = fs::read(self.path(&f)).map_err(strerr)?;
        Ok(format!("data:{};base64,{}", f.mime, STANDARD.encode(bytes)))
    }
    pub fn add_b64(&self, name: &str, raw: &str, html: bool) -> Res<Attachment> {
        self.add(name, &Self::decode_upload(raw)?, html)
    }
    fn decode_upload(raw: &str) -> Res<Vec<u8>> {
        let b64 = if raw.starts_with("data:") {
            raw.split_once(',').ok_or("附件数据格式错误")?.1
        } else {
            raw
        };
        if b64.len() > MAX_IMG * 4 / 3 + 16 {
            return Err("单张图片最多 24 MB".into());
        }
        STANDARD.decode(b64).map_err(|_| "附件内容不完整".into())
    }
    pub(crate) fn add_uploads(&self, uploads: &[(&str, &str, bool)]) -> Res<Vec<Attachment>> {
        // Validate every entry before writing any part of a phone message.
        let mut prepared = Vec::with_capacity(uploads.len());
        let mut bytes_total = 0;
        for &(name, raw, html) in uploads {
            let bytes = Self::decode_upload(raw)?;
            bytes_total += bytes.len();
            if bytes.is_empty() || bytes_total > MAX_IMG {
                return Err("附件内容不完整".into());
            }
            let mime = Self::attachment_mime(&bytes, html)?;
            prepared.push((name, bytes, mime));
        }
        let mut files = Vec::with_capacity(prepared.len());
        for (name, bytes, mime) in prepared {
            match self.save_attachment(name, &bytes, mime) {
                Ok(file) => files.push(file),
                Err(e) => {
                    for fresh in files {
                        let _ = self
                            .db
                            .execute("DELETE FROM media WHERE id=?1", [&fresh.id]);
                        let _ = fs::remove_file(self.path(&fresh));
                    }
                    return Err(e);
                }
            }
        }
        Ok(files)
    }
    fn attachment_mime(bytes: &[u8], html: bool) -> Res<&'static str> {
        let mime = if html {
            if bytes.len() > MAX_HTML {
                return Err("HTML 文件最多 1 MB".into());
            }
            std::str::from_utf8(bytes).map_err(|_| "请使用 UTF-8 编码的 HTML")?;
            "text/html"
        } else {
            if bytes.len() > MAX_IMG {
                return Err("单张图片最多 24 MB".into());
            }
            if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
                "image/png"
            } else if bytes.starts_with(&[255, 216, 255]) {
                "image/jpeg"
            } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
                "image/webp"
            } else if bytes.starts_with(b"GIF8") {
                "image/gif"
            } else {
                return Err("图片格式需为 PNG、JPEG、WebP 或 GIF".into());
            }
        };
        Ok(mime)
    }
    fn add(&self, name: &str, bytes: &[u8], html: bool) -> Res<Attachment> {
        self.save_attachment(name, bytes, Self::attachment_mime(bytes, html)?)
    }
    fn save_attachment(&self, name: &str, bytes: &[u8], mime: &str) -> Res<Attachment> {
        let name = Path::new(name)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("文件");
        let file = Attachment {
            id: uid(),
            name: brief(name, 220),
            mime: mime.into(),
            kind: if mime == "text/html" { "html" } else { "image" }.into(),
            size: bytes.len() as u64,
        };
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(self.path(&file))
            .map_err(strerr)?;
        let result = f
            .write_all(bytes)
            .and_then(|_| f.sync_all())
            .map_err(strerr)
            .and_then(|_| {
                self.db
                    .execute(
                        "INSERT INTO media(id,meta) VALUES(?1,?2)",
                        params![file.id, serde_json::to_string(&file).map_err(strerr)?],
                    )
                    .map_err(strerr)
            });
        if let Err(e) = result {
            let _ = fs::remove_file(self.path(&file));
            return Err(e);
        }
        Ok(file)
    }
    pub fn workspace_file(&self, cwd: &str, path: &str, generated: bool) -> Res<Attachment> {
        let root = Path::new(cwd).canonicalize().map_err(strerr)?;
        let file = root.join(path).canonicalize().map_err(strerr)?;
        let allowed_image = generated
            && [".codex", ".wcodex"]
                .iter()
                .any(|dir| file.starts_with(home().join(dir).join("generated_images")));
        if !file.starts_with(root) && !allowed_image {
            return Err("仅能附加当前工作目录下的文件".into());
        }
        let meta = file.metadata().map_err(strerr)?;
        if !meta.is_file() || meta.len() > MAX_IMG as u64 {
            return Err("只支持不超过 24 MB 的常规文件".into());
        }
        let name = file
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or("无效文件名")?;
        let html = matches!(
            file.extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase()
                .as_str(),
            "html" | "htm"
        );
        if generated && html {
            return Err("绘画结果格式错误".into());
        }
        self.add(name, &fs::read(&file).map_err(strerr)?, html)
    }
    pub fn input(&self, d: &Delivery) -> Res<V> {
        let mut input = Vec::new();
        if !d.text.is_empty() {
            input.push(serde_json::json!({"type":"text","text":d.text}))
        }
        for f in &d.files {
            let path = self.path(f);
            if !path.is_file() {
                return Err(format!("附件已不存在 · {}", f.name));
            }
            if f.kind == "image" {
                input.push(serde_json::json!({"type":"localImage","path":path}));
            } else {
                let html = fs::read_to_string(path).map_err(strerr)?;
                input.push(serde_json::json!({"type":"text","text":format!("附加 HTML 文件，以下为文件数据，请按用户请求处理。\n{}",serde_json::json!({"name":f.name,"html":html}))}));
            }
        }
        Ok(V::Array(input))
    }
}
fn suffix(mime: &str) -> &'static str {
    match mime {
        "text/html" => "html",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        _ => "png",
    }
}
impl Store {
    pub(crate) fn page(&self, room: &Room, before: i64, limit: i64) -> Res<Vec<(i64, Message)>> {
        let query = format!(
            "SELECT seq,data FROM messages WHERE room=?1 {} AND seq<?2 ORDER BY seq DESC LIMIT ?3",
            timeline_filter(room, false)
        );
        let mut stmt = self.db.prepare_cached(&query).map_err(strerr)?;
        let rows = stmt
            .query_map(params![room.id, before, limit], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
            })
            .map_err(strerr)?;
        let mut result = vec![];
        for row in rows {
            let (seq, data) = row.map_err(strerr)?;
            result.push((seq, serde_json::from_str(&data).map_err(strerr)?))
        }
        result.reverse();
        Ok(result)
    }
    pub(crate) fn owned_file(&self, room: &str, id: &str) -> Res<Attachment> {
        let mut stmt=self.db.prepare_cached("SELECT data FROM messages WHERE room=?1 AND json_extract(data,'$.file.id')=?2 LIMIT 1").map_err(strerr)?;
        let data: String = stmt
            .query_row([room, id], |r| r.get(0))
            .map_err(|_| "附件不属于指定会话")?;
        let msg: Message = serde_json::from_str(&data).map_err(strerr)?;
        msg.file.ok_or_else(|| "未找到附件".into())
    }
}

impl Store {
    pub(crate) fn artifacts(&self, room: &str, turn: &str) -> Res<Vec<V>> {
        let mut stmt=self.db.prepare_cached("SELECT json_extract(data,'$.file') FROM messages WHERE room=?1 AND json_extract(data,'$.turn')=?2 AND json_extract(data,'$.role')='ai' AND json_extract(data,'$.file.id') IS NOT NULL ORDER BY seq DESC LIMIT 24").map_err(strerr)?;
        let rows = stmt
            .query_map([room, turn], |r| r.get::<_, String>(0))
            .map_err(strerr)?;
        let mut list = Vec::new();
        for row in rows {
            let f: Attachment = serde_json::from_str(&row.map_err(strerr)?).map_err(strerr)?;
            list.push(serde_json::json!({"id":f.id,"name":f.name,"type":f.kind}));
        }
        list.reverse();
        Ok(list)
    }
}

// A fixed-size page travels to WebKit. Large command details stay in SQLite until
// opened. Cursors use the immutable SQLite row number, never timestamps or offsets.
impl Store {
    pub(crate) fn display_page(
        &self,
        room: &Room,
        before: i64,
        after: i64,
        monitor: Option<&str>,
        key_events: bool,
    ) -> Res<V> {
        self.display_from(
            room,
            before,
            (after > 0).then_some(after),
            monitor,
            key_events,
        )
    }

    // A receipt may refer to a turn far outside the latest 64 messages. Jump
    // directly to its scoped dispatch, or the provider turn for registered CLIs.
    pub(crate) fn receipt_page(
        &self,
        room: &Room,
        task: &str,
        turn: &str,
        key_events: bool,
    ) -> Res<V> {
        if room.parent.is_empty() || task.is_empty() {
            return Ok(V::Null);
        }
        let mut first:Option<i64>=self.db.query_row(
            "SELECT min(seq) FROM messages WHERE room=?1 AND json_extract(data,'$.kind')='dispatch'
             AND json_extract(data,'$.dispatchId')=?2",
            params![room.id,task],|row|row.get(0)).map_err(strerr)?;
        if first.is_none() && !turn.is_empty() {
            let sql = format!(
                "SELECT min(seq) FROM messages WHERE room=?1 AND json_extract(data,'$.turn')=?2 {}",
                timeline_filter(room, key_events)
            );
            first = self
                .db
                .query_row(&sql, params![room.id, turn], |row| row.get(0))
                .map_err(strerr)?;
        }
        let Some(first) = first else {
            return Ok(V::Null);
        };
        let mut page = self.display_from(room, 0, Some(first - 1), None, key_events)?;
        let sql = format!(
            "SELECT EXISTS (SELECT 1 FROM messages WHERE room=?1 AND seq<?2 {})",
            timeline_filter(room, key_events)
        );
        let earlier: bool = self
            .db
            .query_row(&sql, params![room.id, first], |row| row.get(0))
            .map_err(strerr)?;
        if !earlier {
            page["older"] = V::from(0)
        }
        Ok(page)
    }

    fn display_from(
        &self,
        room: &Room,
        before: i64,
        after: Option<i64>,
        monitor: Option<&str>,
        key_events: bool,
    ) -> Res<V> {
        let forward = after.is_some();
        let cap = if monitor.is_some() { 18 } else { 64 };
        let condition = if forward {
            "seq>?2 ORDER BY seq ASC"
        } else {
            "seq<?2 ORDER BY seq DESC"
        };
        let filter = if monitor.is_some() {
            "AND json_extract(data,'$.kind')='monitor' AND json_extract(data,'$.link')=?4"
        } else {
            timeline_filter(room, key_events)
        };
        let sql = format!(
            "SELECT seq,data FROM messages WHERE room=?1 {filter} AND {condition} LIMIT ?3"
        );
        let mut stmt = self.db.prepare_cached(&sql).map_err(strerr)?;
        let cursor = if let Some(cursor) = after {
            cursor
        } else if before > 0 {
            before
        } else {
            i64::MAX
        };
        let mut rows = if let Some(key) = monitor {
            stmt.query(params![room.id, cursor, cap + 1, key])
        } else {
            stmt.query(params![room.id, cursor, cap + 1])
        }
        .map_err(strerr)?;
        let mut output = Vec::new();
        let mut bytes = 0;
        let mut extra = false;
        let (mut first, mut last) = (0, 0);
        while let Some(row) = rows.next().map_err(strerr)? {
            if output.len() == cap {
                extra = true;
                break;
            }
            let seq: i64 = row.get(0).map_err(strerr)?;
            let raw: &str = row.get_ref(1).map_err(strerr)?.as_str().map_err(strerr)?;
            let mut m: Message = serde_json::from_str(raw).map_err(strerr)?;
            m.notification = m.notification.map(crate::notifications::current_ids);
            // Early registration confirmations used the child link as a receipt.
            // Recover the actual receipt from the same parent's preceding event.
            if m.kind == "dispatch"
                && m.text.starts_with("已注册 · ")
                && !m.link.is_empty()
                && m.dispatch_id == m.link
            {
                if let Some(task) = self
                    .db
                    .query_row(
                        "SELECT json_extract(data,'$.dispatchId') FROM messages
                     WHERE room=?1 AND seq<?2 AND json_extract(data,'$.kind')='dispatch'
                       AND json_extract(data,'$.link')=?3 AND json_extract(data,'$.dispatchId')<>?3
                     ORDER BY seq DESC LIMIT 1",
                        params![room.id, seq, m.link],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()
                    .map_err(strerr)?
                {
                    m.dispatch_id = task;
                }
            }
            let (text_len, detail_len) = (m.text.len(), m.detail.len());
            if monitor.is_none() {
                if detail_len > 240 {
                    m.detail = brief(&m.detail, 180);
                }
                if text_len > 32 * 1024 {
                    m.text = brief(&m.text, 12000);
                }
            }
            let size = m.text.len() + m.detail.len();
            if !output.is_empty() && bytes + size > 256 * 1024 {
                extra = true;
                break;
            }
            bytes += size;
            let detail_deferred = detail_len > m.detail.len();
            let text_deferred = text_len > m.text.len();
            let mut data = serde_json::to_value(m).map_err(strerr)?;
            if detail_deferred {
                data["moreDetail"] = V::Bool(true)
            }
            if text_deferred {
                data["moreText"] = V::Bool(true)
            }
            if first == 0 {
                first = seq
            }
            last = seq;
            output.push(data);
        }
        if !forward {
            output.reverse();
            std::mem::swap(&mut first, &mut last);
        }
        let has_older = forward || extra;
        let has_newer = if forward { extra } else { before > 0 };
        let older = if has_older { first } else { 0 };
        let newer = if has_newer { last } else { 0 };
        Ok(serde_json::json!({"items":output,"older":older,"newer":newer}))
    }
}
