use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};

fn request(c: &mut Core, mut v: V) -> Res<V> {
    v["type"] = json!("phone");
    v["manage"] = json!(true);
    if v["request"].is_null() {
        v["request"] = json!(uid())
    }
    c.action(&v)
}
fn catalog(c: &mut Core, source: &str) {
    let p = c.profiles.entry(source.into()).or_default();
    p.models = json!([
        {"id":"base","default":true,"efforts":["medium"],"effort":"medium","fast":false},
        {"id":"plus","default":false,"efforts":["low","high"],"effort":"low","fast":true}
    ]);
    p.defaults = Settings {
        model: "base".into(),
        effort: "medium".into(),
        fast: Some(false),
    };
    p.login = "private".into();
}

#[test]
fn phone_parameters_match_desktop_and_cannot_overwrite_newer_settings() {
    let (_tmp, mut c, desktop) = fixture();
    catalog(&mut c, "codex");
    catalog(&mut c, "wcodex");
    let config = request(
        &mut c,
        json!({"op":"setup","source":"wcodex","workspace":desktop}),
    )
    .unwrap();
    assert_eq!(config["controls"]["models"][1]["id"], "plus");
    assert!(!config.to_string().contains("private"));
    assert!(!config.to_string().contains(&c.s.rooms[&desktop].cwd));
    let args = json!({"op":"send","room":"","new":true,"text":"new","setup":{"source":"wcodex","workspace":desktop,"settings":{"model":"plus","effort":"high","fast":true}}});
    let mut invalid = args.clone();
    invalid["setup"]["workspace"] = json!("/");
    assert!(request(&mut c, invalid).is_err());
    for (k, val) in [("model", json!("unknown")), ("effort", json!("ultra"))] {
        let mut invalid = args.clone();
        invalid["setup"]["settings"][k] = val;
        assert!(request(&mut c, invalid).is_err());
    }
    assert_eq!(c.s.rooms.len(), 1);
    let ack = request(&mut c, args).unwrap();
    let room = st(&ack, "room");
    assert_eq!(c.s.rooms[room].source, "wcodex");
    assert_eq!(c.s.rooms[room].cwd, c.s.rooms[&desktop].cwd);
    assert_eq!(c.s.outbox[0].settings.effort, "high");
    assert_eq!(c.s.outbox[0].settings.fast, Some(true));
    let read = json!({"op":"read","room":room});
    let view = request(&mut c, read.clone()).unwrap();
    assert_eq!(view["controls"]["locked"], true);
    let tag = &view["controls"]["version"];
    let change = json!({"op":"settings","room":room,"expected":tag,"settings":{"model":"base","fast":false,"effort":"medium"},"request":uid()});
    assert!(request(&mut c, change.clone()).is_err());
    c.s.outbox.clear();
    let mut wrong = change.clone();
    wrong["settings"]["fast"] = json!(true);
    assert!(request(&mut c, wrong).is_err());
    let changed = request(&mut c, change.clone()).unwrap();
    assert_eq!(request(&mut c, change).unwrap(), changed);
    assert_eq!(c.s.rooms[room].settings.model, "base");
    assert_eq!(
        request(&mut c, read).unwrap()["controls"]["settings"]["effort"],
        "medium"
    );
    assert!(request(
        &mut c,
        json!({"op":"send","room":room,"text":"stale","expected":tag})
    )
    .is_err());
    assert!(request(
        &mut c,
        json!({"op":"settings","room":room,"settings":{},"expected":tag})
    )
    .is_err());
    request(&mut c, json!({"op":"pin","room":room,"pinned":true})).unwrap();
    request(&mut c, json!({"op":"rename","room":room,"title":"鲜花"})).unwrap();
    assert!(c.s.rooms[room].pinned);
    assert_eq!(c.s.rooms[room].title, "鲜花");
    assert_eq!(c.s.selected, desktop);
}
#[test]
fn phone_files_and_long_replies_are_paged_and_room_bound() {
    let (_tmp, mut c, desktop) = fixture();
    let mut bin = b"\x89PNG\r\n\x1a\n".to_vec();
    bin.resize(73_843, 0x33);
    let args = json!({"op":"send","room":"","request":uid(),"new":true,"text":"","uploads":[{"name":"test.png","data":STANDARD.encode(&bin)}]});
    let ack = request(&mut c, args.clone()).unwrap();
    assert_eq!(ack, request(&mut c, args).unwrap());
    assert_eq!(c.s.outbox.len(), 1);
    let id = st(&ack, "room");
    let file =
        request(&mut c, json!({"op":"read","room":id})).unwrap()["messages"][0]["file"].clone();
    assert_eq!(file["mime"], "image/png");
    let media = json!({"op":"media","room":id,"id":file["id"]});
    let mut bytes = vec![];
    for offset in [0, 60 * 1024] {
        let mut part = media.clone();
        part["offset"] = json!(offset);
        let chunk = request(&mut c, part).unwrap();
        bytes.extend(STANDARD.decode(st(&chunk, "chunk")).unwrap());
    }
    assert_eq!(bytes, bin);
    let mut wrong = media.clone();
    wrong["room"] = json!(desktop);
    assert!(request(&mut c, wrong).is_err());
    assert!(c.phone(&media).is_err());
    let long = Message::new(id, "ai", "清晰🌊".repeat(7500));
    c.put(&long);
    let mut out = String::new();
    loop {
        let part = request(
            &mut c,
            json!({"op":"message","room":id,"offset":out.len(),"id":long.id}),
        )
        .unwrap();
        out += st(&part, "text");
        if part["next"] == 0 {
            break;
        }
    }
    assert_eq!(out, long.text);
    let mut other = Message::event(id, "command", "no");
    other.detail = "private".into();
    c.put(&other);
    assert!(request(&mut c, json!({"op":"message","room":id,"id":other.id})).is_err());
    assert!(request(&mut c, json!({"op":"message","room":desktop,"id":long.id})).is_err());
}
#[test]
fn phone_answers_are_scoped_and_never_replayed() {
    let (_tmp, mut c, main) = fixture();
    let other = Room::new("codex", "/", Settings::default());
    c.s.rooms.insert(other.id.clone(), other.clone());
    c.ask(
        "codex",
        json!(30),
        &main,
        "item/tool/requestUserInput",
        &json!({"questions":[{"id":"a","question":"山还是海？","options":[{"label":"山"}]}]}),
    );
    let id = c.waiting.keys().next().unwrap().clone();
    let q = json!({"op":"question","room":main,"id":id});
    assert_eq!(request(&mut c, q).unwrap()["questions"][0]["id"], "a");
    let mut answer = json!({"op":"respond","room":other.id,"id":id,"request":uid(),"allow":true});
    assert!(request(&mut c, answer.clone()).is_err());
    answer["room"] = json!(main);
    assert!(request(&mut c, answer.clone()).is_err());
    answer["answers"] = json!({"a":"山"});
    assert!(c.phone(&answer).is_err());
    request(&mut c, answer.clone()).unwrap();
    request(&mut c, answer.clone()).unwrap();
    assert_eq!(c.buffered.len(), 1);
    assert_eq!(
        c.buffered[0].1["result"]["answers"]["a"]["answers"][0],
        "山"
    );
    assert!(c.waiting.is_empty());
    c.ask(
        "codex",
        json!(31),
        &main,
        "item/tool/requestUserInput",
        &json!({"questions":[{"id":"x","isSecret":true}]}),
    );
    answer["id"] = json!(c.waiting.keys().next());
    assert!(request(&mut c, answer).is_err());
    assert_eq!(c.waiting.len(), 1);
    c.ask(
        "codex",
        json!(32),
        &main,
        "item/commandExecution/requestApproval",
        &json!({"command":"echo hello"}),
    );
    let approve = c
        .waiting
        .iter()
        .find(|(_, q)| q.rid == 32)
        .unwrap()
        .0
        .clone();
    request(
        &mut c,
        json!({"op":"respond","room":main,"id":approve,"allow":false}),
    )
    .unwrap();
    assert_eq!(
        c.buffered.last().unwrap().1["result"]["decision"],
        "decline"
    );
}
#[test]
fn task_markdown_can_expand_only_in_its_own_conversation() {
    let (_tmp, mut c, root) = fixture();
    let unrelated = Room::new("codex", "/", Settings::default());
    c.s.rooms.insert(unrelated.id.clone(), unrelated.clone());
    let mut child = Room::new("codex", "/", Settings::default());
    child.parent = root.clone();
    c.s.rooms.insert(child.id.clone(), child.clone());
    let long = Message::new(
        &child.id,
        "ai",
        format!("## 结果\n\n{}\n**完成**", "山谷🌏".repeat(2500)),
    );
    c.put(&long);
    let preview = request(
        &mut c,
        json!({"op":"task","kind":"ai","room":root,"id":child.id}),
    )
    .unwrap();
    assert_eq!(preview["canExpand"], true);
    assert_eq!(preview["messages"][0]["short"], true);
    let mut query = json!({"op":"taskMessage","room":root,"task":child.id,"id":long.id});
    assert!(c.phone(&query).is_err());
    let first = request(&mut c, query.clone()).unwrap();
    assert_ne!(first["next"], 0);
    query["offset"] = first["next"].clone();
    let last = request(&mut c, query.clone()).unwrap();
    assert_eq!(last["next"], 0);
    assert_eq!(
        format!("{}{}", st(&first, "text"), st(&last, "text")),
        long.text
    );
    query["room"] = json!(unrelated.id);
    assert!(request(&mut c, query).is_err());
}

#[test]
fn phone_task_controls_do_not_cross_boards_or_replace_drafts() {
    let (_tmp, mut c, main) = fixture();
    let other = Room::new("codex", "/", Settings::default());
    c.s.rooms.insert(other.id.clone(), other.clone());
    let mut child = Room::new("codex", "/", Settings::default());
    child.parent = other.id.clone();
    child.draft = "still editing".into();
    c.s.rooms.insert(child.id.clone(), child.clone());
    let timer = Timer {
        id: uid(),
        room: child.id.clone(),
        enabled: true,
        next: now() + 90_000,
        ..Default::default()
    };
    c.s.timers.insert(timer.id.clone(), timer.clone());
    assert!(request(
        &mut c,
        json!({"op":"task","room":main,"id":child.id,"kind":"ai"})
    )
    .is_err());
    let mut pause =
        json!({"op":"taskAction","kind":"timer","room":main,"id":timer.id,"action":"pause"});
    assert!(request(&mut c, pause.clone()).is_err());
    pause["room"] = json!(other.id);
    request(&mut c, pause).unwrap();
    assert!(!c.s.timers[&timer.id].enabled);
    let task = request(
        &mut c,
        json!({"op":"task","kind":"timer","id":timer.id,"room":other.id}),
    )
    .unwrap();
    assert_eq!(task["state"], "paused");
    let follow = json!({"op":"taskAction","kind":"ai","room":other.id,"id":child.id,"action":"continue","text":"more","request":uid()});
    request(&mut c, follow.clone()).unwrap();
    request(&mut c, follow).unwrap();
    assert_eq!(c.s.rooms[&child.id].draft, "still editing");
    assert_eq!(c.s.outbox.len(), 1);
    assert_eq!(c.s.selected, main);
    let r = c.s.rooms.get_mut(&other.id).unwrap();
    r.active = "second".into();
    assert!(
        request(&mut c, json!({"op":"stop","room":other.id,"turn":"first"}))
            .unwrap_err()
            .contains("已切换")
    );
}

#[test]
fn phone_bad_upload_leaves_no_room_or_partial_file() {
    let (_tmp, mut core, _) = fixture();
    let orig = core.s.rooms.len();
    let mixed = json!({"op":"send","room":"","new":true,"uploads":[
        {"name":"one.html","data":STANDARD.encode(b"test")},
        {"name":"broken.png","data":STANDARD.encode(b"not an image")}
    ]});
    assert!(request(&mut core, mixed).is_err());
    assert_eq!(core.s.rooms.len(), orig);
    assert_eq!(
        core.store
            .db
            .query_row("select count(*) from media", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert!(core.s.outbox.is_empty());
}

#[test]
fn phone_setup_create_uses_desktop_sources_and_preserves_mac_focus_and_draft() {
    let (_tmp, mut c, desktop) = fixture();
    let active = c.s.rooms.get_mut(&desktop).unwrap();
    active.source = "wcodex".into();
    active.settings.model = "plus".into();
    active.draft = "unfinished".into();
    for source in ai::SOURCES {
        catalog(&mut c, source);
    }
    let snap = c.action(&json!({"type":"snapshot"})).unwrap();
    let setup = request(&mut c, json!({"op":"setup","room":"","creating":true})).unwrap();
    assert_eq!(setup["sources"], snap["sources"]);
    assert_eq!(setup["controls"]["source"], snap["sources"][0]);
    assert_eq!(setup["controls"]["workspace"], desktop);
    assert_ne!(setup["controls"]["settings"]["model"], "plus");
    assert!(!setup.to_string().contains("private"));
    let legacy = request(&mut c, json!({"op":"setup","room":""})).unwrap();
    assert_eq!(legacy["controls"]["source"], "wcodex");
    assert_eq!(legacy["controls"]["settings"]["model"], "plus");
    let action = json!({"op":"create","request":uid(),"room":"",
        "setup":{"source":"wcodex","workspace":desktop,"settings":{"model":"plus","effort":"high","fast":true}}});
    for (key, value) in [("source", "unregistered"), ("workspace", "/private/test")] {
        let mut wrong = action.clone();
        wrong["setup"][key] = json!(value);
        assert!(request(&mut c, wrong).is_err());
    }
    assert!(request(&mut c, json!({"op":"create","room":""})).is_err());
    assert_eq!(c.s.rooms.len(), 1);
    let ack = request(&mut c, action.clone()).unwrap();
    assert_eq!(ack, request(&mut c, action.clone()).unwrap());
    let mut replay = action;
    replay["setup"]["source"] = json!("codex");
    assert!(request(&mut c, replay).is_err());
    let new_id = st(&ack, "room");
    assert_ne!(new_id, desktop);
    assert_eq!(c.s.rooms.len(), 2);
    assert_eq!(c.s.selected, desktop);
    assert_eq!(c.s.rooms[&desktop].draft, "unfinished");
    assert!(c.s.outbox.is_empty());
    let read = request(&mut c, json!({"op":"read","room":new_id})).unwrap();
    assert_eq!(read["messages"], json!([]));
    assert_eq!(read["controls"]["source"], "wcodex");
    assert_eq!(read["controls"]["settings"]["fast"], true);
    let list = request(&mut c, json!({"op":"list"})).unwrap();
    assert_eq!(list["sync"], 3);
    assert_eq!(list["total"], 2);
    assert!(list["rooms"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r["id"] == new_id));
}

#[test]
fn phone_quota_never_includes_raw_profile_or_fabricates_limits() {
    let (_tmp, mut c, desktop) = fixture();
    for source in ai::SOURCES {
        catalog(&mut c, source);
    }
    let p = c.profiles.get_mut("codex").unwrap();
    p.mode = "ready".into();
    p.weekly = json!({"used":29.5,"resetsAt":1800000000,"plan":"private"});
    p.detail = "private".into();
    p.quota_error = "private".into();
    p.last_refresh = 100;
    let q = json!({"op":"quota","room":""});
    let result = request(&mut c, q.clone()).unwrap();
    let rows = result["accounts"].as_array().unwrap();
    assert_eq!(rows.len(), ai::SOURCES.len());
    assert_eq!(
        rows[0],
        json!({"source":"codex","state":"ready","used":29.5,
        "resetsAt":1800000000_i64,"refreshedAt":100,"stale":true,"pending":false})
    );
    assert!(rows[1]["used"].is_null());
    assert!(!result.to_string().contains("private"));
    let p = c.profiles.get_mut("codex").unwrap();
    p.login = "需要登录".into();
    let result = request(&mut c, q.clone()).unwrap();
    assert_eq!(
        result["accounts"][0],
        json!({"source":"codex","state":"login"})
    );
    for op in ["quota", "setup", "create"] {
        let mut v = json!({"type":"phone","op":op,"room":"","refresh":true,"request":uid(),
            "setup":{"source":"codex","workspace":"home","settings":{}}});
        assert!(c.action(&v).is_err());
        v["manage"] = json!(true);
        v["room"] = json!(desktop);
        assert!(c.action(&v).is_err());
    }
    assert!(c.quota_wanted.is_empty());
    assert!(c.pending.is_empty());
    assert_eq!(c.s.rooms.len(), 1);
}

fn both_activity(c: &mut Core, room: &str, expected: &str) -> V {
    let desk = c
        .action(&json!({"type":"snapshot","compact":true}))
        .unwrap();
    let card = desk["rooms"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == room)
        .unwrap();
    let phone = request(c, json!({"op":"read","room":room})).unwrap();
    assert_eq!(card["activity"], expected);
    assert_eq!(phone["room"]["activity"], expected);
    phone
}

#[test]
fn progress_and_compaction_are_turn_bound_while_steering_remains_available() {
    let (_tmp, mut c, room) = fixture();
    let thread = c.s.rooms[&room].thread.clone();
    let tick = json!({"threadId":thread, "turnId":"a","itemId":"call","delta":"ok"});
    c.turn_started(&room, "a");
    let view = both_activity(&mut c, &room, "processing");
    let stop = &view["controls"]["turn"];
    assert!(!stop.as_str().unwrap().is_empty());
    let expiration = c.s.rooms[&room].activity_until;
    assert!(expiration > now() && expiration <= now() + 10_000);
    c.expire_progress(expiration);
    c.notification("codex", "thread/tokenUsage/updated", &tick);
    c.notification(
        "codex",
        "item/started",
        &json!({"threadId":thread,"turnId":"stale","item":{"id":"old","type":"commandExecution"}}),
    );
    assert_eq!(both_activity(&mut c, &room, "")["controls"]["turn"], *stop);
    c.notification("codex", "item/commandExecution/outputDelta", &tick);
    both_activity(&mut c, &room, "processing");
    c.item(
        &room,
        "a",
        &json!({"type":"agentMessage","id":"response","text":"ok","phase":"final_answer"}),
        true,
        false,
    );
    both_activity(&mut c, &room, "");
    let mut item =
        json!({"threadId":thread, "turnId":"a", "item":{"type":"contextCompaction","id":"ctx"}});
    c.notification("codex", "item/started", &item);
    c.expire_progress(now() + 900_000);
    c.notification("codex", "item/started", &item);
    item["item"]["id"] = json!("older");
    c.notification("codex", "item/completed", &item);
    let view = both_activity(&mut c, &room, "compacting");
    assert_eq!(view["controls"]["turn"], *stop);
    assert!(!serde_json::to_string(&c.s.rooms[&room])
        .unwrap()
        .contains("compacting"));
    item["item"]["id"] = json!("ctx");
    c.notification("codex", "item/completed", &item);
    c.notification("codex", "thread/compacted", &tick);
    c.notification("codex", "item/started", &item);
    c.notification("codex", "item/completed", &item);
    let view = both_activity(&mut c, &room, "");
    assert_eq!(
        view["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["text"] == "上下文已压缩")
            .count(),
        1
    );
    c.notification("codex", "item/commandExecution/outputDelta", &tick);
    both_activity(&mut c, &room, "processing");
    item["item"]["id"] = json!("ctx2");
    c.notification("codex", "item/started", &item);
    c.turn_completed(&room, &json!({"id":"a","status":"interrupted"}));
    c.notification("codex", "item/started", &item);
    assert_eq!(both_activity(&mut c, &room, "")["controls"]["turn"], "");
    c.turn_started(&room, "b");
    c.notification("codex", "item/completed", &item);
    both_activity(&mut c, &room, "processing");
    assert_eq!(c.s.rooms[&room].active, "b");
}

#[test]
fn management_requires_permission_confirmation_and_an_idle_conversation() {
    let (tmp, mut c, root) = fixture();
    let mut child = Room::new("codex", &c.s.rooms[&root].cwd, Settings::default());
    child.parent = root.clone();
    let sub = child.id.clone();
    c.s.rooms.insert(sub.clone(), child);
    let other = Room::new("codex", &c.s.rooms[&root].cwd, Settings::default());
    let keep = other.id.clone();
    c.s.rooms.insert(keep.clone(), other);
    for id in [&root, &sub, &keep] {
        c.put(&Message::new(id, "ai", "kept private"));
    }
    let remove = |c: &Core, id: &str| json!({"op":"delete","room":id,"title":c.s.rooms[id].title,"at":c.s.rooms[id].at,"confirmed":true,"request":uid()});
    let stale = remove(&c, &root);
    let bad = remove(&c, &sub);
    assert!(request(&mut c, bad).is_err());
    assert!(c.phone(&stale).is_err());
    let rename = json!({"op":"rename","room":root,"title":"First title"});
    assert!(c.phone(&rename).is_err());
    request(&mut c, rename).unwrap();
    assert_eq!(c.s.rooms[&root].title, "First title");
    assert!(request(&mut c, stale).is_err());
    c.action(&json!({"type":"rename","room":root,"title":"Second title"}))
        .unwrap();
    assert_eq!(
        request(&mut c, json!({"op":"read","room":root})).unwrap()["room"]["title"],
        "Second title"
    );
    c.turn_started(&sub, "active");
    let active = remove(&c, &root);
    assert!(request(&mut c, active).is_err());
    c.turn_completed(&sub, &json!({"id":"active","status":"completed"}));
    c.s.outbox.clear();
    c.s.reports.clear();
    let mut unconfirmed = remove(&c, &root);
    unconfirmed["confirmed"] = json!(false);
    assert!(request(&mut c, unconfirmed).is_err());
    let ok = remove(&c, &root);
    c.store.begin().unwrap();
    let ack = request(&mut c, ok.clone()).unwrap();
    assert_eq!(request(&mut c, ok).unwrap(), ack);
    assert_eq!(c.s.selected, keep);
    c.store.finish(&c.s, true).unwrap();
    drop(c);
    let (store, s) = Store::open(&tmp.0).unwrap();
    for id in [&root, &sub] {
        assert!(!s.rooms.contains_key(id));
        assert!(store.history(id, 5).unwrap().is_empty());
    }
    assert_eq!(store.history(&keep, 5).unwrap().len(), 1);
}

#[test]
fn verified_journal_and_live_rpc_share_one_compaction_receipt() {
    use std::io::Write;
    let (tmp, mut c, id) = fixture();
    let thread = c.s.rooms[&id].thread.clone();
    let path = tmp.0.join("fixture.jsonl");
    c.s.rooms.get_mut(&id).unwrap().enable_journal(false);
    c.turn_started(&id, "one");
    let [start, end] = disk_turn("one", "done");
    fs::write(&path, transcript(&[journal_header(&thread), start])).unwrap();
    read_test_journal(&mut c, &id, &path).unwrap();
    let rpc =
        json!({"threadId":thread,"turnId":"one","item":{"type":"contextCompaction","id":"one-a"}});
    c.notification("codex", "item/started", &rpc);
    c.expire_progress(now() + 100_000);
    both_activity(&mut c, &id, "compacting");
    let receipt = |task: &str| json!({"type":"event_msg","payload":{"type":"item_completed","turn_id":"one","item":{"type":"ContextCompaction","id":task}}});
    let mut f = fs::OpenOptions::new().append(true).open(&path).unwrap();
    writeln!(f, "{}", receipt("one-a")).unwrap();
    read_test_journal(&mut c, &id, &path).unwrap();
    c.notification("codex", "item/completed", &rpc);
    c.notification("codex", "item/started", &rpc);
    let phone = both_activity(&mut c, &id, "");
    assert_eq!(phone["messages"].as_array().unwrap().len(), 1);
    assert_eq!(phone["messages"][0]["text"], "上下文已压缩");
    writeln!(f, "{}\n{}\n{}", receipt("one-b"), receipt("one-b"), end).unwrap();
    read_test_journal(&mut c, &id, &path).unwrap();
    let phone = both_activity(&mut c, &id, "");
    let desk = c
        .action(&json!({"type":"snapshot","compact":true}))
        .unwrap();
    let texts = |page: &V| {
        page["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["text"].clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(texts(&phone), texts(&desk));
    assert_eq!(
        texts(&desk),
        vec![json!("上下文已压缩"), json!("上下文已压缩"), json!("done")]
    );
    assert!(c.s.rooms[&id].active.is_empty());
}

#[test]
fn removing_last_chat_creates_a_blank_root_and_respects_external_files() {
    let (tmp, mut c, id) = fixture();
    let independent = tmp.0.join("owned-by-workspace.txt");
    fs::write(&independent, "keep").unwrap();
    let mut wrong = Message::new(&id, "ai", "previous output");
    wrong.file = Some(Attachment {
        id: "../owned-by-workspace.txt".into(),
        ..Default::default()
    });
    c.put(&wrong);
    let root = &c.s.rooms[&id];
    let request =
        json!({"type":"delete","room":id,"title":root.title,"at":root.at,"confirmed":true});
    c.action(&request).unwrap();
    assert_ne!(c.s.selected, id);
    assert_eq!(c.s.rooms.len(), 1);
    assert!(c.s.rooms[&c.s.selected].parent.is_empty());
    assert!(!c.s.rooms[&c.s.selected].is_debug());
    assert!(c.removed_files.is_empty());
    assert_eq!(fs::read_to_string(independent).unwrap(), "keep");
}

#[test]
fn phone_sees_the_same_task_receipts_but_never_the_tool_details() {
    let (_tmp, mut core, room) = fixture();
    for kind in [
        "dispatch",
        "monitorStart",
        "monitor",
        "monitorEnd",
        "schedule",
        "timer",
        "failure",
        "info",
        "done",
        "command",
    ] {
        let mut m = Message::event(&room, kind, kind);
        m.detail = "local command detail".into();
        core.put(&m);
    }
    let desktop = core
        .action(&json!({"type":"snapshot","compact":true}))
        .unwrap();
    let mobile = request(&mut core, json!({"op":"read","room":room})).unwrap();
    let ids = |view: &V| {
        view["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["id"].clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(ids(&desktop), ids(&mobile));
    assert_eq!(ids(&mobile).len(), 9);
    assert!(!mobile.to_string().contains("local command detail"));
}

#[test]
fn new_launch_preserves_codex_session_defaults() {
    for name in crate::ai::SOURCES {
        let command = Launch::desktop(name);
        assert!(command.args.iter().any(|s| s == "app-server"));
        assert!(!command
            .args
            .iter()
            .any(|s| s.starts_with("-c") || s.contains("sandbox") || s.contains("approval")));
        assert!(!command.env.iter().any(|(k, _)| k == "CODEX_HOME"));
    }
}
