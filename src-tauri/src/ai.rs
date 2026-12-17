//! One entry point for explicit AI calls and AI invocations recognized in
//! background commands. Recognition never spawns a shell or sends stdin itself.
use crate::specs::needed;
use crate::*;
use std::path::Path;

pub const SOURCES: [&str; 2] = ["codex", "wcodex"];

pub(crate) fn is_codex_source(source: &str) -> bool {
    SOURCES.contains(&source) || windows::route(source).is_some()
}

// Each adapter maps a known executable to a normalized prompt or resume request.
// Ordinary commands remain in Monitor, including CLI maintenance and login commands.
#[cfg(test)]
pub(crate) fn cli_request(title: &str, argv: &[String]) -> Res<Option<V>> {
    cli_request_on(title, argv, "")
}
pub(crate) fn cli_request_on(title: &str, argv: &[String], owner: &str) -> Res<Option<V>> {
    if argv.is_empty() {
        return Err("命令不能为空".into());
    }
    let Some(invocation) = crate::invocation::parse_on(argv, owner)? else {
        return Ok(None);
    };
    let source = invocation.source();
    if !is_codex_source(&source) {
        return Ok(None);
    }
    let args = invocation.args;
    if args.get(1).is_none_or(|arg| {
        matches!(
            arg.as_str(),
            "--version"
                | "-V"
                | "--help"
                | "-h"
                | "help"
                | "login"
                | "logout"
                | "mcp"
                | "mcp-server"
                | "app-server"
                | "completion"
                | "sandbox"
                | "debug"
                | "features"
                | "cloud"
                | "apply"
                | "review"
                | "config"
                | "doctor"
                | "proxy"
                | "app"
        )
    }) {
        return Ok(None);
    }
    let mut a = json!({"title":title,"source":source});
    if !invocation.cwd.is_empty() {
        a["cwd"] = json!(invocation.cwd);
    }
    let mut i = 1;
    let mut message = Vec::new();
    let mut resume = false;
    while i < args.len() {
        let v = &args[i];
        i += 1;
        let arg = |idx: usize| args.get(idx).ok_or_else(|| format!("缺少 {v} 的值"));
        match v.as_str() {
            "exec" | "e" | "--json" | "--skip-git-repo-check" | "--no-daemon" | "--no-color"
                if message.is_empty() => {}
            "--help" | "-h" | "--version" | "-V" if message.is_empty() => return Ok(None),
            "resume" if message.is_empty() && !resume && a["session_id"].is_null() => {
                resume = true;
            }
            "--last" if resume => return Err("请用完整 ID 指定要继续的子会话".into()),
            "--dangerously-bypass-approvals-and-sandbox" if message.is_empty() => {}
            "-m" | "--model" => {
                a["model"] = json!(arg(i)?);
                i += 1
            }
            _ if v.starts_with("--cd=") => a["cwd"] = json!(&v[5..]),
            "-C" | "--cd" => {
                a["cwd"] = json!(arg(i)?);
                i += 1
            }
            "--color" => {
                let _ = arg(i)?;
                i += 1
            }
            "-c" | "--config" => {
                let setting = arg(i)?;
                i += 1;
                let (key, value) = setting.split_once('=').ok_or("参数格式不正确")?;
                let value = value.trim_matches(['"', '\'']);
                match key {
                    "model_reasoning_effort" => a["effort"] = json!(value),
                    "service_tier" => a["fast"] = json!(matches!(value, "priority" | "fast")),
                    "model" => a["model"] = json!(value),
                    _ => return Err(format!("不能改写配置 {key}，请使用 terra-subagent")),
                }
            }
            "--" => {
                message.extend_from_slice(&args[i..]);
                break;
            }
            _ if v.starts_with("--model=") => a["model"] = json!(&v[8..]),
            _ if v.starts_with('-')
                || matches!(v.as_str(), ";" | "&&" | "||" | "|" | ">" | "<") =>
            {
                return Err(format!("不支持 {v}，请使用 terra-subagent"))
            }
            _ if resume => {
                a["session_id"] = json!(v);
                resume = false;
            }
            _ => message.push(v.to_owned()),
        }
    }
    if resume {
        return Err("请指定要继续的子会话 ID".into());
    }
    a["prompt"] = json!(message.join(" "));
    needed(&a, "prompt")?;
    Ok(Some(a))
}

impl Core {
    pub(crate) fn delegate(&mut self, owner: &Room, request: &V, turn: &str, call: &str) -> Res<V> {
        let parsed = if windows::route(&owner.source).is_some() {
            normalize_on(request, &owner.source)?
        } else {
            normalize(request)?
        };
        let a = &parsed;
        let prompt = needed(a, "prompt")?;
        if prompt.len() > 2 * 1024 * 1024 {
            return Err("调度提示词过长".into());
        }
        let followup =
            !st(a, "terra_id").trim().is_empty() || !st(a, "session_id").trim().is_empty();
        let settings = Settings::read(a)?;
        let mut child = if followup {
            let sid = self
                .s
                .resolve_child(&owner.id, a)
                .ok_or("找不到唯一匹配的子会话，请使用当前会话下的 Terra ID")?;
            let mut existing = self.s.room(&sid)?.clone();
            if existing.provider_managed() {
                return Err(format!(
                    "这是原生子代理，请用本机原生续聊工具向 {} 追加任务，不要重复派发。",
                    existing.agent_path
                ));
            }
            if existing.external {
                if existing.cli_observed && !is_codex_source(&existing.source) {
                    return Err("此 CLI 请通过原命令的续聊参数继续，不能切换到 Codex".into());
                }
                if existing.thread.is_empty()
                    || existing.watch && !existing.watch_initialized
                    || !matches!(existing.state.as_str(), "done" | "failed" | "interrupted")
                {
                    return Err("外部会话尚在运行或定位中，完成后才能接管续聊".into());
                }
                existing.external = false;
                existing.watch = false;
            }
            if !st(a, "source").is_empty() && st(a, "source") != existing.source {
                return Err("续聊不能更换账号".into());
            }
            if !settings.model.is_empty() {
                existing.settings.model = settings.model
            }
            if !settings.effort.is_empty() {
                existing.settings.effort = settings.effort
            }
            if settings.fast.is_some() {
                existing.settings.fast = settings.fast
            }
            existing
        } else {
            let mut src = a["source"].as_str().unwrap_or(&owner.source).to_string();
            if let Some((_, host)) = windows::route(&owner.source) {
                if let Some(cli) = windows::provider(&src) {
                    src = format!("{cli}@{host}")
                }
            }
            let cwd = if let Some((_, host)) = windows::route(&src) {
                let parent = windows::route(&owner.source)
                    .filter(|(_, h)| *h == host)
                    .map(|_| owner.cwd.as_str());
                windows::cwd(st(a, "cwd"), parent)?
            } else {
                valid_source(&src)?;
                working_dir(st(a, "cwd"), Path::new(&owner.cwd))?
            };
            let mut child = Room::new(&src, &cwd, settings);
            child.title = brief(needed(a, "title")?, 72);
            child.parent = owner.id.clone();
            child.session_kind = owner.session_kind;
            child
        };
        child.request_id = call.into();
        child.active_parent_turn = turn.into();
        let id = child.id.clone();
        let title = child.title.clone();
        let source = child.source.clone();
        self.s.rooms.insert(id.clone(), child);
        let dispatch_id = self.queue(&id, prompt, vec![], "dispatch", turn)?;
        let mut event = Message::event(
            &owner.id,
            "dispatch",
            format!(
                "{} · {title}",
                if !followup {
                    "已派发 AI"
                } else {
                    "已追加指令"
                }
            ),
        );
        event.detail = format!("{source} · {prompt}");
        event.link = id.clone();
        event.dispatch_id = dispatch_id.clone();
        self.put(&event);
        self.touch(&owner.id);
        Ok(self.s.room(&id)?.with_ids(json!({
            "dispatch_id":dispatch_id,"task_id":dispatch_id,"owner_terra_id":owner.id,
            "type":"ai","source":source,"status":"dispatched",
            "delivery":"Completion will arrive automatically. Reuse terra_id for this child. session_id is assigned by the AI and may be null on first dispatch."
        })))
    }
}

// Do not reinterpret a natural-language prompt as a command. Shell words are
// tokenized only in the explicit command field. Only known AI CLIs are accepted.
pub(crate) fn normalize(input: &V) -> Res<V> {
    normalize_on(input, "")
}
fn normalize_on(input: &V, owner: &str) -> Res<V> {
    for key in ["terra_id", "session_id"] {
        if !input[key].is_null() && input[key].as_str().is_none_or(|v| v.trim().is_empty()) {
            return Err(format!("{key} 无效，首次调用请省略这个参数"));
        }
    }
    let prompt = !st(input, "prompt").trim().is_empty();
    let command = !st(input, "command").trim().is_empty();
    let argv = !input["argv"].is_null();
    if usize::from(prompt) + usize::from(command) + usize::from(argv) != 1 {
        return Err("请提供 prompt、argv、command 中的一种".into());
    }
    let mut args = if prompt {
        input.clone()
    } else {
        let tokens: Vec<String> = if argv {
            serde_json::from_value(input["argv"].clone()).map_err(|_| "argv 应为命令参数数组")?
        } else {
            crate::invocation::tokens(st(input, "command"), false)?
        };
        let mut parsed = cli_request_on(st(input, "title"), &tokens, owner)?
            .ok_or("未识别 AI 调用，请使用已配置的 Codex 对话命令")?;
        for key in [
            "source",
            "terra_id",
            "session_id",
            "model",
            "effort",
            "fast",
            "cwd",
        ] {
            let value = &input[key];
            if value.is_null() || value.as_str() == Some("") {
                continue;
            }
            if key == "source"
                && windows::route(st(&parsed, "source"))
                    .is_some_and(|(cli, _)| value.as_str().and_then(windows::provider) == Some(cli))
            {
                continue;
            }
            if !parsed[key].is_null() && parsed[key] != *value {
                return Err(format!("AI 调用参数 {key} 不一致"));
            }
            parsed[key] = value.clone();
        }
        parsed
    };
    if !input["host"].is_null() {
        let host = needed(input, "host")?;
        args["source"] = json!(windows::qualified(needed(&args, "source")?, host)?);
    }
    if st(&args, "title").trim().is_empty() {
        args["title"] = json!(brief(
            needed(&args, "prompt")?.lines().next().unwrap_or("AI 任务"),
            42
        ));
    }
    Ok(args)
}
