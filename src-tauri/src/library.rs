//! Actions shared by the sidebar and a phone with a management grant.
//! Only Terra's copy is removed. Codex threads and workspace files are external.
use crate::*;

impl Core {
    pub(crate) fn rename_conversation(&mut self, id: &str, title: &str) -> Res<()> {
        let title = title.trim();
        if title.is_empty() || title.chars().count() > 68 || title.contains(char::is_control) {
            return Err("会话标题无效".into());
        }
        let room = self.s.rooms.get_mut(id).ok_or("会话不存在")?;
        room.title = title.into();
        self.changed();
        Ok(())
    }

    pub(crate) fn delete_conversation(&mut self, id: &str, input: &V) -> Res<()> {
        let root = self.s.room(id)?;
        if !root.parent.is_empty() || root.is_debug() || root.external {
            return Err("会话不存在".into());
        }
        // A delayed confirmation must not delete a different room or new replies.
        if input["confirmed"] != true
            || input["title"] != root.title
            || input["at"].as_i64() != Some(root.at)
        {
            return Err("会话已更新，请重新确认删除".into());
        }
        let group: HashSet<_> = self
            .s
            .rooms
            .keys()
            .filter(|key| self.s.owner(key) == id)
            .cloned()
            .collect();
        let owned = |room: &str| group.contains(room);
        if group.iter().any(|key| {
            let r = &self.s.rooms[key];
            !r.active.is_empty()
                || r.forward.is_some()
                || self.opening.contains(key)
                || matches!(
                    r.state.as_str(),
                    "running" | "queued" | "waiting" | "stopping"
                )
        }) || self.s.jobs.values().any(|j| {
            owned(&j.room) && matches!(j.state.as_str(), "queued" | "running" | "stopping")
        }) || self.s.monitors.values().any(|m| owned(&m.room) && m.live())
            || self
                .s
                .outbox
                .iter()
                .any(|d| owned(&d.room) && !matches!(d.stage.as_str(), "failed" | "uncertain"))
            || self.s.reports.iter().any(|r| owned(&r.room))
            || self.waiting.values().any(|q| owned(&q.room))
        {
            return Err("请先停止会话和后台任务，再删除".into());
        }
        // Run inside the same write transaction as the catalog update. A store
        // failure aborts the transaction without unlinking attachment files.
        match self.store.delete_history(&group) {
            Ok(files) => self.removed_files.extend(files),
            Err(error) => {
                self.failures.push(error);
                return Err("无法删除会话".into());
            }
        }
        self.s.jobs.retain(|_, job| !owned(&job.room));
        self.s
            .timers
            .retain(|_, timer| !owned(&timer.room) && !owned(&timer.target));
        self.s.monitors.retain(|_, monitor| !owned(&monitor.room));
        self.s.outbox.retain(|item| !owned(&item.room));
        self.fragments.retain(|(room, _), _| !owned(room));
        for key in group {
            let room = self.s.rooms.remove(&key).unwrap();
            self.last_active.remove(&key);
            self.journals.forget(&key);
            self.forget_remote(&key);
            if self.loaded.remove(&key)
                && self.ready(&room.source)
                && !room.thread.is_empty()
                && self.s.locate(&room.source, &room.thread).is_none()
            {
                self.rpc(
                    &room.source,
                    Op::Detach(key),
                    "thread/unsubscribe",
                    json!({"threadId":room.thread}),
                );
            }
        }
        if self.s.selected == id {
            self.s.restore_libraries();
        }
        self.changed();
        Ok(())
    }
}

impl Store {
    fn delete_history(&self, group: &HashSet<String>) -> Res<Vec<PathBuf>> {
        let mut candidates = HashSet::<String>::new();
        let mut media = self.db.prepare_cached(
            "SELECT json_extract(data, '$.file.id') FROM messages WHERE room=?1 AND json_extract(data, '$.file.id') IS NOT NULL
             UNION SELECT id FROM staged_files WHERE room=?1").map_err(strerr)?;
        for id in group {
            for file in media
                .query_map([id], |row| row.get::<_, String>(0))
                .map_err(strerr)?
            {
                candidates.insert(file.map_err(strerr)?);
            }
            self.db
                .execute("DELETE FROM staged_files WHERE room=?1", [id])
                .map_err(strerr)?;
            self.db
                .execute("DELETE FROM messages WHERE room=?1", [id])
                .map_err(strerr)?;
            self.db
                .execute(
                    "DELETE FROM receipts WHERE instr(call, ?1)=1",
                    [format!("{id}/")],
                )
                .map_err(strerr)?;
        }
        let mut remove = Vec::new();
        for id in candidates {
            if !self.file_rooms(&id)?.is_empty() {
                continue;
            }
            if let Ok(file) = self.media(&id) {
                if file.id == id && uuid::Uuid::parse_str(&id).is_ok() {
                    remove.push(self.path(&file));
                    self.db
                        .execute("DELETE FROM media WHERE id=?1", [id])
                        .map_err(strerr)?;
                }
            }
        }
        Ok(remove)
    }
}
