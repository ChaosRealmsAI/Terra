//! Test-only Tauri driver for the relay panel and a named test conversation
//! in a disposable profile. Keep short-lived pairing values off logs.
#[path = "../src/application.rs"]
mod application;
#[path = "../src/tray.rs"]
mod tray;
use std::{io::BufRead, path::PathBuf, sync::mpsc, thread, time::Duration};
use tauri::{Manager, WebviewWindow};

fn eval(window: &WebviewWindow, body: &str) -> String {
    let (tx, rx) = mpsc::channel();
    let script = format!("(()=>{{const el=n=>document.getElementById('relay-'+n); if(!el('open'))return null; {body} }})()");
    window
        .eval_with_callback(script, move |raw| {
            let _ = tx.send(raw);
        })
        .unwrap();
    rx.recv_timeout(Duration::from_secs(5))
        .unwrap_or_else(|_| "null".into())
}

fn main() {
    let root = PathBuf::from(
        std::env::var_os("TERRA_RELAY_TEST_DIR").expect("temporary test store required"),
    )
    .canonicalize()
    .unwrap();
    assert!(
        root.starts_with(std::env::temp_dir().canonicalize().unwrap())
            && root.join(".terra-test").is_file()
            && root.join("relay.env").is_file()
    );
    let app = application::build(Some(root));
    let handle = app.handle().clone();
    thread::spawn(move || {
        let win = (0..200)
            .find_map(|_| {
                let window = handle.get_webview_window("main");
                if window.is_none() {
                    thread::sleep(Duration::from_millis(50));
                }
                window
            })
            .expect("main window did not open");
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            let cmd = match line.as_str() {
                "inspect" => r#"return {phase:el('open').dataset.phase, saved:!el('profile').hidden, tip:el('tip').innerText, code:el('code').innerText, caption:el('caption-status').innerText, messages:[...el('history').querySelectorAll('div')].map(d=>[d.className,d.querySelector('p').textContent,d.querySelector('small').textContent])}"#,
                "settings" => "el('open').click(); return el('panel').open",
                "invite" => "if (el('profile').hidden) return false; el('create').click();return true",
                "cancel" => "el('cancel').click();return true",
                "approve" => "if(el('check').hidden)return false;el('check').click();return true",
                "inbox" => "el('inbox').click();return !el('conversation').hidden",
                "hide" => "el('close').click();return !el('panel').open",
                "send" => "el('input').value='电脑收到，云端双向测试通过。';el('input').dispatchEvent(new Event('input'));el('send').click();return true",
                "send-again" => "el('input').value='重连后的消息也收到了。';el('input').dispatchEvent(new Event('input'));el('send').click();return true",
                "probe" => "el('probe').click();return true",
                "sync-medium" | "sync-message" => {
                    let operation = if line == "sync-medium" {
                        "await call('settings',{room:r.id,settings:{...r.settings,effort:'medium',fast:false}})"
                    } else {
                        "await call('send',{room:r.id,text:'Reply only MACOK without tools',files:[]})"
                    };
                    let script = format!(r#"
                      window.terraQASync='pending';
                      (async()=>{{
                        const call=(type,fields={{}})=>window.__TAURI__.core.invoke('dispatch',{{action:{{type,...fields}}}});
                        const s=await call('snapshot',{{compact:true}});
                        const r=s.rooms.find(v=>!v.parent&&v.title.startsWith('Reply only TERRAOK'));
                        if(!r || r.active) throw Error();
                        await call('select',{{room:r.id}});
                        {operation};
                        window.terraQASync='ok';
                      }})().catch(()=>window.terraQASync='error');
                      return true;
                    "#);
                    println!("RELAY_TEST {}",eval(&win,&script));
                    continue;
                }
                "sync-result" => "return window.terraQASync || 'idle'",
                "exit" => break,
                _ => "return false",
            };
            println!("RELAY_TEST {}", eval(&win, cmd));
        }
        handle.exit(0);
    });
    application::run(app);
}
