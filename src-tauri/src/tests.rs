mod ai_cli;
mod phone;
use super::*;
use std::fs;

struct Temp(PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn fixture() -> (Temp, Core, String) {
    let base = Temp(std::env::temp_dir().join(format!("terra-unit-{}", uid())));
    let (store, mut s) = Store::open(&base.0).unwrap();
    let (tx, _rx) = mpsc::sync_channel(32);
    let mut root = Room::new("codex", base.0.to_str().unwrap(), Settings::default());
    root.thread = uid();
    root.session = root.thread.clone();
    let id = root.id.clone();
    s.selected = id.clone();
    s.rooms.insert(id.clone(), root);
    let core = Core::new(store, s, tx, HashMap::new(), Box::new(|_| {}));
    (base, core, id)
}
#[test]
fn no_delivery_before_ack_and_no_double_ack() {
    let (_tmp, mut c, id) = fixture();
    let key = c.queue(&id, "hi", vec![], "chat", "").unwrap();
    assert_eq!(c.store.history(&id, 1).unwrap()[0].status, "queued");
    let turn = uid();
    c.delivered(&key, &turn);
    c.delivered(&key, &turn);
    assert_eq!(c.s.rooms[&id].turn_count, 1);
    assert_eq!(c.store.history(&id, 1).unwrap()[0].status, "read");
    assert!(c.s.outbox.is_empty())
}
#[test]
fn same_call_never_starts_two_timers() {
    let (_tmp, mut c, id) = fixture();
    let p = json!({"tool":"terra_schedule","callId":uid(),"arguments":{"title":"test","prompt":"fire","delay_seconds":1}});
    c.tool_call("codex", &id, json!(1), &p, true);
    c.tool_call("codex", &id, json!(2), &p, true);
    assert_eq!(c.s.timers.len(), 1);
    let fire = c.s.timers.values().next().unwrap().next;
    c.due(fire - 1);
    assert!(c.s.outbox.is_empty());
    c.due(fire);
    c.due(fire + 10000);
    assert_eq!(c.s.outbox.len(), 1);
    assert_eq!(c.s.outbox[0].room, id);
    let envelope = c.s.outbox[0].id.clone();
    assert!(c
        .seal_notifications(&envelope, fire + 10001)
        .unwrap()
        .text
        .contains("fire"))
}
#[test]
fn missed_intervals_coalesce_without_drift() {
    let (_tmp, mut c, id) = fixture();
    let a = json!({"title":"watch","prompt":"status","every_seconds":10});
    let t = Timer::build(&id, &id, &a, "a", 100000).unwrap();
    let tid = t.id.clone();
    c.s.timers.insert(tid.clone(), t);
    c.due(205000);
    c.due(209999);
    assert_eq!(c.s.outbox.len(), 1);
    assert_eq!(c.s.timers[&tid].next, 210000);
    c.timer_action(&id, &tid, "pause").unwrap();
    c.due(250000);
    assert_eq!(c.s.outbox.len(), 1)
}
#[test]
fn interrupted_delivery_is_held_for_confirmation() {
    let (tmp, mut c, id) = fixture();
    let key = c.queue(&id, "please run", vec![], "chat", "").unwrap();
    c.s.outbox[0].stage = "sending".into();
    c.store.begin().unwrap();
    c.store.finish(&c.s, true).unwrap();
    drop(c);
    let (store, s) = Store::open(&tmp.0).unwrap();
    let (tx, _) = mpsc::sync_channel(2);
    let mut recovered = Core::new(store, s, tx, HashMap::new(), Box::new(|_| {}));
    recovered.recover().unwrap();
    assert_eq!(recovered.s.outbox[0].stage, "uncertain");
    assert!(recovered.buffered.is_empty());
    recovered.retry(&key).unwrap();
    assert_eq!(recovered.s.outbox[0].stage, "queued")
}
#[test]
fn deferred_image_precedes_summary_and_is_scoped_to_owner() {
    let (_tmp, mut c, parent) = fixture();
    let mut child = Room::new("wcodex", &c.s.rooms[&parent].cwd, Settings::default());
    let id = child.id.clone();
    let turn = uid();
    let thread = uid();
    child.thread = thread.clone();
    child.session = thread.clone();
    child.parent = parent.clone();
    c.s.rooms.insert(id.clone(), child);
    c.turn_started(&id, &turn);
    c.notification("wcodex","item/completed",&json!({"turnId":turn,"threadId":thread,"item":{"type":"imageGeneration","id":"generated","status":"completed","fileId":"deferred-image"}}));
    let request = *c.pending.keys().next().unwrap();
    c.notification(
        "wcodex",
        "turn/completed",
        &json!({"threadId":thread,"turn":{"id":turn,"status":"completed"}}),
    );
    c.flush_reports();
    assert!(c.s.outbox.is_empty());
    let encoded="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X1iYAAAAASUVORK5CYII=";
    c.wire_message("wcodex", json!({"id":request,"result":{"result":encoded}}))
        .unwrap();
    c.flush_reports();
    c.flush_reports();
    assert_eq!(c.s.outbox.len(), 1);
    let attachment = c
        .store
        .history(&id, 1)
        .unwrap()
        .pop()
        .unwrap()
        .file
        .unwrap();
    let batch = c.s.outbox[0].id.clone();
    assert!(c
        .seal_notifications(&batch, now())
        .unwrap()
        .text
        .contains(&attachment.id));
    assert!(c.store.owned_file(&parent, &attachment.id).is_err());
    assert!(c
        .read_registered("unrelated", &json!({"session_id":id}))
        .is_err());
    assert!(c
        .read_registered(&parent, &json!({"session_id":id}))
        .is_ok())
}

#[test]
fn pages_are_bounded_and_linked_in_both_directions() {
    let (_tmp, mut c, id) = fixture();
    let monitor = uid();
    c.store.begin().unwrap();
    for i in 0..2000 {
        let mut m = Message::event(&id, "monitor", i.to_string());
        m.detail = "x".repeat(1300);
        if i % 2 == 0 {
            m.link = monitor.clone()
        }
        c.put(&m);
    }
    c.store.finish(&c.s, true).unwrap();
    let latest = c
        .action(&json!({"type":"snapshot","compact":true}))
        .unwrap();
    assert_eq!(latest["messages"].as_array().unwrap().len(), 64);
    assert_eq!(latest["messages"][0]["text"], "1936");
    assert_eq!(latest["messages"][0]["moreDetail"], true);
    let previous = c
        .action(&json!({"type":"page","room":id,"before":latest["page"]["older"]}))
        .unwrap();
    assert_eq!(previous["items"][63]["text"], "1935");
    let next = c
        .action(&json!({"type":"page","room":id,"after":previous["newer"]}))
        .unwrap();
    assert_eq!(next["items"], latest["messages"]);
    assert_eq!(next["newer"], 0);
    let log = c
        .store
        .display_page(&c.s.rooms[&id], 0, 0, Some(&monitor), false)
        .unwrap();
    assert_eq!(log["items"].as_array().unwrap().len(), 18);
    assert_eq!(log["items"][17]["text"], "1998");
    assert_eq!(log["items"][17]["detail"].as_str().unwrap().len(), 1300);
    let first = c
        .store
        .display_page(&c.s.rooms[&id], 20, 0, None, false)
        .unwrap();
    assert_eq!(first["older"], 0);
    assert_eq!(first["items"][0]["text"], "0");
}
#[test]
fn imported_rooms_resume_in_place_without_replaying_old_work() {
    let (_tmp, mut c, id) = fixture();
    let thread = c.s.rooms[&id].thread.clone();
    c.s.rooms.get_mut(&id).unwrap().record = "原验收说明".into();
    c.s.restore_libraries();
    assert_eq!(c.s.locate("codex", &thread), Some(id.clone()));
    c.action(&json!({"type":"boot","compact":true})).unwrap();
    assert!(c.action(&json!({"type":"select","room":id})).is_err());
    assert_eq!(
        c.action(&json!({"type":"debugSessions","enabled":true}))
            .unwrap(),
        true
    );
    c.action(&json!({"type":"select","room":id})).unwrap();
    assert!(c.s.outbox.is_empty());
    for op in ["settings", "pin", "rename", "draft"] {
        c.action(&json!({"type":op,"room":id,"text":"hello","title":"接着聊","settings":{"effort":"high"}})).unwrap();
    }
    assert_eq!(c.s.rooms[&id].draft, "hello");
    for state in ["done", "failed", "interrupted"] {
        c.s.rooms.get_mut(&id).unwrap().state = state.into();
        let key = c
            .action(&json!({"type":"send","room":id,"text":"continue"}))
            .unwrap();
        assert_eq!(c.s.outbox.len(), 1);
        assert_eq!(c.s.outbox[0].settings.effort, "high");
        c.delivered(key.as_str().unwrap(), &uid());
        assert_eq!(c.s.rooms[&id].thread, thread);
        assert_eq!(c.s.rooms[&id].draft, "");
        assert!(c.s.rooms[&id].continued);
        c.s.rooms.get_mut(&id).unwrap().active.clear();
    }
    assert_eq!(c.s.rooms.len(), 2);
    assert!(c.s.rooms[&id].is_debug());
    c.inject(&id, "monitor", "new event", "new detail", &uid(), json!({}));
    assert_eq!(c.s.outbox.len(), 1);
}

#[test]
fn child_followup_reuses_thread_and_never_crosses_the_selected_root() {
    let (_tmp, mut c, parent) = fixture();
    let mut child = Room::new("wcodex", &c.s.rooms[&parent].cwd, Settings::default());
    child.parent = parent.clone();
    child.record = "sample".into();
    child.external = true;
    child.watch_initialized = true;
    child.state = "done".into();
    child.thread = uid();
    let id = child.id.clone();
    let thread = child.thread.clone();
    c.s.rooms.insert(id.clone(), child);
    let other = Room::new("codex", "/", Settings::default());
    let second = other.id.clone();
    c.s.rooms.insert(second.clone(), other);
    let msg = json!({"type":"continueChild","room":id,"text":"continue"});
    c.s.selected = second;
    assert!(c.action(&msg).is_err());
    assert!(c.s.outbox.is_empty());
    c.s.selected = parent.clone();
    c.action(&json!({"type":"childDraft","room":id,"text":"draft"}))
        .unwrap();
    let receipt = c.action(&msg).unwrap();
    assert_eq!(receipt["terra_id"], id);
    assert_eq!(receipt["owner_terra_id"], parent);
    assert_eq!(c.s.rooms[&id].thread, thread);
    assert_eq!(c.s.rooms[&id].draft, "");
    assert_eq!(c.s.rooms[&id].source, "wcodex");
    assert!(!c.s.rooms[&id].external);
    assert_eq!(c.s.outbox[0].room, id);
    assert_eq!(c.s.outbox[0].id, receipt["task_id"]);
    assert_eq!(
        c.store.history(&parent, 1).unwrap()[0].dispatch_id,
        receipt["task_id"]
    );
}

#[test]
fn one_envelope_per_session_budget_chat_priority_and_restart() {
    let (base, mut c, room) = fixture();
    let other = Room::new("codex", "/", Settings::default());
    let decoy = other.id.clone();
    c.s.rooms.insert(decoy.clone(), other);
    c.store.begin().unwrap();
    let dispatch = uid();
    for i in 0..1000 {
        c.inject(
            &room,
            "monitor",
            "watch",
            &format!("{i}: {}", "内容".repeat(400)),
            &dispatch,
            json!({"type":"monitor","monitor_id":dispatch}),
        );
    }
    let failed = uid();
    c.inject(
        &room,
        "failure",
        "compile failed",
        "broken",
        &failed,
        json!({"type":"command","job_id":failed}),
    );
    assert_eq!(c.s.outbox.len(), 1);
    let batch = c.s.outbox[0].id.clone();
    let t = c.s.outbox[0].created + 1000;
    let page = c
        .store
        .notification_page(&room, &json!({"batch_id":batch}))
        .unwrap();
    assert_eq!(page["total"], 1001);
    assert_eq!(page["items"][0]["dispatch_id"], failed);
    assert_eq!(page["items"].as_array().unwrap().len(), 8);
    assert_eq!(page["remaining"], 993);
    assert_eq!(page["next_cursor"], 8);
    let notice = &page["items"][1]["notification_id"];
    let next = c
        .store
        .notification_page(&room, &json!({"batch_id":batch,"cursor":8}))
        .unwrap();
    assert_ne!(
        page["items"][0]["notification_id"],
        next["items"][0]["notification_id"]
    );
    let detail = c
        .store
        .notification_page(&room, &json!({"notification_id":notice}))
        .unwrap();
    assert!(detail["detail"].as_str().unwrap().chars().count() > 700);
    assert!(c
        .store
        .notification_page(&decoy, &json!({"notification_id":notice}))
        .is_err());
    assert_eq!(
        c.store
            .notification_page(&decoy, &json!({"batch_id":batch}))
            .unwrap()["total"],
        0
    );
    assert_eq!(
        c.store
            .notification_page(&room, &json!({"dispatch_id":dispatch}))
            .unwrap()["total"],
        1000
    );
    let direct = c.queue(&room, "hello", vec![], "chat", "").unwrap();
    assert_eq!(c.ready_deliveries(t), vec![direct.clone()]);
    c.delivered(&direct, "user-turn");
    assert_eq!(c.ready_deliveries(t), vec![batch.clone()]);
    let d = c.seal_notifications(&batch, t).unwrap();
    assert!(d.text.len() <= 16384);
    c.s.outbox[0].stage = "sending".into();
    c.inject(
        &room,
        "done",
        "next",
        "next",
        &uid(),
        json!({"type":"command"}),
    );
    assert_eq!(c.s.outbox.len(), 2);
    assert!(c.ready_deliveries(t + 9000).is_empty());
    c.delivered(&batch, "delivered-batch");
    assert_eq!(
        c.store.get(&room, notice.as_str().unwrap()).unwrap().turn,
        "delivered-batch"
    );
    assert!(c.ready_deliveries(t + 4999).is_empty());
    for n in 1..6 {
        let next = c.s.outbox[0].id.clone();
        assert_eq!(c.ready_deliveries(t + 5000 * n), vec![next.clone()]);
        c.seal_notifications(&next, t + 5000 * n).unwrap();
        c.delivered(&next, &uid());
        c.inject(
            &room,
            "done",
            "next",
            "next",
            &uid(),
            json!({"type":"command"}),
        );
    }
    assert!(c.ready_deliveries(t + 59999).is_empty());
    let pending = c.s.outbox[0].id.clone();
    c.inject(
        &decoy,
        "done",
        "other",
        "other",
        &uid(),
        json!({"type":"command"}),
    );
    assert_eq!(
        c.ready_deliveries(t + 59000),
        vec![c.s.outbox[1].id.clone()]
    );
    c.s.rooms.get_mut(&room).unwrap().active.clear();
    c.store.finish(&c.s, true).unwrap();
    drop(c);
    let (store, s) = Store::open(&base.0).unwrap();
    let (tx, _) = mpsc::sync_channel(8);
    let mut reopened = Core::new(store, s, tx, HashMap::new(), Box::new(|_| {}));
    reopened.recover().unwrap();
    assert!(!reopened.ready_deliveries(t + 59999).contains(&pending));
    assert!(reopened.ready_deliveries(t + 60000).contains(&pending));
    assert!(reopened
        .seal_notifications(&pending, t + 60000)
        .unwrap()
        .text
        .contains("next"));
}
#[test]
fn batch_retry_keeps_the_same_ids_and_bytes() {
    let (_base, mut c, room) = fixture();
    c.inject(
        &room,
        "done",
        "title",
        "read once",
        &uid(),
        json!({"type":"command"}),
    );
    let batch = c.s.outbox[0].id.clone();
    let first = c.seal_notifications(&batch, now()).unwrap().text;
    c.fail_send(&batch, "connection closed", true);
    c.inject(
        &room,
        "done",
        "later",
        "another message",
        &uid(),
        json!({"type":"command"}),
    );
    assert!(c.ready_deliveries(now() + 6000).is_empty());
    c.retry(&batch).unwrap();
    assert_eq!(
        c.seal_notifications(&batch, now() + 6000).unwrap().text,
        first
    );
    assert_eq!(c.s.rooms[&room].notice_times.len(), 1);
    c.delivered(&batch, "one");
    c.delivered(&batch, "one");
    let rows = c.store.history(&room, 10).unwrap();
    assert_eq!(
        rows.iter()
            .filter(|m| m.group == batch && m.status == "read")
            .count(),
        1
    );
    assert_eq!(c.s.outbox.len(), 1);
}
#[test]
fn same_child_two_steers_match_both_receipts_even_after_another_dispatch() {
    let (_base, mut c, parent) = fixture();
    let mut child = Room::new("codex", "/", Settings::default());
    let id = child.id.clone();
    child.parent = parent.clone();
    c.s.rooms.insert(id.clone(), child);
    let first = c.queue(&id, "one", vec![], "dispatch", "t1").unwrap();
    c.delivered(&first, "child-turn");
    let second = c.queue(&id, "two", vec![], "dispatch", "t1").unwrap();
    c.delivered(&second, "child-turn");
    c.report_turn(&id, "child-turn", "done", "two results");
    let third = c.queue(&id, "three", vec![], "dispatch", "t2").unwrap();
    c.delivered(&third, "next-turn");
    c.flush_reports();
    for dispatch in [&first, &second] {
        let result = c
            .store
            .notification_page(&parent, &json!({"dispatch_id":dispatch}))
            .unwrap();
        assert_eq!(result["items"][0]["dispatch_ids"], json!([first, second]));
        assert_eq!(result["items"][0]["terra_id"], id);
    }
    assert_eq!(
        c.store
            .notification_page(&parent, &json!({"dispatch_id":third}))
            .unwrap()["total"],
        0
    );
}

#[test]
fn all_task_receipts_use_one_key_per_dispatch() {
    let (_base, mut c, parent) = fixture();
    let mut seen = HashSet::new();
    for i in 0..30 {
        let k = uid();
        let tool = if i % 2 == 0 {
            "terra_schedule"
        } else {
            "terra_dispatch_ai"
        };
        let mut a = json!({"title":"same","prompt":"one","delay_seconds":120});
        if i % 2 == 1 {
            if let Some(existing) = c.s.rooms.values().find(|r| r.parent == parent) {
                a["session_id"] = json!(existing.id);
            }
        }
        let p = json!({"tool":tool,"callId":k,"arguments":a,"turnId":format!("root-{i}")});
        c.tool_call("codex", &parent, json!(1), &p, true);
        let receipt = c.store.call("codex", &parent, &k).unwrap();
        let r: V =
            serde_json::from_str(receipt["contentItems"][0]["text"].as_str().unwrap()).unwrap();
        let id = r["task_id"].as_str().unwrap();
        assert!(uuid::Uuid::parse_str(id).is_ok() && seen.insert(id.to_owned()));
        assert_eq!(r["task_id"], r["dispatch_id"]);
        if tool == "terra_dispatch_ai" {
            assert_ne!(r["terra_id"], r["task_id"]);
            c.delivered(id, &format!("child-{i}"));
            c.report_turn(
                r["terra_id"].as_str().unwrap(),
                &format!("child-{i}"),
                "done",
                "report",
            );
            c.flush_reports();
            let got = c
                .store
                .notification_page(&parent, &json!({"task_id":id}))
                .unwrap();
            assert_eq!(got["items"][0]["task_id"], id);
            assert_eq!(got["total"], 1);
        }
        c.tool_call("codex", &parent, json!(2), &p, true);
        assert_eq!(receipt, c.store.call("codex", &parent, &k).unwrap());
    }
    assert_eq!(c.s.rooms.len(), 2);
    assert_eq!(c.s.timers.len(), 15);
    let page = c.task_page(&parent, &json!({"limit":4}), false);
    assert_eq!(page["total"], 16);
    assert_eq!(page["next_cursor"], 4);
    assert!(page["timers"]
        .as_array()
        .unwrap()
        .iter()
        .all(|v| seen.contains(v["task_id"].as_str().unwrap())));
}

#[test]
fn desktop_detail_actions_are_scoped_to_the_selected_tree() {
    let (_tmp, mut c, a) = fixture();
    let cwd = c.s.rooms[&a].cwd.clone();
    let other = Room::new("codex", &cwd, Settings::default());
    let b = other.id.clone();
    c.s.rooms.insert(b.clone(), other);
    let mut child = Room::new("wcodex", &cwd, Settings::default());
    child.parent = a.clone();
    let sub = child.id.clone();
    c.s.rooms.insert(sub.clone(), child);
    let job = uid();
    c.s.jobs.insert(
        job.clone(),
        Task {
            id: job.clone(),
            room: sub.clone(),
            title: "build".into(),
            state: "running".into(),
            ..Default::default()
        },
    );
    let monitor = uid();
    c.s.monitors.insert(
        monitor.clone(),
        monitor::Monitor {
            id: monitor.clone(),
            room: sub.clone(),
            title: "watch".into(),
            state: "running".into(),
            ..Default::default()
        },
    );
    let t = Timer::build(
        &a,
        &sub,
        &json!({"title":"later","prompt":"hello","delay_seconds":30}),
        "r",
        now(),
    )
    .unwrap();
    let timer = t.id.clone();
    let fire = t.next;
    c.s.timers.insert(timer.clone(), t);
    c.ask(
        "wcodex",
        json!(5),
        &sub,
        "item/tool/requestUserInput",
        &json!({"questions":[{"id":"item"}]}),
    );
    let ask = c.waiting.keys().next().unwrap().clone();
    let entry = Message::event(&sub, "command", "cat local.txt");
    c.put(&entry);
    let staged = c
        .action(&json!({"type":"stage","room":a,"name":"info.html","data":"PGI+VGVycmE8L2I+"}))
        .unwrap();
    let mut shared = Message::new(&sub, "ai", "");
    shared.file = Some(
        c.store
            .add_b64("child.html", "PGI+VGVycmE8L2I+", true)
            .unwrap(),
    );
    let attachment = shared.file.as_ref().unwrap().id.clone();
    c.put(&shared);
    let pending = c.queue(&a, "hello", vec![], "chat", "").unwrap();
    c.s.outbox[0].stage = "failed".into();
    let snapshot = json!({"type":"snapshot","compact":true,"child":sub});
    let first = c.action(&snapshot).unwrap();
    for field in ["jobs", "monitors", "timers", "questions", "retry"] {
        assert_eq!(first[field].as_array().unwrap().len(), 1, "{field}");
    }
    assert_eq!(first["details"].as_array().unwrap().len(), 2);
    let reads = [
        json!({"type":"job","id":job}),
        json!({"type":"monitor","id":monitor}),
        json!({"type":"timerInfo","id":timer}),
        json!({"type":"page","monitor":monitor}),
        json!({"type":"page","room":sub}),
        json!({"type":"message","room":sub,"id":entry.id}),
        json!({"type":"history","room":a}),
        json!({"type":"media","id":staged["id"]}),
        json!({"type":"media","id":attachment}),
    ];
    for req in &reads {
        c.action(req).unwrap();
    }
    c.s.selected = b.clone();
    c.changed();
    let hidden = c.action(&snapshot).unwrap();
    for field in [
        "jobs",
        "monitors",
        "timers",
        "questions",
        "retry",
        "details",
    ] {
        assert_eq!(hidden[field], json!([]), "{field}");
    }
    assert_eq!(hidden["child"], "");
    assert!(!hidden.to_string().contains(&sub));
    let writes = [
        json!({"type":"stopJob","id":job}),
        json!({"type":"stopMonitor","id":monitor}),
        json!({"type":"stop","room":sub}),
        json!({"type":"resolve","id":ask,"allow":true}),
        json!({"type":"timer","id":timer,"room":a,"action":"cancel"}),
        json!({"type":"retry","id":pending}),
        json!({"type":"send","room":b,"text":"test","files":[attachment]}),
        json!({"type":"stage","room":a,"name":"old.html","data":"YQ=="}),
    ];
    for req in reads.iter().chain(writes.iter()) {
        assert!(c.action(req).unwrap_err().contains("当前会话"), "{req}");
    }
    assert!(c.waiting.contains_key(&ask));
    assert_eq!(c.s.outbox[0].stage, "failed");
    assert!(c.s.timers[&timer].enabled);
    // A hidden session's callback is still sent only to the target child.
    c.due(fire);
    assert_eq!(c.action(&snapshot).unwrap()["messages"], json!([]));
    assert_eq!(c.store.history(&a, 1).unwrap()[0].dispatch_id, timer);
    assert_eq!(c.store.history(&sub, 1).unwrap()[0].dispatch_id, timer);
    assert_eq!(c.s.outbox.last().unwrap().room, sub);
    c.s.selected = a;
    c.changed();
    for req in &reads {
        c.action(req).unwrap();
    }
}

#[test]
fn identical_cli_call_ids_in_separate_chats_have_distinct_receipts() {
    let (_tmp, mut c, first) = fixture();
    let other = Room::new("codex", &c.s.rooms[&first].cwd, Settings::default());
    let second = other.id.clone();
    c.s.rooms.insert(second.clone(), other);
    let call = uid();
    let args = json!({"callId":call,"tool":"terra_schedule","arguments":{"title":"same","prompt":"hello","delay_seconds":10}});
    let mut ids = HashSet::new();
    for room in [&first, &second] {
        c.tool_call("codex", room, json!(1), &args, true);
        c.tool_call("codex", room, json!(2), &args, true);
        let receipt = c.store.call("codex", room, &call).unwrap();
        let payload: V = serde_json::from_str(st(&receipt["contentItems"][0], "text")).unwrap();
        assert_eq!(payload["owner_terra_id"], *room);
        assert_eq!(c.task_page(room, &json!({}), false)["total"], 1);
        assert!(ids.insert(string(&payload, "task_id")));
    }
    assert_eq!(c.s.timers.len(), 2);
}

#[test]
fn registration_confirmation_and_external_turns_keep_the_receipt_key() {
    let (_tmp, mut c, parent) = fixture();
    let remote = uid();
    let request = json!({"session_id":remote,"title":"example","source":"wcodex"});
    let response = c
        .register(&c.s.rooms[&parent].clone(), &request, "register")
        .unwrap();
    let child = st(&response, "terra_id");
    let task = st(&response, "task_id");
    assert_ne!(child, task);
    c.found("wcodex", child, &json!({"thread":{"id":remote}}));
    let rows = c.store.history(&parent, 10).unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows
        .iter()
        .all(|m| m.dispatch_id == task && m.link == child));
    let mut legacy = rows[1].clone();
    legacy.dispatch_id = child.into();
    c.put(&legacy);
    let restored = c
        .store
        .display_page(&c.s.rooms[&parent], 0, 0, None, false)
        .unwrap();
    assert_eq!(restored["items"][1]["dispatchId"], task);
    assert_eq!(
        c.register(&c.s.rooms[&parent].clone(), &request, "again")
            .unwrap()["task_id"],
        task
    );
}

#[test]
fn internal_calls_never_create_a_chat_event_task_or_session() {
    let (_tmp, mut c, parent) = fixture();
    let thread = c.s.rooms[&parent].thread.clone();
    let payload = |x: V| json!({"threadId":thread,"turnId":"root","item":x});
    let command = json!({"type":"commandExecution","id":"internal","command":"wcodex exec --json 'ordinary shell'",
        "aggregatedOutput":json!({"type":"thread.started","thread_id":uid()}).to_string(),
        "status":"completed","exitCode":0});
    c.notification("codex", "item/started", &payload(command.clone()));
    c.notification(
        "codex",
        "item/commandExecution/outputDelta",
        &json!({"threadId":thread,"turnId":"root","itemId":"internal","delta":"foreground text"}),
    );
    assert!(c.fragments.is_empty());
    c.flush_streams();
    c.notification("codex", "item/completed", &payload(command));
    for item in [
        json!({"type":"commandExecution","id":"ps","command":"ps -p \"$PPID\"","status":"failed","exitCode":1}),
        json!({"type":"mcpToolCall","id":"mcp","tool":"internal"}),
        json!({"type":"webSearch","id":"lookup"}),
        json!({"type":"imageView","id":"view"}),
        json!({"type":"fileChange","id":"changes","changes":[{"path":"x"}]}),
        json!({"type":"collabAgentToolCall","id":"native","receiverThreadIds":[uid()],"prompt":"test"}),
        json!({"type":"dynamicToolCall","id":"other","tool":"other","success":false}),
    ] {
        c.notification("codex", "item/started", &payload(item.clone()));
        c.notification("codex", "item/completed", &payload(item));
    }
    c.notification(
        "codex",
        "turn/plan/updated",
        &json!({"threadId":thread,"turnId":"root","plan":[]}),
    );
    assert_eq!(c.s.rooms.len(), 1);
    assert!(c.s.jobs.is_empty() && c.s.monitors.is_empty() && c.s.timers.is_empty());
    assert!(c.pending.is_empty() && c.s.outbox.is_empty());
    assert!(c.store.history(&parent, 100).unwrap().is_empty());
    c.notification(
        "codex",
        "item/completed",
        &payload(json!({"type":"agentMessage","id":"answer","phase":"final_answer","text":"ok"})),
    );
    c.notification(
        "codex",
        "error",
        &json!({"threadId":thread,"turnId":"root","error":{"message":"usage limit"}}),
    );
    let rows = c.store.history(&parent, 100).unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].text, "ok");
    assert_eq!(rows[1].link, "quota");
    assert_eq!(rows[1].text, "Codex 系统消息");
}

#[test]
fn older_internal_traces_are_filtered_before_pagination_not_deleted() {
    let (_tmp, mut c, parent) = fixture();
    let mut child = Room::new("codex", "/", Settings::default());
    child.parent = parent.clone();
    let sub = child.id.clone();
    c.s.rooms.insert(sub.clone(), child);
    for i in 0..66 {
        c.put(&Message::new(&parent, "ai", i.to_string()));
        for kind in ["command", "tool", "plan", "files"] {
            let mut m = Message::event(&parent, kind, "legacy");
            m.id = format!("cli:{i}:{kind}");
            c.put(&m);
        }
    }
    let mut m = Message::event(&parent, "dispatch", "explicit");
    m.dispatch_id = uid();
    c.put(&m);
    for n in 0..80 {
        let mut m = Message::event(&parent, "command", "last run");
        m.id = format!("cli:last:{n}");
        c.put(&m);
    }
    let mut e = Message::event(&sub, "command", "child command");
    e.id = "cli:child:cmd".into();
    c.put(&e);
    let initial = c
        .action(&json!({"type":"snapshot","compact":true,"child":sub}))
        .unwrap();
    assert_eq!(initial["messages"].as_array().unwrap().len(), 64);
    assert_eq!(initial["messages"][0]["text"], "3");
    assert_eq!(initial["messages"][63]["text"], "explicit");
    assert_eq!(initial["details"][0]["text"], "child command");
    let old = c
        .action(&json!({"type":"page","room":parent,"before":initial["page"]["older"]}))
        .unwrap();
    assert_eq!(old["items"].as_array().unwrap().len(), 3);
    let next = c
        .action(&json!({"type":"page","room":parent,"after":old["newer"]}))
        .unwrap();
    assert_eq!(next["items"], initial["messages"]);
    let hist = c
        .action(&json!({"type":"history","room":parent,"limit":100}))
        .unwrap();
    assert_eq!(hist["messages"].as_array().unwrap().len(), 67);
    let flat = c.action(&json!({"type":"snapshot","limit":100})).unwrap();
    assert_eq!(flat["messages"], hist["messages"]);
    assert_eq!(c.store.history(&parent, 500).unwrap().len(), 411);
}

#[test]
fn dispatch_without_remote_id_then_background_resume_keeps_one_mapping() {
    let (_tmp, mut c, parent) = fixture();
    fn call(c: &mut Core, owner: &str, name: &str, args: V) -> V {
        let key = uid();
        c.tool_call(
            "codex",
            owner,
            json!(1),
            &json!({"tool":name,"arguments":args,"callId":key}),
            true,
        );
        let receipt = c.store.call("codex", owner, &key).unwrap();
        assert_eq!(receipt["success"], true, "{receipt}");
        serde_json::from_str(st(&receipt["contentItems"][0], "text")).unwrap()
    }
    let sent = call(
        &mut c,
        &parent,
        "terra_dispatch_ai",
        json!({
            "argv":["/usr/local/bin/wcodex","exec","--json","-m","example","-c","model_reasoning_effort=low","first request"]
        }),
    );
    let id = st(&sent, "terra_id");
    let task = st(&sent, "task_id");
    assert_eq!(sent["owner_terra_id"], parent);
    assert_ne!(task, id);
    assert!(uuid::Uuid::parse_str(id).is_ok());
    assert!(sent.get("session_id").unwrap().is_null());
    assert!(sent.get("thread_id").unwrap().is_null());
    assert_eq!(c.s.rooms[id].settings.model, "example");
    assert_eq!(c.s.rooms[id].settings.effort, "low");
    assert_eq!(c.s.rooms[id].source, "wcodex");
    assert_eq!(c.s.outbox[0].text, "first request");
    let thread = uid();
    let provider = uid();
    c.opened(
        id,
        false,
        &json!({"thread":{"id":thread,"sessionId":provider}}),
    );
    let early = c.task_page(&parent, &json!({}), false);
    assert_eq!(early["children"][0]["terra_id"], id);
    assert_eq!(early["children"][0]["task_id"], task);
    assert_eq!(early["children"][0]["session_id"], provider);
    assert_eq!(early["children"][0]["thread_id"], thread);
    let early_register = call(
        &mut c,
        &parent,
        "terra_register_session",
        json!({"session_id":provider}),
    );
    assert_eq!(early_register["task_id"], task);
    assert_eq!(early_register["terra_id"], id);
    let turn = uid();
    c.delivered(task, &turn);
    c.report_turn(id, &turn, "done", "first result");
    c.flush_reports();
    let page = c
        .store
        .notification_page(&parent, &json!({"task_id":task}))
        .unwrap();
    assert_eq!(page["owner_terra_id"], parent);
    assert_eq!(page["items"][0]["terra_id"], id);
    assert_eq!(page["items"][0]["session_id"], provider);
    assert_eq!(page["items"][0]["thread_id"], thread);
    assert_eq!(page["items"][0]["summary"], "first result");
    let next = call(
        &mut c,
        &parent,
        "terra_run_background",
        json!({
            "title":"AI via shell","argv":["/bin/zsh","-lc",format!("wcodex exec resume --json {thread} 'another request'")]
        }),
    );
    assert_eq!(next["type"], "ai");
    assert_eq!(next["terra_id"], id);
    assert_eq!(next["session_id"], provider);
    assert_ne!(next["task_id"], task);
    assert_eq!(c.s.rooms.len(), 2);
    assert!(c.s.jobs.is_empty());
    assert_eq!(c.s.outbox.last().unwrap().text, "another request");
    let register = call(
        &mut c,
        &parent,
        "terra_register_session",
        json!({"session_id":provider}),
    );
    assert_eq!(register["terra_id"], id);
    assert_eq!(register["task_id"], next["task_id"]);
    assert_eq!(register["session_id"], provider);
    assert_eq!(register["already_registered"], true);
    let by_terra = call(
        &mut c,
        &parent,
        "terra_read_session",
        json!({"terra_id":id}),
    );
    assert_eq!(by_terra["terra_id"], id);
    assert_eq!(by_terra["session_id"], provider);
    assert_eq!(by_terra["messages"].as_array().unwrap().len(), 2);
    let timer = call(
        &mut c,
        &parent,
        "terra_schedule",
        json!({
            "terra_id":id,"title":"for child","prompt":"later","delay_seconds":50
        }),
    );
    assert_eq!(timer["target_terra_id"], id);
    assert_eq!(timer["owner_terra_id"], parent);
    let continued = call(
        &mut c,
        &parent,
        "terra_dispatch_ai",
        json!({"terra_id":id,"prompt":"third request"}),
    );
    assert_eq!(continued["session_id"], provider);
    assert_eq!(continued["terra_id"], id);
    assert_ne!(continued["task_id"], next["task_id"]);
    assert!(c.s.jobs.is_empty());
}

#[test]
fn provider_id_does_not_redirect_a_terra_id_or_choose_an_ambiguous_sibling() {
    let (_tmp, mut c, parent) = fixture();
    let shared = uid();
    let mut children = Vec::new();
    for _ in 0..2 {
        let mut r = Room::new("codex", "/", Settings::default());
        r.thread = uid();
        r.session = shared.clone();
        r.parent = parent.clone();
        children.push(r.id.clone());
        c.s.rooms.insert(r.id.clone(), r);
    }
    let owner = c.s.rooms[&parent].clone();
    let args = json!({"session_id":shared,"prompt":"hello"});
    assert!(c.delegate(&owner, &args, "", "one").is_err());
    assert!(c.register(&owner, &args, "two").is_err());
    let mut args = json!({"terra_id":children[0],"session_id":c.s.rooms[&children[1]].thread,"prompt":"hello"});
    assert!(c.delegate(&owner, &args, "", "three").is_err());
    args["session_id"] = json!(shared);
    assert_eq!(
        c.delegate(&owner, &args, "", "four").unwrap()["terra_id"],
        children[0]
    );
    // Old sessions have a frozen schema with just a session_id input.
    let old = json!({"session_id":children[1],"prompt":"continue"});
    assert_eq!(
        c.delegate(&owner, &old, "", "five").unwrap()["terra_id"],
        children[1]
    );
    assert_eq!(c.s.rooms.len(), 3);
    let other = Room::new("wcodex", "/", Settings::default());
    assert!(c.delegate(&other, &old, "", "six").is_err());
    assert!(c.delegate(&other, &args, "", "seven").is_err());
    assert_eq!(c.s.outbox.len(), 2);
}

#[test]
fn only_ai_conversations_are_recognized_and_ambiguous_input_fails_closed() {
    for args in [
        vec!["codex", "--version"],
        vec!["wcodex", "exec", "--help"],
        vec!["echo", "codex"],
        vec!["ls"],
        vec!["codex", "login"],
    ] {
        let v = args.into_iter().map(str::to_owned).collect::<Vec<_>>();
        assert!(ai::cli_request("example", &v).unwrap().is_none());
    }
    let text = ai::normalize(&json!({"prompt":"codex exec is text here"})).unwrap();
    assert_eq!(text["prompt"], "codex exec is text here");
    assert!(text["source"].is_null());
    let cmd = ai::normalize(
        &json!({"command":"wcodex exec --json -c service_tier=priority 'hello there'"}),
    )
    .unwrap();
    assert_eq!(cmd["source"], "wcodex");
    assert_eq!(cmd["fast"], true);
    assert_eq!(cmd["prompt"], "hello there");
    for impossible in [
        json!({"argv":["echo","codex"]}),
        json!({"command":"codex exec resume --last hello"}),
        json!({"argv":["wcodex","exec","hello"],"source":"codex"}),
        json!({"argv":["codex","exec","hello"],"prompt":"world"}),
        json!({"prompt":"hello","terra_id":0}),
        json!({"command":"codex exec 'bad quote"}),
        json!({"command":"codex exec --json 'one' && echo 'other'"}),
        json!({}),
    ] {
        assert!(ai::normalize(&impossible).is_err(), "{impossible}");
    }
}

#[test]
fn old_receipts_are_relabelled_on_read_without_mutating_stored_history() {
    let (_tmp, mut c, owner) = fixture();
    let id = uid();
    let provider = uid();
    let task = uid();
    let mut m = Message::event(&owner, "done", "old");
    m.notification =
        Some(json!({"type":"ai","session_id":id,"codex_session_id":provider,"task_id":task}));
    m.dispatch_id = task.clone();
    c.put(&m);
    let data = c
        .store
        .display_page(&c.s.rooms[&owner], 0, 0, None, false)
        .unwrap();
    let visible = &data["items"][0]["notification"];
    assert_eq!(visible["session_id"], provider);
    assert_eq!(visible["terra_id"], id);
    let query = c
        .store
        .notification_page(&owner, &json!({"task_id":task}))
        .unwrap();
    assert_eq!(query["items"][0]["terra_id"], id);
    let detail = c
        .store
        .notification_page(&owner, &json!({"notification_id":m.id}))
        .unwrap();
    assert_eq!(detail["item"]["session_id"], provider);
    assert_eq!(
        c.store.get(&owner, &m.id).unwrap().notification,
        m.notification
    );
}

#[test]
fn child_details_keep_tool_output_without_classifying_shell_text() {
    let (_tmp, mut c, parent) = fixture();
    let mut r = Room::new("codex", "/", Settings::default());
    r.parent = parent;
    r.thread = uid();
    let child = r.id.clone();
    let thread = r.thread.clone();
    c.s.rooms.insert(child.clone(), r);
    let req = |item: V| json!({"threadId":thread,"turnId":"child","item":item});
    let command = json!({"type":"commandExecution","id":"cli-1","command":"wcodex exec 'sample'","status":"completed","exitCode":0,"aggregatedOutput":"subtask result"});
    c.notification("codex", "item/started", &req(command.clone()));
    c.notification(
        "codex",
        "item/commandExecution/outputDelta",
        &json!({"threadId":thread,"turnId":"child","itemId":"cli-1","delta":"subtask result"}),
    );
    c.flush_streams();
    c.notification("codex", "item/completed", &req(command));
    let snapshot = c
        .action(&json!({"type":"snapshot","compact":true,"child":child}))
        .unwrap();
    assert_eq!(c.s.rooms.len(), 2);
    assert!(c.s.jobs.is_empty() && c.s.outbox.is_empty());
    assert_eq!(snapshot["messages"], json!([]));
    assert_eq!(snapshot["details"][0]["kind"], "command");
    assert!(st(&snapshot["details"][0], "detail").contains("subtask result"));
}

#[test]
fn account_and_project_defaults_are_scoped_even_if_replies_arrive_out_of_order() {
    let (_tmp, mut c, id) = fixture();
    let here = c.s.rooms[&id].cwd.clone();
    let elsewhere = format!("{here}/other");
    let mut responses = Vec::new();
    for (src, cwd, model, effort, tier) in [
        ("codex", here.as_str(), "project-model", "high", "default"),
        (
            "codex",
            elsewhere.as_str(),
            "other-model",
            "medium",
            "priority",
        ),
        ("wcodex", here.as_str(), "second-account", "low", "default"),
        ("codex", "", "global", "persistent", "priority"),
    ] {
        c.rpc(
            src,
            Op::Config(cwd.into()),
            "config/read",
            json!({"cwd":cwd}),
        );
        responses.push((
            src,
            json!({"id":c.seq,"result":{"config":{
                "model":model,"model_reasoning_effort":effort,"service_tier":tier
            }}}),
        ));
    }
    for (src, result) in responses.into_iter().rev() {
        c.wire_message(src, result).unwrap()
    }
    let p = &c.profiles["codex"];
    assert_eq!(
        p.snapshot(&here)["defaults"],
        json!({"model":"project-model","effort":"high","fast":false})
    );
    assert_eq!(p.snapshot(&elsewhere)["defaults"]["model"], "other-model");
    assert_eq!(p.snapshot("/other")["defaults"]["model"], "global");
    assert_eq!(
        c.profiles["wcodex"].snapshot(&here)["defaults"]["model"],
        "second-account"
    );
    assert_eq!(c.s.rooms[&id].settings.model, "");
    assert_eq!(c.s.rooms[&id].settings.fast, None);
}

#[test]
fn bundled_skill_is_available_only_when_the_server_reports_the_enabled_bundle() {
    let root = crate::specs::skill_root().unwrap();
    let path = root.join("terra-subagent/SKILL.md");
    let listing = |enabled: bool, path: &std::path::Path| json!({"data":[{"skills":[{"name":"terra-subagent","path":path,"enabled":enabled}]}]});
    assert!(crate::specs::skill_enabled(&listing(true, &path)));
    assert!(!crate::specs::skill_enabled(&listing(false, &path)));
    assert!(!crate::specs::skill_enabled(&listing(
        true,
        &root.join("other/SKILL.md")
    )));
}

#[test]
fn native_activity_is_scoped_idempotent_and_does_not_wake_the_parent_twice() {
    let (_tmp, mut c, owner) = fixture();
    let thread = uid();
    let start = json!({"id":"native-one","type":"subAgentActivity","agentThreadId":thread,"agentPath":"/root/check","kind":"started","model":"test-model","reasoningEffort":"high"});
    let payload = json!({"threadId":c.s.rooms[&owner].thread,"item":start,"turnId":"parent-1"});
    c.notification("codex", "item/started", &payload);
    assert_eq!(c.s.rooms.len(), 1);
    for _ in 0..2 {
        c.notification("codex", "item/completed", &payload)
    }
    let id = c.s.locate("codex", &thread).unwrap();
    let task = c.s.rooms[&id].last_dispatch.clone();
    assert_ne!(task, id);
    assert_eq!(c.s.rooms[&id].origin(), "native");
    assert_eq!(c.s.rooms[&id].parent, owner);
    assert!(c.store.history(&owner, 20).unwrap().is_empty());
    let other = Room::new("codex", "/", Settings::default());
    let other_id = other.id.clone();
    c.s.rooms.insert(other_id.clone(), other);
    let mut interact = start.clone();
    interact["kind"] = json!("interacted");
    interact["id"] = json!("follow-1");
    c.native_activity(&other_id, "foreign", &interact);
    assert_eq!(c.store.history(&id, 10).unwrap().len(), 1);
    let shared = c.s.rooms[&owner].session.clone();
    c.native_info(
        &id,
        &json!({"id":thread,"parentThreadId":uid(),"sessionId":uid()}),
    );
    assert!(c.s.rooms[&id].session.is_empty());
    c.native_info(
        &id,
        &json!({"id":thread,"parentThreadId":c.s.rooms[&owner].thread,"sessionId":shared}),
    );
    assert_eq!(c.s.rooms[&id].session, shared);
    assert_eq!(
        c.s.resolve_child(&owner, &json!({"session_id":shared})),
        None
    );
    c.notification(
        "codex",
        "turn/started",
        &json!({"threadId":thread,"turn":{"id":"native-turn"}}),
    );
    c.notification("codex","turn/completed",&json!({"threadId":thread,"turn":{"id":"native-turn","status":"completed","items":[{"id":"a","type":"agentMessage","phase":"final_answer","text":"result"}]}}));
    let done =
        json!({"type":"subAgentActivity","id":"done","kind":"completed","agentThreadId":thread});
    c.native_activity(&owner, "parent-1", &done);
    c.flush_reports();
    let rows = c.store.history(&id, 10).unwrap();
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0].dispatch_id, task);
    assert_eq!(rows[0].turn, "native-turn");
    assert_eq!(rows[0].parameters.as_ref().unwrap().effort, "high");
    assert_eq!(rows[1].text, "result");
    assert_eq!(rows[2].dispatch_id, task);
    assert!(c.s.outbox.is_empty() && c.s.reports.is_empty());
    assert_eq!(c.task_page(&owner, &json!({}), false)["total"], 1);
    assert_eq!(c.task_page(&other_id, &json!({}), false)["total"], 0);
    c.s.rooms.get_mut(&owner).unwrap().draft = "unsent".into();
    let receipt = c
        .action(&json!({"type":"continueChild","room":id,"text":"verify again"}))
        .unwrap();
    assert!(c.forward_native(&id, "duplicate").is_err());
    let task2 = st(&receipt, "task_id");
    assert_ne!(task2, task);
    assert_eq!(c.s.outbox.len(), 1);
    assert_eq!(c.s.outbox[0].room, owner);
    assert_eq!(c.s.rooms[&owner].draft, "unsent");
    assert_eq!(c.s.rooms[&id].origin(), "native");
    c.delivered(task2, "parent-2");
    c.native_activity(&owner, "parent-2", &interact);
    c.native_activity(&owner, "parent-2", &interact);
    c.turn_started(&id, "second");
    c.native_finished(&id, "done", "follow-up result");
    let rows = c.store.history(&id, 10).unwrap();
    assert_eq!(rows.len(), 5);
    assert_eq!(rows[3].text, "verify again");
    assert_eq!(rows[3].dispatch_id, task2);
    assert_eq!(rows[4].dispatch_id, task2);
    assert!(c.s.rooms[&id].forward.is_none());
    assert!(c.s.outbox.is_empty());
    let pending = c.forward_native(&id, "unconfirmed").unwrap();
    c.delivered(st(&pending, "task_id"), "parent-3");
    c.clear_unconfirmed_forwards(&owner, "other");
    assert!(c.s.rooms[&id].forward.is_some());
    c.clear_unconfirmed_forwards(&owner, "parent-3");
    assert!(c.s.rooms[&id].forward.is_none());
    assert_eq!(c.store.history(&id, 1).unwrap()[0].kind, "error");
}

#[test]
fn legacy_native_tool_only_enrolls_a_matching_spawn() {
    let (_tmp, mut c, owner) = fixture();
    let tid = uid();
    let sender = c.s.rooms[&owner].thread.clone();
    let mut x = json!({"type":"collabAgentToolCall","id":"op","tool":"spawnAgent","senderThreadId":uid(),"receiverThreadIds":[tid],"prompt":"inspect","model":"small","status":"completed"});
    c.native_activity(&owner, "t", &x);
    assert_eq!(c.s.rooms.len(), 1);
    x["senderThreadId"] = json!(sender);
    x["tool"] = json!("wait");
    c.native_activity(&owner, "t", &x);
    assert_eq!(c.s.rooms.len(), 1);
    x["tool"] = json!("spawnAgent");
    c.native_activity(&owner, "t", &x);
    let id = c.s.locate("codex", &tid).unwrap();
    assert_eq!(c.store.history(&id, 1).unwrap()[0].text, "inspect");
    x["id"] = json!("close");
    x["tool"] = json!("wait");
    x["agentsStates"] = json!({tid:{"status":"completed","message":"result"}});
    c.native_activity(&owner, "t", &x);
    assert_eq!(c.s.rooms[&id].last_answer, "result");
    assert_eq!(c.s.rooms[&id].state, "done");
    assert!(c.s.outbox.is_empty());
}
#[test]
fn key_events_page_skips_tool_bursts_but_preserves_errors_and_explicit_receipts() {
    let (_tmp, mut c, owner) = fixture();
    let mut r = Room::new("codex", "/", Settings::default());
    r.parent = owner;
    let id = r.id.clone();
    c.s.rooms.insert(id.clone(), r);
    let mut expected = Vec::new();
    for i in 0..270 {
        let mut m = Message::event(&id, "command", i.to_string());
        m.status = "done".into();
        if i % 4 == 0 {
            m.status = "failed".into()
        }
        if i == 3 {
            m.dispatch_id = uid()
        }
        if i % 4 == 0 || i == 3 {
            expected.push(m.id.clone())
        }
        c.put(&m)
    }
    let page = |before: i64, after: i64| {
        c.store
            .display_page(&c.s.rooms[&id], before, after, None, true)
            .unwrap()
    };
    let ids = |v: &V| {
        v["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| string(m, "id"))
            .collect::<Vec<_>>()
    };
    let newest = page(0, 0);
    let older = page(newest["older"].as_i64().unwrap(), 0);
    assert_eq!(
        ids(&page(0, older["newer"].as_i64().unwrap())),
        ids(&newest)
    );
    assert_eq!([ids(&older), ids(&newest)].concat(), expected);
    let all = c
        .store
        .display_page(&c.s.rooms[&id], 0, 0, None, false)
        .unwrap();
    assert_eq!(all["items"][63]["text"], "269");
}

#[test]
fn phone_history_is_scoped_and_remote_text_is_idempotent() {
    let (_tmp, mut core, desktop) = fixture();
    core.s.rooms.get_mut(&desktop).unwrap().draft = "local only".into();
    let intro = json!({"type":"phone","op":"send","request":uid(),"room":"","new":true,"text":"真实手机发起的会话","cwd":"/","source":"override","files":["bogus"]});
    let ack = core.action(&intro).unwrap();
    assert_eq!(ack, core.action(&intro).unwrap());
    let mobile = st(&ack, "room");
    assert_ne!(mobile, desktop);
    assert_eq!(core.s.selected, desktop);
    assert_eq!(core.s.rooms[mobile].cwd, core.s.rooms[&desktop].cwd);
    assert_eq!(core.s.rooms[mobile].source, "codex");
    assert_eq!(core.store.history(mobile, 10).unwrap().len(), 1);
    assert_eq!(core.s.outbox.len(), 1);
    assert!(core.s.outbox[0].files.is_empty());
    let mut changed = intro.clone();
    changed["text"] = json!("different");
    assert!(core.action(&changed).is_err());
    let send =
        json!({"type":"phone","op":"send","request":uid(),"room":desktop,"text":"mobile text"});
    core.action(&send).unwrap();
    assert_eq!(core.s.rooms[&desktop].draft, "local only");
    let mut child = Room::new("codex", "/", Settings::default());
    child.parent = desktop.clone();
    child.title = "child".into();
    let cid = child.id.clone();
    core.s.rooms.insert(cid.clone(), child);
    let listing = core.action(&json!({"type":"phone","op":"list"})).unwrap();
    assert_eq!(listing["total"], 2);
    for restricted in [
        "draft",
        "cwd",
        "thread",
        "session",
        "approvalPolicy",
        "sandbox",
        "command",
        "local only",
    ] {
        assert!(!listing.to_string().contains(restricted));
    }
    let mut m = Message::new(mobile, "ai", "来自真实记录");
    m.detail = "not exposed".into();
    core.put(&m);
    let response = core
        .action(&json!({"type":"phone","op":"read","room":mobile}))
        .unwrap();
    assert_eq!(response["messages"][1]["text"], "来自真实记录");
    assert_eq!(response["taskCount"], 0);
    assert!(!response.to_string().contains("not exposed"));
    assert!(!response.to_string().contains("mobile text"));
    assert_eq!(
        core.action(&json!({"type":"phone","op":"read","room":desktop}))
            .unwrap()["taskCount"],
        1
    );
    assert!(core
        .action(&json!({"type":"phone","op":"read","room":cid}))
        .is_err());
    assert!(core
        .action(&json!({"type":"phone","op":"send","request":uid(),"room":cid,"text":"no"}))
        .is_err());
    assert!(core
        .action(&json!({"type":"phone","op":"stop","room":desktop}))
        .is_err());
    assert!(core
        .action(&json!({"type":"send","room":mobile,"text":"out of scope"}))
        .is_err());
}

#[test]
fn terra_tools_have_one_public_spelling_and_keep_legacy_threads_usable() {
    use crate::specs::{is_terra_tool, runtime, specifications, tool_name, TOOLS_VERSION};
    let defs = specifications(false);
    let names: HashSet<_> = defs
        .as_array()
        .unwrap()
        .iter()
        .map(|def| st(def, "name"))
        .collect();
    assert_eq!(names.len(), 9);
    assert!(names
        .iter()
        .all(|name| name.starts_with("terra-") && !name.contains('_') && is_terra_tool(name)));
    assert!(!is_terra_tool("terra-lookalike"));
    assert!(!is_terra_tool("spawn_agent"));
    let guidance = runtime(true, TOOLS_VERSION);
    let fallback = runtime(false, TOOLS_VERSION);
    let older = runtime(true, 3);
    let skill = include_str!("../skills/terra-subagent/SKILL.md");
    assert!(guidance.contains("$terra-subagent"));
    assert!(!fallback.contains("$terra-subagent"));
    for (legacy, expected) in [
        ("terra_dispatch_ai", "terra-subagent"),
        ("terra_run_background", "terra-background"),
        ("terra_schedule", "terra-loop"),
        ("terra_monitor", "terra-monitor"),
        ("terra_register_session", "terra-register-session"),
        ("terra_read_session", "terra-read-session"),
        ("terra_attach", "terra-attach"),
        ("terra_notifications", "terra-notifications"),
        ("terra_tasks", "terra-tasks"),
    ] {
        assert!(names.contains(expected) && !names.contains(legacy));
        assert!(guidance.contains(expected) && fallback.contains(expected));
        assert!(skill.contains(expected) && !skill.contains(legacy));
        assert!(older.contains(legacy) && is_terra_tool(legacy));
        assert_eq!(tool_name(legacy), expected);
        assert_eq!(tool_name(expected), expected);
    }
    assert_eq!(specifications(true)[0]["name"], "terra-attach");
    assert_eq!(specifications(true).as_array().unwrap().len(), 1);
}

#[test]
fn native_receipt_stays_in_parent_timeline_and_failed_forward_is_retriable() {
    let (_tmp, mut c, owner) = fixture();
    let tid = uid();
    let activity = json!({"id":"start","type":"subAgentActivity","agentThreadId":tid,"agentPath":"/root/lookup","kind":"started"});
    c.native_activity(&owner, "initial", &activity);
    let id = c.s.locate("codex", &tid).unwrap();
    let key = c.s.rooms[&id].last_dispatch.clone();
    c.native_finished(&id, "done", "result");
    c.native_finished(&id, "done", "same result");
    let receipts = c.store.history(&owner, 10).unwrap();
    assert_eq!(receipts.len(), 1);
    assert_eq!(receipts[0].dispatch_id, key);
    assert_eq!(receipts[0].link, id);
    assert_eq!(receipts[0].kind, "done");
    assert!(receipts[0].notification.is_none() && c.s.outbox.is_empty());
    let follow = c.forward_native(&id, "continue").unwrap();
    let task = st(&follow, "task_id");
    let snapshot = c.action(&json!({"type":"snapshot"})).unwrap();
    let child = snapshot["rooms"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == id)
        .unwrap();
    assert_eq!(child["state"], "waiting");
    assert_eq!(child["forwarding"], true);
    c.fail_send(task, "failed connection", false);
    assert!(c.s.rooms[&id].forward.is_none());
    assert_eq!(c.store.history(&id, 1).unwrap()[0].group, task);
    c.retry(task).unwrap();
    assert_eq!(c.s.rooms[&id].forward.as_ref().unwrap().task, task);
    c.delivered(task, "supervisor");
    let follow =
        json!({"id":"forward","type":"subAgentActivity","agentThreadId":tid,"kind":"interacted"});
    c.native_activity(&owner, "supervisor", &follow);
    assert!(c.s.rooms[&id].forward.is_none());
    assert_eq!(c.s.rooms[&id].last_dispatch, task);
    c.native_finished(&id, "done", "confirmed");
    assert_eq!(c.store.history(&owner, 1).unwrap()[0].dispatch_id, task);
    assert!(c.s.outbox.is_empty());
}

fn read_test_journal(c: &mut Core, id: &str, path: &std::path::Path) -> Res<bool> {
    let f = fs::File::open(path).unwrap();
    let meta = f.metadata().unwrap();
    c.consume_journal(id, f, &meta, path)
        .map(|s| s == journal::Scan::More)
}

fn transcript(rows: &[V]) -> String {
    rows.iter().map(|row| format!("{row}\n")).collect()
}

fn journal_header(thread: &str) -> V {
    json!({"type":"session_meta","payload":{"id":thread,"session_id":thread}})
}

fn disk_turn(id: &str, text: &str) -> [V; 2] {
    [
        json!({"type":"event_msg","payload":{"type":"task_started","turn_id":id}}),
        json!({"type":"event_msg","payload":{"type":"task_complete","turn_id":id,"last_agent_message":text}}),
    ]
}

#[test]
fn only_the_verified_file_can_commit_a_reply_and_finish_the_turn() {
    let (tmp, mut c, id) = fixture();
    let thread = c.s.rooms[&id].thread.clone();
    let file = tmp.0.join("record.jsonl");
    c.s.rooms.get_mut(&id).unwrap().enable_journal(false);
    c.turn_started(&id, "one");
    c.notification("codex","item/completed",&json!({"threadId":thread,"turnId":"one","item":{"type":"agentMessage","id":"rpc","text":"wrong reply"}}));
    c.notification(
        "codex",
        "item/agentMessage/delta",
        &json!({"threadId":thread,"turnId":"one","itemId":"rpc","delta":"wrong reply"}),
    );
    c.notification(
        "codex",
        "turn/completed",
        &json!({"threadId":thread,"turn":{"id":"one","status":"completed"}}),
    );
    assert!(c.fragments.is_empty());
    assert!(c.store.history(&id, 10).unwrap().is_empty());
    assert_eq!(c.s.rooms[&id].active, "one");
    let [start, end] = disk_turn("one", "disk");
    let first = transcript(&[
        journal_header(&thread),
        start,
        json!({"type":"response_item","payload":{"type":"message","text":"hidden"}}),
        json!({"type":"turn_context","payload":{"turn_id":"one","model":"test","effort":"high","approval_policy":"never","sandbox_policy":{"type":"danger-full-access"}}}),
        json!({"type":"event_msg","payload":{"type":"item_completed","thread_id":uid(),"turn_id":"one","item":{"id":"other","type":"AgentMessage","content":[{"text":"foreign"}]}}}),
        json!({"type":"event_msg","payload":{"type":"item_completed","turn_id":"one","item":{"id":"reply","type":"AgentMessage","phase":"final_answer","content":[{"type":"Text","text":"disk"}]}}}),
    ]);
    fs::write(&file, format!("{first}{end}")).unwrap();
    assert!(!read_test_journal(&mut c, &id, &file).unwrap());
    let r = &c.s.rooms[&id];
    assert_eq!(r.active, "one");
    assert_eq!(r.effective.model, "test");
    assert_eq!(r.effective.effort, "high");
    assert_eq!(r.approval_policy, "never");
    assert_eq!(r.sandbox, "dangerFullAccess");
    assert_eq!(r.journal.as_ref().unwrap().offset, first.len() as u64);
    fs::write(&file, format!("{first}{end}\n")).unwrap();
    for _ in 0..2 {
        read_test_journal(&mut c, &id, &file).unwrap();
    }
    assert_eq!(c.s.rooms[&id].state, "done");
    c.store.begin().unwrap();
    c.store.finish(&c.s, true).unwrap();
    drop(c);
    let (db, s) = Store::open(&tmp.0).unwrap();
    assert_eq!(
        s.rooms[&id].journal.as_ref().unwrap().offset,
        fs::metadata(&file).unwrap().len()
    );
    let messages = db.history(&id, 10).unwrap();
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].text, "disk");
}

#[test]
fn bad_header_file_replacement_and_truncation_cannot_reassign_a_session() {
    let (tmp, mut c, id) = fixture();
    let thread = c.s.rooms[&id].thread.clone();
    let file = tmp.0.join("journal");
    c.s.rooms.get_mut(&id).unwrap().enable_journal(false);
    c.turn_started(&id, "one");
    fs::write(
        &file,
        transcript(&[journal_header(&uid())]) + &transcript(&disk_turn("one", "unrelated")),
    )
    .unwrap();
    assert!(read_test_journal(&mut c, &id, &file).is_err());
    assert_eq!(c.s.rooms[&id].journal.as_ref().unwrap().offset, 0);
    let valid = transcript(&[journal_header(&thread)]);
    fs::write(&file, &valid).unwrap();
    read_test_journal(&mut c, &id, &file).unwrap();
    fs::write(&file, "").unwrap();
    assert!(read_test_journal(&mut c, &id, &file).is_err());
    let other = tmp.0.join("replacement");
    fs::write(&other, valid + &transcript(&disk_turn("one", "wrong file"))).unwrap();
    fs::rename(&other, &file).unwrap();
    assert!(read_test_journal(&mut c, &id, &file).is_err());
    assert_eq!(c.s.rooms[&id].id, id);
    assert_eq!(c.s.rooms[&id].active, "one");
    assert!(c.store.history(&id, 10).unwrap().is_empty());
}

#[test]
fn native_journal_requires_owner_and_skips_the_inherited_parent_turn() {
    let (tmp, mut c, parent) = fixture();
    let child = uid();
    c.s.rooms.get_mut(&parent).unwrap().enable_journal(false);
    c.native_activity(&parent,"main",&json!({"type":"subAgentActivity","id":"start","kind":"started","agentThreadId":child,"agentPath":"/root/one"}));
    let id = c.s.locate("codex", &child).unwrap();
    let file = tmp.0.join("child");
    let main = &c.s.rooms[&parent].thread.clone();
    let mut header = json!({"type":"session_meta","payload":{"id":child,"session_id":main,"parent_thread_id":uid(),"subagent_history_start_ordinal":3}});
    fs::write(&file, transcript(&[header.clone()])).unwrap();
    assert!(read_test_journal(&mut c, &id, &file).is_err());
    header["payload"]["parent_thread_id"] = json!(main);
    let inherited = transcript(&[header]) + &transcript(&disk_turn("main", "parent-only"));
    fs::write(
        &file,
        inherited + &transcript(&disk_turn("sub", "child result")),
    )
    .unwrap();
    read_test_journal(&mut c, &id, &file).unwrap();
    let r = &c.s.rooms[&id];
    assert_eq!(&r.session, main);
    assert_ne!(r.id, parent);
    assert_eq!(r.turn_count, 1);
    let messages = c.store.history(&id, 20).unwrap();
    assert!(messages.iter().all(|m| m.turn == "sub"));
    assert_eq!(messages[1].text, "child result");
    assert_eq!(c.store.history(&parent, 10).unwrap().len(), 1);
    assert!(c.s.reports.is_empty() && c.s.outbox.is_empty());
}

#[test]
fn registration_sends_latest_once_and_replays_every_new_turn_from_the_saved_offset() {
    let (tmp, mut c, parent) = fixture();
    let file = tmp.0.join("external");
    let thread = uid();
    let req = json!({"session_id":thread,"source":"wcodex"});
    let response = c
        .register(&c.s.rooms[&parent].clone(), &req, "register")
        .unwrap();
    let child = st(&response, "terra_id");
    let r = c.s.rooms.get_mut(child).unwrap();
    r.thread = thread.clone();
    r.enable_journal(false);
    let mut text = transcript(&[journal_header(&thread)]);
    for n in 0..100 {
        text.push_str(&transcript(&disk_turn(&n.to_string(), "archive")));
    }
    fs::write(&file, &text).unwrap();
    assert!(read_test_journal(&mut c, child, &file).unwrap());
    assert!(c.s.reports.is_empty());
    assert!(!read_test_journal(&mut c, child, &file).unwrap());
    assert_eq!(c.s.reports.len(), 1);
    assert_eq!(c.s.reports[0].turn, "99");
    let r = c.s.rooms.get_mut(child).unwrap();
    r.watch = false;
    let registered = c
        .register(&c.s.rooms[&parent].clone(), &req, "again")
        .unwrap();
    assert_eq!(registered["terra_id"], child);
    assert!(c.s.rooms[child].watch);
    text.push_str(&transcript(&disk_turn("next", "second")));
    text.push_str(&transcript(&disk_turn("last", "third")));
    fs::write(&file, &text).unwrap();
    for _ in 0..2 {
        read_test_journal(&mut c, child, &file).unwrap();
    }
    assert_eq!(
        c.s.reports
            .iter()
            .map(|p| p.turn.as_str())
            .collect::<Vec<_>>(),
        ["99", "next", "last"]
    );
    c.flush_reports();
    assert_eq!(c.s.outbox.len(), 1);
    let items = c
        .store
        .notification_page(&parent, &json!({"batch_id":c.s.outbox[0].id}))
        .unwrap();
    assert_eq!(items["total"], 3);
}

#[test]
fn a_very_large_attachment_has_bounded_steps_and_resumes_after_a_partial_line() {
    use std::io::Write;
    let (tmp, mut c, id) = fixture();
    let file = tmp.0.join("large");
    let thread = c.s.rooms[&id].thread.clone();
    c.s.rooms.get_mut(&id).unwrap().enable_journal(false);
    c.turn_started(&id, "one");
    let mut f = fs::File::create(&file).unwrap();
    write!(f, "{}", transcript(&[journal_header(&thread)])).unwrap();
    let chunk = [b'x'; 32768];
    for _ in 0..608 {
        f.write_all(&chunk).unwrap();
    }
    assert!(read_test_journal(&mut c, &id, &file).unwrap());
    assert!(read_test_journal(&mut c, &id, &file).unwrap());
    assert!(!read_test_journal(&mut c, &id, &file).unwrap());
    writeln!(f, "tail").unwrap();
    assert!(!read_test_journal(&mut c, &id, &file).unwrap());
    assert_eq!(
        c.s.rooms[&id].journal.as_ref().unwrap().offset,
        f.metadata().unwrap().len()
    );
    write!(f, "{}", transcript(&disk_turn("one", "kept"))).unwrap();
    read_test_journal(&mut c, &id, &file).unwrap();
    assert_eq!(c.s.rooms[&id].last_answer, "kept");
}

#[test]
fn a_disconnected_cli_drains_more_than_one_page_before_deciding_interruption() {
    let (tmp, mut c, id) = fixture();
    let file = tmp.0.join("late");
    let thread = c.s.rooms[&id].thread.clone();
    c.s.rooms.get_mut(&id).unwrap().enable_journal(false);
    c.turn_started(&id, "long");
    let [start, end] = disk_turn("long", "finished before disconnect");
    let text = transcript(&[journal_header(&thread), start])
        + &transcript(&[
            json!({"type":"response_item","payload":{"type":"message","text":"skip"}}),
        ])
        .repeat(400)
        + &transcript(&[end]);
    fs::write(&file, text).unwrap();
    c.disconnected("codex", "transport ended");
    assert!(c.journals.draining(&id));
    let scan = |this: &mut Core, room: &str| {
        let f = fs::File::open(&file).unwrap();
        let meta = f.metadata().unwrap();
        this.consume_journal(room, f, &meta, &file)
    };
    let t = now() + 2000;
    for i in 0..2 {
        c.read_due_journals(t + i * 1000, scan);
        assert!(c.journals.draining(&id));
        assert_eq!(c.s.rooms[&id].active, "long");
    }
    c.read_due_journals(t + 2000, scan);
    assert!(!c.journals.draining(&id));
    assert_eq!(c.s.rooms[&id].state, "done");
    assert_eq!(
        c.store.history(&id, 10).unwrap()[0].text,
        "finished before disconnect"
    );
    c.turn_started(&id, "not-finished");
    c.disconnected("codex", "transport ended");
    c.read_due_journals(t + 4000, scan);
    assert_eq!(c.s.rooms[&id].state, "interrupted");
    assert!(!c.journals.draining(&id));
}

#[test]
fn parent_cursor_waits_for_child_disk_completion_then_advances_only_once() {
    let (tmp, mut c, id) = fixture();
    let child = uid();
    let parent_file = tmp.0.join("parent");
    let child_file = tmp.0.join("child");
    let thread = c.s.rooms[&id].thread.clone();
    c.s.rooms.get_mut(&id).unwrap().enable_journal(false);
    c.turn_started(&id, "supervisor");
    let [start, end] = disk_turn("supervisor", "parent answer");
    let activity = |kind: &str| json!({"type":"event_msg","payload":{"type":"item_completed","turn_id":"supervisor","item":{"type":"SubAgentActivity","id":kind,"agent_thread_id":child,"agent_path":"/root/task","kind":kind}}});
    fs::write(
        &parent_file,
        transcript(&[
            journal_header(&thread),
            start,
            activity("started"),
            activity("completed"),
            end,
        ]),
    )
    .unwrap();
    let check = |c: &mut Core| {
        let f = fs::File::open(&parent_file).unwrap();
        let meta = f.metadata().unwrap();
        c.consume_journal(&id, f, &meta, &parent_file).unwrap()
    };
    for _ in 0..2 {
        assert_eq!(check(&mut c), journal::Scan::WaitingForChild);
        assert_eq!(c.s.rooms[&id].active, "supervisor");
        assert!(c.store.history(&id, 10).unwrap().is_empty());
    }
    let sub = c.s.locate("codex", &child).unwrap();
    let header = json!({"type":"session_meta","payload":{"id":child,"parent_thread_id":thread}});
    fs::write(
        &child_file,
        transcript(&[header]) + &transcript(&disk_turn("child", "sub answer")),
    )
    .unwrap();
    read_test_journal(&mut c, &sub, &child_file).unwrap();
    for _ in 0..2 {
        assert_eq!(check(&mut c), journal::Scan::CaughtUp);
    }
    assert_eq!(c.s.rooms[&id].state, "done");
    let parent = c.store.history(&id, 10).unwrap();
    assert_eq!(parent.len(), 2);
    assert_eq!(parent[0].link, sub);
    assert_eq!(parent[1].text, "parent answer");
    assert!(c.s.outbox.is_empty() && c.s.reports.is_empty());
}

#[test]
fn a_persisted_failure_without_rpc_traffic_results_in_one_quota_notice() {
    let (tmp, mut c, id) = fixture();
    let file = tmp.0.join("quota");
    let thread = c.s.rooms[&id].thread.clone();
    c.s.rooms.get_mut(&id).unwrap().enable_journal(false);
    c.turn_started(&id, "blocked");
    let [start, end] = disk_turn("blocked", "");
    let error = json!({"type":"event_msg","payload":{"type":"error","turn_id":"blocked","message":"Usage limit reached"}});
    fs::write(
        &file,
        transcript(&[journal_header(&thread), start, error, end]),
    )
    .unwrap();
    read_test_journal(&mut c, &id, &file).unwrap();
    assert_eq!(c.s.rooms[&id].state, "failed");
    let messages = c.store.history(&id, 10).unwrap();
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].link, "quota");
    assert_eq!(messages[0].detail, "Usage limit reached");
}

/// Opt-in, read-only audit of a real installation. No App Server or CLI is
/// launched. Treat the on-disk header as authoritative for native siblings.
#[test]
#[ignore = "requires TERRA_AUDIT_DB and the matching local Codex profiles"]
fn local_binding_audit() {
    use rusqlite::{Connection, OpenFlags};
    let path = std::env::var_os("TERRA_AUDIT_DB").expect("set TERRA_AUDIT_DB to terra.sqlite3");
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let data: String = db
        .query_row("SELECT data FROM app WHERE id=1", [], |r| r.get(0))
        .unwrap();
    let s: State = serde_json::from_str(&data).unwrap();
    let mut seen = HashSet::new();
    let mut counts = std::collections::BTreeMap::new();
    let mut cursors = 0;
    let mut native = 0;
    let mut remote = 0;
    for (local, r) in &s.rooms {
        assert!(local == &r.id && uuid::Uuid::parse_str(local).is_ok());
        if r.thread.is_empty() {
            continue;
        }
        assert!(
            seen.insert((&r.source, &r.thread)),
            "duplicate binding for an account and thread"
        );
        if windows::route(&r.source).is_some() {
            assert!(!r.parent.is_empty());
            assert_eq!(s.rooms[&r.parent].session_kind, r.session_kind);
            assert!(windows::cwd(&r.cwd, None).is_ok());
            assert!(uuid::Uuid::parse_str(&r.thread).is_ok());
            if let Some(pos) = &r.journal {
                let path = windows::drive_path(&r.watch_path);
                let (home, _) = path.split_once(r"\sessions\").expect("remote account root");
                assert!(windows::safe_record(home, path, &r.thread));
                assert!(pos.offset > 0);
                cursors += 1;
            } else {
                assert!(r.cli_observed);
            }
            remote += 1;
            *counts.entry(&r.source).or_insert(0) += 1;
            continue;
        }
        let record = r
            .recorded_identity()
            .expect("missing or invalid local thread record");
        assert!(st(&record, "id") == r.thread);
        if !r.session.is_empty() {
            assert!(
                st(&record, "sessionId") == r.session,
                "provider session mismatch in local record"
            );
        }
        if r.provider_managed() {
            assert!(st(&record, "parentThreadId") == s.rooms[&r.parent].thread);
            assert_ne!(r.id, r.parent);
            native += 1;
        }
        if let Some(cursor) = &r.journal {
            let meta = fs::metadata(st(&record, "path")).unwrap();
            assert!(
                cursor.offset <= meta.len(),
                "cursor points beyond persisted data"
            );
            cursors += 1;
        }
        *counts.entry(&r.source).or_insert(0) += 1;
    }
    assert!(!seen.is_empty());
    println!("Verified {} unique bindings {counts:?}, {remote} Windows metadata checks, {native} native children, {cursors} file cursors",seen.len());
}

#[test]
fn debug_rooms_have_no_normal_or_phone_route_and_never_steal_the_daily_selection() {
    let (tmp, mut c, id) = fixture();
    let mut root = Room::new("wcodex", "/dev-sample", Settings::default());
    root.record = "a historic example".into();
    root.title = "Debug title".into();
    root.pinned = true;
    root.continued = true;
    root.draft = "Debug draft".into();
    let other = root.id.clone();
    let mut child = Room::new("wcodex", "/dev-sample", Settings::default());
    let sub = child.id.clone();
    child.parent = other.clone();
    c.s.rooms.insert(other.clone(), root);
    c.s.rooms.insert(sub.clone(), child);
    c.s.selected = other.clone();
    c.s.restore_libraries();
    assert_eq!(c.s.selected, id);
    assert_eq!(c.s.rooms[&sub].session_kind, SessionKind::Debug);
    let first = c.action(&json!({"type":"snapshot"})).unwrap();
    assert_eq!(first["rooms"].as_array().unwrap().len(), 1);
    assert!(!first.to_string().contains("Debug"));
    for action in [
        "select", "pin", "rename", "draft", "send", "page", "history",
    ] {
        assert!(c
            .action(&json!({"type":action,"room":other,"title":"test","text":"nope"}))
            .is_err());
    }
    c.action(&json!({"type":"debugSessions","enabled":true}))
        .unwrap();
    assert_eq!(c.desktop_selected(), other);
    assert_eq!(c.s.selected, id);
    assert_eq!(c.phone(&json!({"op":"list"})).unwrap()["total"], 1);
    for op in ["read", "send"] {
        assert!(c
            .phone(&json!({"op":op,"room":other,"request":uid(),"text":"ignored"}))
            .is_err());
    }
    let new = c
        .phone(&json!({"op":"send","room":"","new":true,"request":uid(),"text":"a new phone chat"}))
        .unwrap();
    let daily = &c.s.rooms[st(&new, "room")];
    assert!(!daily.is_debug());
    assert_eq!(daily.source, "codex");
    assert_eq!(daily.cwd, c.s.rooms[&id].cwd);
    assert_eq!(c.s.rooms[&other].draft, "Debug draft");
    c.store.begin().unwrap();
    c.store.finish(&c.s, true).unwrap();
    drop(c);
    let (_, s) = Store::open(&tmp.0).unwrap();
    assert_eq!(s.selected, id);
    assert_eq!(s.debug_selected, other);
    assert_eq!(s.rooms[&other].session_kind, SessionKind::Debug);
    assert!(s.rooms[&other].pinned && s.rooms[&other].continued);
}
