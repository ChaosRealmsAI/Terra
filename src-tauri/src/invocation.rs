//! Recognize a single program, not text that merely mentions an AI product.
//! Wrappers are unwrapped for classification; their arguments are never evaluated.
use crate::*;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Invocation {
    pub cli: String,
    pub host: String,
    pub args: Vec<String>,
    pub cwd: String,
}
impl Invocation {
    pub fn source(&self) -> String {
        if self.host.is_empty() {
            self.cli.clone()
        } else {
            format!("{}@{}", self.cli, self.host)
        }
    }
}

fn executable(s: &str) -> String {
    let f = s
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    for suffix in [".cmd", ".ps1", ".exe", ".bat"] {
        if let Some(b) = f.strip_suffix(suffix) {
            return b.to_string();
        }
    }
    f
}

// Handle the Windows skill's common, quoted stdin form without evaluating a
// script. Only a single literal command and an optional directory are accepted.
fn win_stdin(s: &str) -> Option<Vec<String>> {
    let (head, body) = s.split_once('\n')?;
    let (prefix, end) = head.split_once("<<")?;
    let end = end.trim().strip_prefix('\'')?.strip_suffix('\'')?;
    if end.is_empty() || !end.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return None;
    }
    let mut call = shell_words::split(prefix).ok()?;
    if executable(call.first()?) != "win" || call.last()? != "--stdin" {
        return None;
    }
    let (program, terminator) = body.trim_end().rsplit_once('\n')?;
    if terminator != end {
        return None;
    }
    let lines: Vec<_> = program
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .collect();
    let cmd = match lines.as_slice() {
        [one] => one.to_string(),
        [dir, one] if directory_prefix(dir) => format!("{} ; {one}", dir.trim_end_matches(';')),
        _ => return None,
    };
    call.pop();
    call.extend(["-c".into(), cmd]);
    Some(call)
}
fn directory_prefix(s: &str) -> bool {
    let mut words = s.split_whitespace();
    let Some(mut name) = words.next() else {
        return false;
    };
    if executable(name) == "cmd" {
        for arg in words.by_ref() {
            if arg.eq_ignore_ascii_case("/c") {
                break;
            }
            if !matches!(arg.to_ascii_lowercase().as_str(), "/d" | "/s" | "/q") {
                return false;
            }
        }
        let Some(next) = words.next() else {
            return false;
        };
        name = next;
    }
    name.eq_ignore_ascii_case("cd") || name.eq_ignore_ascii_case("set-location")
}
// shell_words tokenizes words, not shell programs. Reject unquoted pipelines,
// substitutions and command chains even when the operator touches another word.
fn simple_line(s: &str, win: bool) -> bool {
    let mut quote = None;
    let mut it = s.char_indices().peekable();
    let mut prefix = false;
    while let Some((i, ch)) = it.next() {
        if ch == '\\' && quote != Some('\'') && !win {
            it.next();
            continue;
        }
        if matches!(ch, '\'' | '"') {
            if quote == Some(ch) {
                quote = None
            } else if quote.is_none() {
                quote = Some(ch)
            }
            continue;
        }
        if quote == Some('\'') {
            continue;
        }
        if ch == '`' || ch == '$' && it.peek().is_some_and(|(_, c)| *c == '(') {
            return false;
        }
        if quote.is_some() {
            continue;
        }
        if !matches!(ch, '\n' | '\r' | ';' | '&' | '|' | '<' | '>') {
            continue;
        }
        if win && ch == '&' && (i == 0 || s[..i].trim_end().ends_with(';')) {
            continue;
        }
        if win && !prefix && matches!(ch, ';' | '&') && directory_prefix(&s[..i]) {
            if ch == '&' && !matches!(it.next(), Some((_, '&'))) {
                return false;
            }
            prefix = true;
            continue;
        }
        return false;
    }
    quote.is_none()
}

pub fn tokens(s: &str, windows: bool) -> Res<Vec<String>> {
    let s = s.trim();
    if !windows && s.contains("<<") {
        if let Some(args) = win_stdin(s) {
            return Ok(args);
        }
    }
    if !simple_line(s, windows) {
        return Err("仅支持单独调用一个 AI 命令".into());
    }
    // A drive path uses literal backslashes, unlike a POSIX escape sequence.
    let mut safe = String::new();
    if windows || s.contains(":\\") {
        let mut quote = None;
        let mut it = s.chars().peekable();
        while let Some(ch) = it.next() {
            if ch == '\\' && quote.is_none() && !matches!(it.peek(), Some('"' | '\'' | ' ')) {
                safe.push(ch)
            }
            if matches!(ch, '"' | '\'') {
                if quote == Some(ch) {
                    quote = None
                } else if quote.is_none() {
                    quote = Some(ch)
                }
            }
            safe.push(ch);
        }
    }
    shell_words::split(if safe.is_empty() { s } else { &safe })
        .map_err(|_| "AI 调用命令的引号不完整".into())
}
fn flatten(args: &[String], win: bool) -> Res<Vec<String>> {
    if let [line] = args {
        tokens(line, win)
    } else {
        Ok(args.to_vec())
    }
}

fn ssh_prefix(a: &[String]) -> Option<usize> {
    let mut i = 1;
    while let Some(v) = a.get(i) {
        match v.as_str() {
            "-T" | "-q" | "-n" | "-x" | "-a" | "-4" | "-6" => i += 1,
            option if option.starts_with("-o") => {
                let flag = if option == "-o" {
                    i += 1;
                    a.get(i)?.to_ascii_lowercase()
                } else {
                    option[2..].to_ascii_lowercase()
                };
                if ![
                    "batchmode=yes",
                    "stricthostkeychecking=yes",
                    "clearallforwardings=yes",
                    "forwardagent=no",
                ]
                .contains(&flag.as_str())
                    && ![
                        "connecttimeout=",
                        "serveraliveinterval=",
                        "serveralivecountmax=",
                    ]
                    .iter()
                    .any(|p| {
                        flag.strip_prefix(p)
                            .is_some_and(|v| v.parse::<u32>().is_ok())
                    })
                {
                    return None;
                }
                i += 1;
            }
            "--" => return Some(i + 1),
            _ if v.starts_with('-') => return None,
            _ => return Some(i),
        }
    }
    None
}

pub(crate) fn parse_on(argv: &[String], owner: &str) -> Res<Option<Invocation>> {
    let mut args = argv.to_vec();
    let mut host = windows::route(owner)
        .map(|(_, host)| host.to_owned())
        .unwrap_or_default();
    let mut cwd = String::new();
    for _ in 0..9 {
        let Some(first) = args.first() else {
            return Ok(None);
        };
        let name = executable(first);
        let win = !host.is_empty();
        let codex = if win {
            windows::provider(&name)
        } else {
            AI_SOURCES.contains(&name.as_str()).then_some(name.as_str())
        };
        match name.as_str() {
            "sh" | "bash" | "zsh"
                if args.len() == 3 && matches!(args[1].as_str(), "-lc" | "-c" | "-cl") =>
            {
                args = match tokens(&args[2], false) {
                    Ok(v) => v,
                    Err(_) => return Ok(None),
                };
            }
            "env" | "command" | "exec"
                if args.len() > 1 && !args[1].starts_with('-') && !args[1].contains('=') =>
            {
                args.remove(0);
            }
            "ssh" if !win => {
                let Some(i) = ssh_prefix(&args) else {
                    return Ok(None);
                };
                let Some(target) = args.get(i) else {
                    return Ok(None);
                };
                if !windows::HOSTS.contains(&target.as_str()) {
                    return Ok(None);
                }
                host = target.clone();
                args = match flatten(&args[i + 1..], true) {
                    Ok(v) => v,
                    Err(_) => return Ok(None),
                };
            }
            "win" if !win => {
                let mut i = 1;
                host = windows::HOSTS[0].to_string();
                while let Some(v) = args.get(i) {
                    match v.as_str() {
                        "--host"
                            if args
                                .get(i + 1)
                                .is_some_and(|s| windows::HOSTS.contains(&s.as_str())) =>
                        {
                            host = args[i + 1].clone();
                            i += 2;
                        }
                        "--pwsh" => i += 1,
                        "-c" | "--command" => {
                            i += 1;
                            break;
                        }
                        _ => return Ok(None),
                    }
                }
                args = match flatten(&args[i..], true) {
                    Ok(v) => v,
                    Err(_) => return Ok(None),
                };
            }
            "cmd" if win => {
                let Some(k) = args.iter().position(|s| s.eq_ignore_ascii_case("/c")) else {
                    return Ok(None);
                };
                if !args[1..k]
                    .iter()
                    .all(|v| matches!(v.to_ascii_lowercase().as_str(), "/d" | "/s" | "/q"))
                {
                    return Ok(None);
                }
                args = flatten(&args[k + 1..], true)?;
            }
            "powershell" | "pwsh" if win => {
                let Some(k) = args.iter().position(|s| {
                    s.eq_ignore_ascii_case("-command") || s.eq_ignore_ascii_case("-c")
                }) else {
                    return Ok(None);
                };
                if !args[1..k].iter().all(|v| {
                    matches!(
                        v.to_ascii_lowercase().as_str(),
                        "-noprofile" | "-nop" | "-noninteractive" | "-nologo"
                    )
                }) {
                    return Ok(None);
                }
                args = flatten(&args[k + 1..], true)?;
            }
            "&" if win => {
                args.remove(0);
            }
            "cd" | "set-location" if win && cwd.is_empty() => {
                let i = if args.get(1).is_some_and(|v| {
                    matches!(
                        v.to_ascii_lowercase().as_str(),
                        "/d" | "-literalpath" | "-path"
                    )
                }) {
                    2
                } else {
                    1
                };
                let Some(value) = args.get(i) else {
                    return Ok(None);
                };
                let (path, n) = if let Some(path) = value.strip_suffix(';') {
                    (path, i + 1)
                } else if args
                    .get(i + 1)
                    .is_some_and(|s| matches!(s.as_str(), "&&" | ";"))
                {
                    (value.as_str(), i + 2)
                } else {
                    return Ok(None);
                };
                cwd = path.to_owned();
                args = flatten(&args[n..], true)?;
            }
            n if codex.is_some() || matches!(n, "claude" | "gemini" | "agy") => {
                if !win && (first.contains('\\') || !first.ends_with(&name)) {
                    return Ok(None);
                }
                return Ok(Some(Invocation {
                    cli: codex.unwrap_or(&name).to_owned(),
                    host,
                    cwd,
                    args,
                }));
            }
            _ => return Ok(None),
        }
    }
    Ok(None)
}
