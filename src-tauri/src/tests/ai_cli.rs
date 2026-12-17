use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};

fn command(id: &str, s: &str, body: &str) -> V {
    json!({"type":"CommandExecution","id":id,"command":["/bin/zsh","-lc",s],"exit_code":0,"aggregated_output":body,"status":"completed"})
}
fn response(tid: &str, s: &str) -> String {
    transcript(&[
        json!({"type":"thread.started","thread_id":tid}),
        json!({"type":"item.completed","item":{"id":"i0","type":"reasoning","text":"private"}}),
        json!({"type":"item.completed","item":{"id":"i1","type":"agent_message","text":s}}),
        json!({"type":"turn.completed"}),
    ])
}

#[test]
fn nested_ssh_and_windows_profiles_keep_cwd_quotes_and_provider() {
    let cwd = r"E:\some files\project";
    for argv in [
        json!(["ssh","-T","-o","BatchMode=yes","-oStrictHostKeyChecking=yes","terra-windows",r#"cmd.exe /d /c cd /d "E:\some files\project" && wcodex.cmd exec --json "say hello""#]),
        json!(["/usr/bin/ssh","terra-windows","pwsh.exe","-NoProfile","-Command",r#"Set-Location -LiteralPath 'E:\some files\project'; & 'C:\Program Files\wcodex.ps1' exec --json 'say hello'"#]),
        json!(["win","--host","terra-windows","--pwsh","-c",r#"wcodex.exe exec --json -C "E:\some files\project" "say hello""#]),
        json!(["/bin/zsh","-lc","win --host terra-windows --stdin <<'PS'\nSet-Location -LiteralPath 'E:\\some files\\project'\nwcodex.cmd exec --json 'say hello'\nPS"]),
        json!(["bash","-lc",r#"ssh -T terra-windows 'wcodex.cmd exec --json --cd="E:\some files\project" "say hello"'"#]),
    ]{
        let a=ai::normalize(&json!({"argv":argv})).unwrap_or_else(|e|panic!("{argv}: {e}"));
        assert_eq!(a["source"],"wcodex@terra-windows","{argv}");
        assert_eq!(a["cwd"],cwd,"{argv}");
        assert_eq!(a["prompt"],"say hello","{argv}");
    }
    let a =
        ai::normalize(&json!({"host":"terra-build","source":"codex","prompt":"verify"})).unwrap();
    assert_eq!(a["source"], "codex@terra-build");
    let a = ai::cli_request_on(
        "sample",
        &["wcodex.cmd".into(), "exec".into(), "hello".into()],
        "codex@terra-windows",
    )
    .unwrap()
    .unwrap();
    assert_eq!(a["source"], "wcodex@terra-windows");
    for invalid in [
        json!({"host":"terra-windows","prompt":"a"}),
        json!({"source":"codex","host":"other","prompt":"a"}),
        json!({"argv":["ssh","terra-windows","wcodex.cmd","exec","a"],"host":"terra-build"}),
        json!({"argv":["ssh","terra-windows","wcodex.cmd","exec","a"],"source":"codex"}),
        json!({"argv":["ssh","unknown","codex","exec","a"]}),
        json!({"command":"wcodex exec hello;echo other"}),
        json!({"command":"wcodex exec $(pwd)"}),
    ] {
        assert!(ai::normalize(&invalid).is_err(), "{invalid}")
    }
    let launch = windows::launch("wcodex@terra-windows").unwrap();
    assert!(launch.args.iter().any(|s| s == "StrictHostKeyChecking=yes"));
    assert!(launch.args.last().unwrap().contains("wcodex.cmd"));
    assert!(windows::launch("codex@unlisted").is_err());
}
#[test]
fn remote_files_reject_wrong_account_thread_and_unsafe_paths() {
    let tid = uid();
    let root = r"C:\Users\qa\.codex";
    let path = format!(r"{root}\sessions\2026\12\17\rollout-date-{tid}.jsonl");
    assert_eq!(windows::drive_path(&format!(r"\\?\{path}")), path);
    assert!(windows::safe_record(root, &path, &tid));
    assert!(!windows::safe_record(root, &path, &uid()));
    for bad in [
        path.replace(".codex", ".wcodex"),
        path.replace("2026", ".."),
        path.replace("2026", "2026\\01"),
        path.replace("date", "date:stream"),
        format!("{path}:other"),
        path.replace("sessions", "sessions-old"),
        path.replace("date", "date\\x"),
        path.replace("date", "$bad"),
    ] {
        assert!(!windows::safe_record(root, &bad, &tid))
    }
    for bad in [
        r"C:\..\Temp",
        "foo",
        r"\\server\x",
        r"\\?\GLOBALROOT\Device",
        r"D:\file:x",
    ] {
        assert!(windows::cwd(bad, None).is_err())
    }
}
#[test]
fn remote_file_reader_drains_dense_windows_before_requesting_more() {
    let (_tmp, mut c, id) = fixture();
    let tid = c.s.rooms[&id].thread.clone();
    let parent = Room::new("codex", c.s.rooms[&id].cwd.as_str(), Settings::default());
    let owner = parent.id.clone();
    c.s.rooms.insert(owner.clone(), parent);
    let r = c.s.rooms.get_mut(&id).unwrap();
    r.parent = owner;
    r.source = "wcodex@terra-windows".into();
    r.watch = true;
    r.external = true;
    r.state = "running".into();
    r.enable_journal(false);
    let mut rows = vec![journal_header(&tid)];
    rows.extend((0..590).map(|_| json!({"type":"response_item","payload":{"type":"reasoning"}})));
    rows.extend(disk_turn("remote-turn", "remote reply"));
    let contents = transcript(&rows);
    let page =
        json!({"stamp":15968,"total":contents.len(),"data":STANDARD.encode(contents.as_bytes())});
    c.remote_read_done(&id, 0, Ok(&json!({"exitCode":0,"stdout":page.to_string()})));
    for i in 1..=4 {
        let status = c.scan_remote(&id).unwrap();
        if i < 4 {
            assert_eq!(status, journal::Scan::More)
        } else {
            assert_eq!(status, journal::Scan::CaughtUp)
        }
        assert!(c.pending.is_empty());
    }
    assert_eq!(
        c.s.rooms[&id].journal.as_ref().unwrap().offset,
        contents.len() as u64
    );
    assert_eq!(c.s.rooms[&id].last_answer, "remote reply");
    assert_eq!(c.s.reports.len(), 1);
}
#[test]
fn only_exact_persisted_cli_calls_are_captured_and_resume_is_idempotent() {
    let (tmp, mut c, owner) = fixture();
    let thread = c.s.rooms[&owner].thread.clone();
    let tid = uid();
    let cmd = command(
        "a",
        r#"ssh -T -o BatchMode=yes terra-windows 'wcodex.cmd exec --skip-git-repo-check --json -C C:\Windows\Temp -c model_reasoning_effort=low "Some question"'"#,
        &response(&tid, "first response"),
    );
    for bad in [
        "echo 'codex exec x'",
        "ssh terra-windows 'wcodex.cmd --version'",
        "win --host terra-windows -c 'codex.cmd exec --help'",
        "ls -l",
        "ps -p 1",
        "codex login",
        "claude auth status",
        "gemini --help",
        "cat /tmp/ai.log",
        "echo something | codex exec -",
        "codex exec hello;echo more",
        "ssh terra-windows 'codex.cmd exec hello && dir'",
        "win --host terra-windows --stdin <<'PS'\nWrite-Host hi\nwcodex.cmd exec hello\nPS",
    ] {
        assert!(
            !c.observe_command(
                &owner,
                "parent",
                &command("neg", bad, &response(&tid, "wrong")),
                None
            ),
            "{bad}"
        );
    }
    assert_eq!(c.s.rooms.len(), 1);
    let disk = tmp.0.join("shell.jsonl");
    let row = |tid: &str| json!({"type":"event_msg","payload":{"type":"item_completed","thread_id":tid,"turn_id":"parent","item":cmd}});
    fs::write(&disk, transcript(&[journal_header(&thread), row(&uid())])).unwrap();
    c.s.rooms.get_mut(&owner).unwrap().enable_journal(false);
    c.turn_started(&owner, "parent");
    read_test_journal(&mut c, &owner, &disk).unwrap();
    assert_eq!(c.s.rooms.len(), 1);
    fs::write(
        &disk,
        transcript(&[
            journal_header(&thread),
            row(&"x".repeat(36)),
            row(&thread),
            row(&thread),
        ]),
    )
    .unwrap();
    read_test_journal(&mut c, &owner, &disk).unwrap();
    assert_eq!(c.s.rooms.len(), 2);
    let id = c.s.locate("wcodex@terra-windows", &tid).unwrap();
    let r = &c.s.rooms[&id];
    assert!(r.observed_resumable());
    assert_eq!(r.cwd, r"C:\Windows\Temp");
    assert_eq!(r.effective.effort, "low");
    let task = r.last_dispatch.clone();
    let messages = c.store.history(&id, 30).unwrap();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0].text, "Some question");
    assert_eq!(messages[1].text, "first response");
    let register = c
        .register(
            &c.s.rooms[&owner].clone(),
            &json!({"source":"wcodex","host":"terra-windows","session_id":tid}),
            "register",
        )
        .unwrap();
    assert_eq!(register["task_id"], task);
    assert!(!c.s.rooms[&id].watch);
    let second = command(
        "b",
        &format!(
            r#"win --host terra-windows -c 'wcodex.cmd exec resume {tid} --json "use the original"'"#
        ),
        &response(&tid, "second response"),
    );
    assert!(c.observe_command(&owner, "parent", &second, None));
    assert_eq!(c.s.rooms[&id].turn_count, 2);
    assert_ne!(c.s.rooms[&id].last_dispatch, task);
    assert_eq!(c.store.history(&owner, 12).unwrap().len(), 2);
    let other = Room::new("codex", tmp.0.to_str().unwrap(), Settings::default());
    c.s.rooms.insert(other.id.clone(), other.clone());
    c.observe_command(&other.id, "other", &second, None);
    assert_eq!(c.s.rooms.len(), 3);
    assert_eq!(c.s.rooms[&id].turn_count, 2);
    assert!(c.store.history(&other.id, 10).unwrap().is_empty());
    assert!(
        c.s.reports.is_empty()
            && c.s.outbox.is_empty()
            && c.pending.is_empty()
            && c.s.jobs.is_empty()
    );
    let parent = c.s.rooms[&owner].clone();
    assert!(c
        .delegate(
            &parent,
            &json!({"terra_id":id,"prompt":"continue","source":"wcodex"}),
            "parent",
            "bad"
        )
        .is_err());
    assert!(c
        .delegate(
            &parent,
            &json!({"terra_id":id,"prompt":"continue"}),
            "parent",
            "good"
        )
        .is_ok());
    assert_eq!(c.s.rooms[&id].source, "wcodex@terra-windows");
}
#[test]
fn print_modes_extract_session_and_answer_without_copying_private_events() {
    let (_tmp, mut c, id) = fixture();
    for (i, (shell, body, src, sid, answer)) in [
        (
            "claude -p 'Do it' --model opus --output-format stream-json",
            r#"{"type":"result","session_id":"c-1","result":"first","is_error":false}"#,
            "claude",
            "c-1",
            "first",
        ),
        (
            "gemini -p 'Do it' -o json",
            "{\n\"session_id\":\"g-1\",\n\"response\":\"second\"\n}",
            "gemini",
            "g-1",
            "second",
        ),
        (
            "ssh -T terra-windows 'agy.cmd --print \"Do it\" --output-format json'",
            r#"{"sessionId":"a-1","result":"third"}"#,
            "agy@terra-windows",
            "a-1",
            "third",
        ),
        (
            "claude -p 'Do it'",
            "plain response",
            "claude",
            "",
            "plain response",
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let item = command(&format!("c{i}"), shell, body);
        assert!(c.observe_command(&id, "root", &item, None));
        let event = c.store.history(&id, 10).unwrap().pop().unwrap();
        let child = &c.s.rooms[&event.link];
        assert_eq!(child.source, src);
        assert_eq!(child.parent, id);
        assert_eq!(child.session, sid);
        assert_eq!(child.last_answer, answer);
        assert!(child.thread.is_empty());
        assert!(c
            .read_registered(&id, &json!({"terra_id":child.id}))
            .is_ok());
    }
    assert!(c.observe_command(
        &id,
        "root",
        &command(
            "again",
            "claude --resume c-1 -p more --output-format json",
            r#"{"type":"result","session_id":"c-1","result":"again"}"#
        ),
        None
    ));
    assert_eq!(c.s.rooms.len(), 5);
    assert_eq!(
        c.s.rooms
            .values()
            .find(|r| r.session == "c-1")
            .unwrap()
            .turn_count,
        2
    );
    assert!(c.s.jobs.is_empty());
}

#[test]
fn third_party_background_adapters_preserve_argv_and_deliver_only_once() {
    let (_tmp, mut c, owner) = fixture();
    let mut child = String::new();
    let mut ids = HashSet::new();
    for (tool, argv, answer) in [
        (
            "terra-background",
            json!([
                "ssh",
                "-T",
                "terra-windows",
                "claude.cmd",
                "-p",
                "first",
                "--output-format",
                "json"
            ]),
            "one",
        ),
        (
            "terra-subagent",
            json!([
                "ssh",
                "-T",
                "terra-windows",
                "claude.cmd",
                "-p",
                "second",
                "--resume",
                "test-session",
                "--output-format",
                "json"
            ]),
            "two",
        ),
    ] {
        let key = uid();
        let call = json!({"tool":tool,"callId":key,"turnId":"owner-turn","arguments":{"title":"external AI","argv":argv}});
        c.tool_call("codex", &owner, json!(1), &call, true);
        c.tool_call("codex", &owner, json!(2), &call, true);
        let result = c.store.call("codex", &owner, &key).unwrap();
        let receipt: V = serde_json::from_str(st(&result["contentItems"][0], "text")).unwrap();
        assert_eq!(receipt["type"], "ai", "{receipt}");
        assert_eq!(receipt["host"], "terra-windows");
        assert_eq!(receipt["provider"], "claude");
        assert!(ids.insert(string(&receipt, "task_id")));
        let sid = string(&receipt, "terra_id");
        if child.is_empty() {
            child = sid.clone();
            assert!(receipt["session_id"].is_null())
        }
        assert_eq!(sid, child);
        let (seq, flight) = c.pending.iter().next().unwrap();
        let seq = *seq;
        assert!(matches!(flight.op, Op::CliAi(..)));
        assert_eq!(c.pending.len(), 1);
        assert_eq!(c.s.rooms[&sid].state, "running");
        let param = c
            .buffered
            .iter()
            .find(|(_, p)| p["id"] == seq && p["method"] == "command/exec")
            .unwrap();
        assert_eq!(param.1["params"]["command"], argv);
        assert_eq!(param.1["params"]["streamStdoutStderr"], false);
        let stdout =
            json!({"type":"result","result":answer,"session_id":"test-session"}).to_string();
        let rpc =
            json!({"id":seq,"result":{"exitCode":0,"stdout":stdout,"stderr":"other diagnostic"}});
        c.wire_message("codex", rpc.clone()).unwrap();
        c.wire_message("codex", rpc).unwrap();
        assert_eq!(c.s.rooms[&sid].state, "done");
        assert_eq!(c.s.rooms[&sid].session, "test-session");
        assert_eq!(c.s.rooms[&sid].last_answer, answer);
        assert!(c.s.jobs.is_empty());
        let rows = c.store.history(&owner, 20).unwrap();
        assert_eq!(
            rows.iter()
                .filter(|m| m.kind == "done" && m.dispatch_id == receipt["task_id"])
                .count(),
            1
        );
        assert_eq!(
            rows.last().unwrap().notification.as_ref().unwrap()["session_id"],
            "test-session"
        );
    }
    assert_eq!(c.s.rooms.len(), 2);
    assert_eq!(c.s.rooms[&child].turn_count, 2);
    assert_eq!(c.store.history(&child, 20).unwrap().len(), 4);
    assert!(c
        .delegate(
            &c.s.rooms[&owner].clone(),
            &json!({"terra_id":child,"prompt":"never use Codex for this"}),
            "parent",
            "bad"
        )
        .is_err());
}

#[test]
fn failed_unbound_calls_do_not_acquire_fake_session_ids() {
    let (_tmp, mut c, parent) = fixture();
    let mut failed = command(
        "f",
        "ssh terra-windows 'codex.cmd exec --json check'",
        r#"{"type":"turn.failed","error":{"message":"quota exhausted"}}"#,
    );
    failed["exit_code"] = json!(1);
    assert!(c.observe_command(&parent, "p", &failed, None));
    let e = c.store.history(&parent, 1).unwrap().pop().unwrap();
    let r = &c.s.rooms[&e.link];
    assert_eq!(e.kind, "failure");
    assert_eq!(e.detail, "quota exhausted");
    assert!(r.thread.is_empty() && r.session.is_empty());
    assert_eq!(r.state, "failed");
    assert!(!r.observed_resumable());
    assert!(c.s.outbox.is_empty());
    let out = format!("{}{}", response(&uid(), "a"), response(&uid(), "b"));
    assert!(c.observe_command(
        &parent,
        "p",
        &command("both", "codex exec --json check", &out),
        None
    ));
    let e = c.store.history(&parent, 1).unwrap().pop().unwrap();
    assert_eq!(e.kind, "failure");
    assert!(c.s.rooms[&e.link].thread.is_empty());
}

#[test]
fn a_terminal_error_alone_survives_disconnect_and_is_idempotent() {
    for also_live in [false, true] {
        let (tmp, mut c, owner) = fixture();
        let mut r = Room::new(
            "codex@terra-windows",
            r"C:\Windows\Temp",
            Settings::default(),
        );
        r.thread = uid();
        r.parent = owner.clone();
        r.last_dispatch = uid();
        r.enable_journal(false);
        let sid = r.id.clone();
        let [start, mut end] = disk_turn("denied", "partial");
        end["payload"]["error"] = json!({"message":"You've hit your usage limit","codex_error_info":"usage_limit_exceeded"});
        let file = tmp.0.join("terminal");
        fs::write(&file, transcript(&[journal_header(&r.thread), start, end])).unwrap();
        c.s.rooms.insert(sid.clone(), r);
        c.turn_started(&sid, "denied");
        if also_live {
            c.turn_error(&sid, "denied", "Usage limit")
        }
        for _ in 0..2 {
            read_test_journal(&mut c, &sid, &file).unwrap();
            c.flush_reports();
        }
        assert_eq!(c.s.rooms[&sid].state, "failed");
        let messages = c.store.history(&sid, 10).unwrap();
        assert_eq!(messages.iter().filter(|m| m.link == "quota").count(), 1);
        let receipts = c.store.history(&owner, 10).unwrap();
        assert_eq!(receipts.len(), 1);
        assert_eq!(receipts[0].kind, "failure");
        assert_eq!(receipts[0].detail, "You've hit your usage limit");
        assert_eq!(receipts[0].dispatch_id, c.s.rooms[&sid].last_dispatch);
    }
}

#[test]
fn observed_windows_metadata_is_scoped_and_does_not_start_a_turn() {
    let (_tmp, mut c, parent) = fixture();
    let tid = uid();
    let item = command(
        "shell",
        r#"ssh terra-windows 'wcodex.cmd exec --json hello'"#,
        &response(&tid, "first"),
    );
    c.observe_command(&parent, "p", &item, None);
    let child = c.s.locate("wcodex@terra-windows", &tid).unwrap();
    let root = r"C:\Users\qa\.wcodex";
    c.remote
        .roots
        .insert("wcodex@terra-windows".into(), root.into());
    let path = format!(r"\\?\{root}\sessions\2026\12\17\rollout-sample-{tid}.jsonl");
    let mut info = json!({"id":tid,"path":path,"sessionId":uid(),"model":"sample-model","cwd":r"\\?\C:\Windows\Temp"});
    info["id"] = json!(uid());
    c.remote_location(&child, Ok(&info));
    assert!(c.s.rooms[&child].session.is_empty() && c.s.rooms[&child].cwd.is_empty());
    info["id"] = json!(tid);
    c.remote_location(&child, Ok(&info));
    let r = &c.s.rooms[&child];
    assert_eq!(r.session, info["sessionId"]);
    assert_eq!(r.cwd, r"C:\Windows\Temp");
    assert_eq!(r.effective.model, "sample-model");
    assert!(r.journal.is_none() && !r.watch && c.s.outbox.is_empty());
    assert_eq!(r.turn_count, 1);
}
#[test]
fn a_direct_resume_of_a_managed_thread_keeps_its_original_owner_and_id() {
    let (_tmp, mut c, owner) = fixture();
    let mut r = Room::new(
        "wcodex@terra-windows",
        r"C:\Windows\Temp",
        Settings::default(),
    );
    r.parent = owner.clone();
    r.thread = uid();
    r.session = uid();
    r.turn_count = 1;
    r.state = "done".into();
    r.last_dispatch = uid();
    r.enable_journal(false);
    let tid = r.thread.clone();
    let id = r.id.clone();
    c.s.rooms.insert(id.clone(), r);
    c.loaded.insert(id.clone());
    let cmd = command(
        "again",
        &format!("ssh terra-windows 'wcodex.cmd exec resume {tid} --json more'"),
        &response(&tid, "two"),
    );
    c.observe_command(&owner, "parent", &cmd, None);
    c.observe_command(&owner, "parent", &cmd, None);
    assert_eq!(c.s.rooms.len(), 2);
    assert_eq!(c.s.rooms[&id].turn_count, 2);
    assert_eq!(c.s.rooms[&id].last_answer, "two");
    assert!(!c.loaded.contains(&id));
    assert!(c.s.outbox.is_empty());
    assert_eq!(c.store.history(&owner, 20).unwrap().len(), 1);
}

#[test]
fn windows_codex_profiles_do_not_expand_the_local_picker_or_guess_aliases() {
    assert_eq!(AI_SOURCES, ["codex", "wcodex"]);
    let specs = specs::specifications(false);
    for name in ["terra-subagent", "terra-register-session"] {
        let tool = specs
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["name"] == name)
            .unwrap();
        assert_eq!(
            tool["inputSchema"]["properties"]["source"]["enum"],
            json!(WINDOWS_AI_SOURCES)
        );
    }
    for (bin, cli) in [
        ("codex.cmd", "codex"),
        ("WCODEX.EXE", "wcodex"),
        (r"D:\Tools\Rcodex.PS1", "rcodex"),
        ("teamcodex.cmd", "teamcodex"),
        ("wcodex-new.ps1", "wcodex"),
    ] {
        let source = format!("{cli}@terra-windows");
        let a =
            ai::normalize(&json!({"argv":["ssh","terra-windows",bin,"exec","--json","request"]}))
                .unwrap();
        assert_eq!(a["source"], source);
        let b = ai::normalize(&json!({"host":"terra-windows","source":cli,"prompt":"request"}))
            .unwrap();
        assert_eq!(b["source"], source);
        let launch = Launch::windows(&source).unwrap();
        let command = launch.args.last().unwrap();
        assert!(command.contains(&format!("&& {cli}.cmd ")));
        assert_eq!(command.contains("--no-daemon"), cli != "wcodex");
        let delegated = ai::cli_request_on(
            "",
            &[bin.into(), "exec".into(), "request".into()],
            "rcodex@terra-windows",
        )
        .unwrap()
        .unwrap();
        assert_eq!(delegated["source"], source);
    }
    for bin in ["rcodex", "teamcodex", "wcodex-new", "unknowncodex"] {
        assert!(windows::qualified(bin, "").is_err());
        assert!(
            ai::cli_request("", &[bin.into(), "exec".into(), "request".into()])
                .unwrap()
                .is_none()
        );
    }
    for bad in [
        "rcodex@other",
        "unknowncodex@terra-windows",
        "rcodex&dir@terra-windows",
        "wcodex-new@terra-windows",
    ] {
        assert!(Launch::windows(bad).is_err());
    }
    assert!(ai::normalize(
        &json!({"argv":["ssh","terra-windows","teamcodex.cmd","exec","request"],"source":"wcodex"})
    )
    .is_err());
}

#[test]
fn windows_wrapper_commands_become_one_resumable_child_per_profile() {
    let (_tmp, mut c, owner) = fixture();
    let parent = c.s.rooms[&owner].clone();
    for (bin, cli) in [
        ("rcodex.cmd", "rcodex"),
        ("teamcodex.ps1", "teamcodex"),
        ("wcodex-new.ps1", "wcodex"),
    ] {
        let tid = uid();
        let source = format!("{cli}@terra-windows");
        let wrong = if cli == "wcodex" {
            "teamcodex"
        } else {
            "wcodex"
        };
        for admin in ["login status", "--version", "exec --help"] {
            assert!(!c.observe_command(
                &owner,
                "turn",
                &command(
                    "admin",
                    &format!("ssh terra-windows '{bin} {admin}'"),
                    &response(&tid, "decoy")
                ),
                None
            ));
        }
        let item = command(
            bin,
            &format!("win --host terra-windows --stdin <<'PS'\n{bin} exec --json first\nPS"),
            &response(&tid, "first answer"),
        );
        for _ in 0..2 {
            assert!(c.observe_command(&owner, "turn", &item, None));
        }
        let id = c.s.locate(&source, &tid).unwrap();
        assert_eq!(c.s.rooms[&id].turn_count, 1);
        let next = command(
            cli,
            &format!("ssh terra-windows '{cli}.cmd exec resume {tid} --json next'"),
            &response(&tid, "second answer"),
        );
        assert!(c.observe_command(&owner, "turn2", &next, None));
        assert_eq!(c.s.rooms[&id].turn_count, 2);
        assert_eq!(c.s.rooms[&id].last_answer, "second answer");
        assert!(c
            .s
            .locate(&format!("{wrong}@terra-windows"), &tid)
            .is_none());
        assert!(c
            .register(
                &parent,
                &json!({"source":wrong,"host":"terra-windows","session_id":tid}),
                "mismatch"
            )
            .is_err());
        let reg = c
            .register(
                &parent,
                &json!({"source":cli,"host":"terra-windows","session_id":tid}),
                "register",
            )
            .unwrap();
        assert_eq!(reg["terra_id"], id);
        let snap = c.action(&json!({"type":"snapshot","child":id})).unwrap();
        assert_eq!(snap["sources"], json!(AI_SOURCES));
        assert_eq!(
            snap["rooms"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["id"] == id)
                .unwrap()["observedResumable"],
            true
        );
        assert!(c
            .delegate(
                &parent,
                &json!({"terra_id":id,"source":wrong,"host":"terra-windows","prompt":"wrong"}),
                "p",
                "bad"
            )
            .is_err());
        let ok = c
            .delegate(
                &parent,
                &json!({"terra_id":id,"prompt":"continue"}),
                "p",
                "ok",
            )
            .unwrap();
        assert_eq!(ok["source"], source);
        assert_eq!(ok["provider"], cli);
        assert_eq!(ok["host"], "terra-windows");
        assert_eq!(ok["terra_id"], id);
    }
    assert_eq!(c.s.rooms.len(), 4);
    assert!(c.s.jobs.is_empty() && c.s.reports.is_empty());
    assert_eq!(c.s.outbox.len(), 3);
}

#[test]
fn terra_background_routes_windows_profiles_as_ai_without_running_the_shell_twice() {
    let (_tmp, mut c, parent) = fixture();
    for cli in WINDOWS_AI_SOURCES {
        let params = json!({"tool":"terra-background","arguments":{"title":"check","argv":["ssh","-T","terra-windows",format!("{cli}.cmd"),"exec","--json","check"]},"callId":cli});
        for i in 1..=2 {
            c.tool_call("codex", &parent, json!(i), &params, true);
        }
        let reply = c.store.call("codex", &parent, cli).unwrap();
        assert_eq!(reply["success"], true);
        let sent: V = serde_json::from_str(st(&reply["contentItems"][0], "text")).unwrap();
        assert_eq!(sent["type"], "ai");
        assert_eq!(sent["source"], format!("{cli}@terra-windows"));
        assert_eq!(sent["provider"], cli);
        assert!(sent["session_id"].is_null());
        assert_ne!(sent["task_id"], sent["terra_id"]);
    }
    assert_eq!(c.s.outbox.len(), WINDOWS_AI_SOURCES.len());
    assert!(c.s.jobs.is_empty() && c.pending.is_empty());
}

// Explicit opt-in. Use the production launchers, SSH transport and decoder.
// Compare account identifiers only in memory. Never print addresses or RPC data.
#[test]
#[ignore = "connects to the four configured terra-windows Codex profiles"]
fn live_windows_profile_audit_without_model_turns() {
    let (_tmp, mut c, _) = fixture();
    let (tx, rx) = mpsc::sync_channel(256);
    c.tx = tx;
    let mut identities = HashMap::<String, usize>::new();
    let mut logins = HashMap::new();
    for cli in WINDOWS_AI_SOURCES {
        let src = format!("{cli}@terra-windows");
        c.start(&src).unwrap();
        c.refresh_quota(&src);
    }
    let until = Instant::now() + Duration::from_secs(45);
    while !c.pending.is_empty() || !c.buffered.is_empty() {
        for (src, v) in std::mem::take(&mut c.buffered) {
            assert!(matches!(
                st(&v, "method"),
                "initialize"
                    | "initialized"
                    | "account/read"
                    | "model/list"
                    | "config/read"
                    | "account/rateLimits/read"
            ));
            assert!(c.links[&src].writer.try_send(v).is_ok());
        }
        if c.pending.is_empty() {
            break;
        }
        let Ok(Input::Wire(src, _, v)) =
            rx.recv_timeout(until.saturating_duration_since(Instant::now()))
        else {
            c.stop_all();
            panic!("Windows profile check disconnected or timed out")
        };
        if let Some(email) = v["result"]["account"]["email"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
        {
            let n = identities.len() + 1;
            let id = *identities.entry(email.trim().to_lowercase()).or_insert(n);
            logins.insert(src.clone(), id);
        }
        assert!(c.wire_message(&src, v).is_ok());
    }
    c.stop_all();
    let mut homes = HashSet::new();
    for cli in WINDOWS_AI_SOURCES {
        let src = format!("{cli}@terra-windows");
        let p = &c.profiles[&src];
        assert!(
            homes.insert(c.remote.roots[&src].to_lowercase()),
            "shared home: {cli}"
        );
        assert_eq!(p.login, "chatgpt", "{cli}");
        let used = p.weekly["used"].as_u64().expect("missing weekly usage");
        println!(
            "{cli} login #{} plan {} weekly remaining {}%",
            logins[&src],
            st(&p.weekly, "plan"),
            100 - used
        );
    }
    assert_eq!(logins.len(), WINDOWS_AI_SOURCES.len());
    println!(
        "{} independent homes, {} distinct logins, no model turns",
        homes.len(),
        identities.len()
    );
    assert!(c.s.outbox.is_empty() && c.s.jobs.is_empty() && c.s.rooms.len() == 1);
}
