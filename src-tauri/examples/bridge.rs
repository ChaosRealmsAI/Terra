//! JSON-lines adapter for integration tests. Never compiled into the .app.
use serde_json::{json, Value};
use std::{
    io::{self, BufRead},
    path::PathBuf,
};
use terra::{Launch, Service};

fn main() {
    let base = PathBuf::from(
        std::env::args_os()
            .nth(1)
            .expect("provide a disposable test directory"),
    );
    assert!(
        base.join(".terra-test").is_file(),
        "refusing a non-test directory"
    );
    let mut launches: std::collections::HashMap<_, _> = terra::AI_SOURCES
        .into_iter()
        .map(|src| {
            let mut cmd = Launch::desktop(src);
            if let Ok(path) = std::env::var("TERRA_TEST_CLI") {
                cmd.exe = path.into();
                cmd.args = vec![src.into()];
                cmd.cwd = base.clone();
            }
            (src.to_string(), cmd)
        })
        .collect();
    if let Ok(path) = std::env::var("TERRA_TEST_CLI") {
        for cli in terra::WINDOWS_AI_SOURCES {
            let source = format!("{cli}@terra-windows");
            let mut cmd = Launch::windows(&source).unwrap();
            cmd.exe = path.clone().into();
            cmd.args.insert(0, source.clone());
            cmd.cwd = base.clone();
            launches.insert(source, cmd);
        }
    }
    let service = Service::open(base.join("state"), launches, |v| {
        println!("{}", json!({"event":v}))
    })
    .unwrap();
    for line in io::stdin().lock().lines().map_while(Result::ok) {
        let msg: Value = serde_json::from_str(&line).unwrap();
        let reply = match service.call(msg["action"].clone()) {
            Ok(value) => json!({"id":msg["id"],"result":value}),
            Err(err) => json!({"id":msg["id"],"error":err}),
        };
        println!("{reply}");
    }
    service.close();
}
