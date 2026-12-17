//! Native WKWebView acceptance checks. Builds the same Tauri application with a disposable store.
//! cargo run --release --features tauri/custom-protocol --example native_e2e [-- --live]
#[path = "../src/application.rs"]
mod application;
#[path = "../src/tray.rs"]
mod tray;
use serde_json::{json, Value as V};
use std::{
    path::Path,
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, WebviewWindow};

fn evaluate(win: &WebviewWindow, code: &str) -> V {
    let (tx, rx) = mpsc::channel();
    let wrapped = format!("(()=>{{try{{return ({code})}}catch(e){{return String(e)}}}})()");
    win.eval_with_callback(wrapped, move |v| {
        let _ = tx.send(v);
    })
    .unwrap();
    let Ok(raw) = rx.recv_timeout(Duration::from_secs(4)) else {
        return V::Null;
    };
    serde_json::from_str(&raw).unwrap_or_else(|_| json!(raw))
}
fn wait(label: &str, seconds: u64, mut check: impl FnMut() -> bool) {
    let start = Instant::now();
    while !check() {
        assert!(
            start.elapsed() < Duration::from_secs(seconds),
            "timeout {label}"
        );
        thread::sleep(Duration::from_millis(160))
    }
    println!("PASS {label} ({:.2}s)", start.elapsed().as_secs_f32());
}
#[cfg(target_os = "macos")]
fn check_titlebar(w: &WebviewWindow) {
    use objc2_app_kit::{NSWindow, NSWindowButton};
    assert_eq!(evaluate(w,"!document.querySelector('.brand .wordmark,.brand .logo') && document.querySelector('.brand').textContent.trim()===''"),true);
    let single = evaluate(
        w,
        r#"(()=>{const row=document.querySelector('#roomSession'), buttons=[...row.querySelectorAll('button')]; return buttons.length===1 && buttons[0].innerText.includes('Session ID') && (!document.querySelector('#chatPane .thread.current') || buttons[0].dataset.id===document.querySelector('#chatPane .thread.current').dataset.room) && buttons.every(b=>b.dataset.id.length===36&&b.querySelector('code').getBoundingClientRect().width>=26) && row.getBoundingClientRect().right<document.querySelector('.room-id').getBoundingClientRect().right+2})()"#,
    );
    assert_eq!(
        single, true,
        "Only the unique Terra session ID should be visible"
    );
    let metrics = evaluate(
        w,
        r#"['.brand .icon-btn','#newChat','.open-left','.room-header'].map(s=>{const el=document.querySelector(s),r=el.getBoundingClientRect();return [r.left,r.top+r.height/2,getComputedStyle(el).visibility==='visible'?r.width:0,r.height]})"#,
    );
    let layout: Vec<[f64; 4]> = serde_json::from_value(metrics.clone()).unwrap();
    let expanded = layout[0][2] > 0.;
    let toggle = layout[if expanded { 0 } else { 2 }];
    let (tx, rx) = mpsc::channel();
    let win = w.clone();
    w.run_on_main_thread(move || {
        // SAFETY: Keep the Tauri window alive while inspecting its AppKit hierarchy on the main thread.
        let window = unsafe { &*win.ns_window().unwrap().cast::<NSWindow>() };
        let lights = [
            NSWindowButton::CloseButton,
            NSWindowButton::MiniaturizeButton,
            NSWindowButton::ZoomButton,
        ]
        .map(|kind| {
            let button = window.standardWindowButton(kind).unwrap();
            let rect = button.convertRect_toView(button.bounds(), None);
            let y = window.frame().size.height - rect.origin.y - rect.size.height * 0.5;
            [rect.origin.x, y, rect.size.width, rect.size.height]
        });
        let content = window.contentView().unwrap();
        // SAFETY: The window owns both views for the duration of this callback.
        let frame = unsafe { content.superview().unwrap() };
        let mut target = window.frame().origin;
        target.x = toggle[0] + toggle[2] * 0.5;
        target.y = window.frame().size.height - toggle[1];
        let lands = frame
            .hitTest(target)
            .is_some_and(|v| v.isDescendantOf(&content));
        tx.send((lights, lands)).unwrap();
    })
    .unwrap();
    let (lights, lands) = rx.recv_timeout(Duration::from_secs(5)).unwrap();
    println!("AppKit buttons {lights:?}, DOM {metrics}  [x,center-y,w,h], toggle hit={lands}");
    assert!(
        lands,
        "The native title bar intercepted the sidebar control"
    );
    assert!(toggle[2] >= 30.);
    for light in lights {
        assert!((light[1] - toggle[1]).abs() <= 1.);
    }
    let right = lights[2][0] + lights[2][2];
    assert!(toggle[0] >= right + 10.);
}
#[cfg(target_os = "macos")]
fn test_header_sizes(w: &WebviewWindow) {
    let size = w
        .inner_size()
        .unwrap()
        .to_logical::<f64>(w.scale_factor().unwrap());
    let resize = |width: f64, height: f64| {
        w.set_size(tauri::LogicalSize::new(width, height)).unwrap();
        wait("WebKit resize", 6, || {
            evaluate(
                w,
                &format!("Math.abs(innerWidth-{width})<2 && Math.abs(innerHeight-{height})<2"),
            ) == true
        });
        // WKWebView suspends animation callbacks when covered by another app.
        // Sample the actual layout on separate AppKit event-loop iterations.
        let mut previous = V::Null;
        wait("stable WebKit header layout", 8, || {
            let sample = evaluate(
                w,
                r#"['.room-header','.room-id','#roomSession','.brand .icon-btn','.open-left'].map(q=>{const r=document.querySelector(q).getBoundingClientRect();return [r.x,r.y,r.width,r.height]})"#,
            );
            let stable = sample.is_array()
                && sample == previous
                && sample[0][2].as_f64().is_some_and(|v| v > 250.);
            previous = sample;
            stable
        });
        check_titlebar(w);
    };
    check_titlebar(w);
    let old = evaluate(
        w,
        "document.querySelector('#app').classList.contains('left-closed')",
    );
    evaluate(
        w,
        "document.querySelector('#app').classList.add('left-closed')",
    );
    check_titlebar(w);
    evaluate(
        w,
        "document.querySelector('#app').classList.remove('left-closed')",
    );
    resize(1090., 695.);
    resize(740., 590.);
    resize(size.width, size.height);
    if old == true {
        evaluate(
            w,
            "document.querySelector('#app').classList.add('left-closed')",
        );
    }
    println!("PASS AppKit alignment, uncluttered title bar and sidebar hit testing");
}
fn verify(h: &AppHandle, root: &Path, live: bool) {
    wait("Tauri setup and event loop", 15, || {
        h.get_webview_window("main").is_some() && h.try_state::<terra::Service>().is_some()
    });
    let w = h.get_webview_window("main").unwrap();
    let service = h.state::<terra::Service>();
    let snapshot = || service.call(json!({"type":"snapshot"})).unwrap();
    if root.join(".terra-test").is_file() {
        wait("regular view excludes the developer catalogue", 15, || {
            evaluate(
                &w,
                r#"!!document.querySelector('#roomTitle')?.textContent && !document.querySelector('.recordings,#recordsToggle') && !document.body.innerText.includes('预览包联合验收')"#,
            ) == true
        });
        let ordinary = snapshot()["selected"].clone();
        assert!(snapshot()["rooms"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["sessionKind"] == "chat"));
        w.eval(r#"document.body.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,metaKey:true,altKey:true,shiftKey:true,code:'KeyD'}))"#).unwrap();
        wait("resumable debug sessions in WKWebView", 15, || {
            evaluate(
                &w,
                r#"!!document.querySelector('.recordings .thread.current') && !document.querySelector('.composer').hidden && !document.querySelector('#message').disabled"#,
            ) == true
        });
        let id = snapshot()["rooms"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["title"] == "预览包联合验收")
            .unwrap()["id"]
            .clone();
        service.call(json!({"type":"select","room":id})).unwrap();
        wait("developer selection", 6, || {
            evaluate(
                &w,
                "document.querySelector('#roomTitle').textContent==='预览包联合验收'",
            ) == true
        });
        wait(
            "native archive expands upward from the sidebar footer",
            5,
            || {
                evaluate(
                    &w,
                    r#"(()=>{const b=s=>document.querySelector(s).getBoundingClientRect();return !!document.querySelector('.recordings .current') && b('#recordList').bottom<=b('#recordsToggle').top+1 && Math.abs(b('.recordings').bottom-b('#chatPane').bottom)<1 && b('#conversations').height>90})()"#,
                ) == true
            },
        );
        #[cfg(target_os = "macos")]
        test_header_sizes(&w);
        let labels = evaluate(
            &w,
            r#"[...document.querySelectorAll('.board-group .group-toggle b')].map(b=>b.textContent)"#,
        );
        assert_eq!(labels, json!(["Monitor", "Terra Subagent", "Loop"]));
        let counts = evaluate(
            &w,
            r#"[...document.querySelectorAll('.board-group .board-count')].map(b=>b.textContent)"#,
        );
        assert_eq!(counts, json!(["2", "2", "0"]));
        println!("PASS native single Session ID and three scoped sections");
        w.eval("document.querySelector('#timeline [data-act=receipt]').click()")
            .unwrap();
        wait("copyable dispatch receipt", 6, || {
            evaluate(
                &w,
                "document.querySelector('.receipt-panel code')?.textContent.length===36",
            ) == true
        });
        w.eval("document.querySelector('#tasks .ai-row .review-link').click()")
            .unwrap();
        wait("two nested children and three rounds", 10, || {
            evaluate(&w,"document.querySelectorAll('#agentList button').length===2 && document.querySelectorAll('#childFeed .turn-title').length===3 && !!document.querySelector('#childInput:enabled')")==true
        });
        let times = evaluate(
            &w,
            r#"['#timeline','#childFeed'].every(selector=>{
          const rows=[...document.querySelectorAll(selector+' .post')];
          return rows.length>0&&rows.every(row=>{
            const stamp=row.querySelector('.post-meta .stamp');
            if(!stamp||row.querySelector('.bubble .stamp'))return false;
            const b=row.querySelector('.bubble').getBoundingClientRect(),t=stamp.getBoundingClientRect();
            return t.top>b.bottom && t.top-b.bottom<10 && (row.classList.contains('out')?!!stamp.querySelector('.icon')&&Math.abs(t.right-b.right)<10:Math.abs(t.left-b.left)<10)
          });
        })"#,
        );
        assert_eq!(
            times, true,
            "Each message timestamp belongs below its bubble"
        );
        println!("PASS timestamps below main and child bubbles with outgoing checkmarks");
        assert_eq!(evaluate(&w, "document.querySelector('#childViews [aria-pressed=true]')?.textContent==='关键事件' && !document.querySelector('#childFeed [data-act=output]')"),true);
        w.eval("document.querySelector('#childViews [data-id=all]').click()")
            .unwrap();
        wait(
            "native switch from key events to full transcript",
            6,
            || {
                evaluate(
                    &w,
                    "!!document.querySelector('#childFeed [data-act=output]')",
                ) == true
            },
        );
        w.eval("document.querySelector('#childFeed [data-act=output]').click()")
            .unwrap();
        wait(
            "child shell output expands inside the transcript",
            10,
            || {
                evaluate(&w,"document.querySelector('#childFeed .run-detail')?.textContent.includes('cat manifest.json')")==true
            },
        );
        w.eval("document.querySelector('#dialog').close();document.querySelector('#tasks [data-act=monitor]').click()").unwrap();
        wait("monitor record from SQLite", 10, || {
            evaluate(
                &w,
                "document.querySelector('.monitor-history pre')?.textContent.includes('ERR-')",
            ) == true
        });
        w.eval("document.querySelector('#dialog').close()").unwrap();
        let mut seen = std::collections::HashSet::new();
        for name in ["会话隔离 A", "会话隔离 B", "预览包联合验收"] {
            w.eval(format!(r#"[...document.querySelectorAll('.recordings .thread-main')].find(b=>b.title==='{name}').click()"#)).unwrap();
            wait("native session-scoped task header", 8, || {
                evaluate(
                    &w,
                    &format!(r#"document.querySelector('#boardRoom').textContent==='{name}'"#),
                ) == true
            });
            let current = snapshot();
            if name.starts_with("会话隔离") {
                let jobs = current["jobs"].as_array().unwrap();
                assert_eq!(jobs.len(), 1);
                assert_eq!(jobs[0]["room"], current["selected"]);
                assert!(seen.insert(jobs[0]["id"].as_str().unwrap().to_owned()));
                assert_eq!(current["monitors"], json!([]));
                assert_eq!(current["timers"], json!([]));
                assert_eq!(evaluate(&w, "document.querySelectorAll('#tasks .review-link').length===1 && !document.querySelector('#tasks .monitor-row, #tasks .ai-row')"),true);
            }
        }
        assert_eq!(seen.len(), 2);
        println!("PASS separate same-name task boards in WKWebView");
        wait("native defaults and editable main composer", 15, || {
            let s = snapshot();
            let name = s["profiles"]["codex"]["defaults"]["model"]
                .as_str()
                .unwrap_or_default();
            !name.is_empty()
                && evaluate(
                    &w,
                    &format!(
                        r#"document.querySelector('#model').textContent.includes({}) && !document.querySelector('.composer').hidden"#,
                        json!(name)
                    ),
                ) == true
        });
        assert_eq!(
            snapshot()["rooms"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|r| r["continued"] == true)
                .count(),
            0
        );
        println!("PASS reopening a previous conversation did not enqueue any old work");
        w.eval("document.querySelector('#recordsToggle').click()")
            .unwrap();
        wait("exiting debug restores the regular board", 6, || {
            snapshot()["selected"] == ordinary
                && evaluate(&w, "!document.querySelector('.recordings')") == true
        });
        w.eval(r#"document.body.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,metaKey:true,altKey:true,shiftKey:true,code:'KeyD'}))"#).unwrap();
        wait("reopen developer list", 8, || {
            evaluate(&w, "Boolean(document.querySelector('.recordings'))") == true
        });
        w.close().unwrap();
        wait("red close resets the developer list", 8, || {
            !w.is_visible().unwrap() && snapshot()["debugOpen"] == false
        });
        tray::show_main(h);
        wait("reopen in daily view", 8, || {
            w.is_visible().unwrap()
                && snapshot()["selected"] == ordinary
                && evaluate(&w, "!document.querySelector('.recordings')") == true
        });
        println!("PASS red close and menu bar reopen return to daily chats");
        tray::menu_action(h, "terra.quit");
        return;
    }
    wait("native DOM + real App Server model list", 30, || {
        evaluate(
            &w,
            "Boolean(document.querySelector('#model')?.textContent?.includes('gpt-'))",
        ) == true
    });
    println!(
        "Native model {:?}",
        evaluate(&w, "document.querySelector('#model').textContent")
    );
    #[cfg(target_os = "macos")]
    test_header_sizes(&w);
    assert!(h.tray_by_id("terra.tray").is_some());
    let p = root.join("work");
    std::fs::create_dir_all(&p).unwrap();
    let params = json!({"live":live,"dir":p});
    w.eval(format!(
        "window.testOptions={params};{}",
        include_str!("../tests_support/native.js")
    ))
    .unwrap();
    wait("model/effort/Fast, two profiles, composer", 40, || {
        let val = evaluate(&w, "window.testState||''");
        assert!(!val.as_str().unwrap_or("").starts_with("ERROR"), "UI {val}");
        val == "configured"
    });
    let snap = snapshot();
    let room = snap["selected"].as_str().unwrap().to_string();
    let find = |v: &V| {
        v["rooms"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == room)
            .unwrap()
            .clone()
    };
    println!("Settings from Rust {:?}", find(&snap)["settings"]);
    assert_eq!(find(&snap)["settings"]["fast"], true);
    assert_eq!(find(&snap)["settings"]["effort"], "low");
    if live {
        w.eval("window.runDelivery()").unwrap();
        wait(
            "real chat dispatched 10s background job via Tauri IPC",
            80,
            || {
                let s = snapshot();
                assert_ne!(
                    find(&s)["state"],
                    "failed",
                    "{:?}",
                    s["messages"].as_array().unwrap().last()
                );
                s["jobs"].as_array().unwrap().len() == 1
            },
        );
    }
    w.close().unwrap();
    wait(
        "red close hides only window and keeps menu bar icon",
        12,
        || {
            !w.is_visible().unwrap()
                && h.webview_windows().len() == 1
                && h.tray_by_id("terra.tray").is_some()
        },
    );
    assert!(h
        .tray_by_id("terra.tray")
        .unwrap()
        .rect()
        .unwrap()
        .is_some());
    if live {
        wait(
            "job finishes while hidden and same chat receives random result",
            100,
            || {
                let s = snapshot();
                let data = s["messages"].as_array().unwrap();
                let Some(ev) = data
                    .iter()
                    .find(|m| m["kind"] == "done" && m["status"] == "read")
                else {
                    return false;
                };
                assert_eq!(ev["notification"]["notification_id"], ev["id"]);
                assert_eq!(ev["notification"]["dispatch_id"], ev["link"]);
                let token = ev["detail"].as_str().unwrap().trim();
                assert_eq!(token.len(), 36);
                data.iter().any(|m| {
                    m["role"] == "ai"
                        && m["text"]
                            .as_str()
                            .is_some_and(|s| s.to_uppercase().contains(token))
                }) && find(&s)["state"] == "done"
            },
        )
    }
    tray::menu_action(h, "terra.show");
    wait("restore main window from menu bar command", 12, || {
        w.is_visible().unwrap() && h.webview_windows().len() == 1
    });
    assert_eq!(snapshot()["selected"], room);
    if live {
        wait(
            "WebKit shows actual reply, double ticks and system event",
            12,
            || {
                evaluate(&w,"!!document.querySelector('#timeline .in .bubble')&&!!document.querySelector('.out .stamp .icon')&&!!document.querySelector('#timeline .event .success')")==true
            },
        );
    }
    w.close().unwrap();
    wait(
        "window can be closed twice without opening any new window",
        10,
        || !w.is_visible().unwrap() && h.webview_windows().len() == 1,
    );
    println!("PASS requesting explicit menu bar exit");
    tray::menu_action(h, "terra.quit");
}
fn main() {
    let live = std::env::args().any(|s| s == "--live");
    let root = if let Ok(dir) = std::env::var("TERRA_ACCEPTANCE_REPLAY") {
        let p = std::path::PathBuf::from(dir);
        assert!(
            !live && p.join(".terra-test").is_file(),
            "Only replay a disposable archive"
        );
        p
    } else {
        let dir = std::env::temp_dir().join(format!("terra-native-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        dir
    };
    println!("Test directory {}", root.display());
    let app = application::build(Some(root.join("state")));
    let h = app.handle().clone();
    thread::spawn(move || {
        verify(&h, &root, live);
        thread::sleep(Duration::from_secs(12));
        panic!("exit did not terminate the app")
    });
    application::run(app);
}
