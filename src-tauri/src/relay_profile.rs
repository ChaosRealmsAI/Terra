//! Optional administrator-provisioned host. Only scoped login proofs cross IPC.
use base64::{engine::general_purpose::STANDARD, Engine};
use hmac::{Hmac, KeyInit, Mac};
use serde_json::Value;
use sha2::Sha256;
use std::path::Path;
use tauri::State;

pub struct RelayProfile(Option<(String, String)>);

impl RelayProfile {
    pub fn load(base: &Path) -> Self {
        Self(Self::read(base))
    }

    fn read(base: &Path) -> Option<(String, String)> {
        let file = base.join("relay.env");
        let meta = file.symlink_metadata().ok()?;
        if !meta.is_file() || meta.len() > 2048 {
            return None;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if meta.mode() & 0o077 != 0 || meta.uid() != std::fs::metadata(base).ok()?.uid() {
                return None;
            }
        }
        let data = std::fs::read_to_string(file).ok()?;
        let field = |name: &str| data.lines().find_map(|s| s.strip_prefix(name));
        let endpoint = tauri::Url::parse(field("TERRA_RELAY_URL=")?).ok()?;
        let key = field("TERRA_RELAY_KEY=")?;
        if endpoint.scheme() != "wss"
            || endpoint.host_str().is_none()
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
            || endpoint.query().is_some()
            || endpoint.fragment().is_some()
            || !(24..=128).contains(&key.len())
            || !key
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        {
            return None;
        }
        Some((endpoint.to_string(), key.to_owned()))
    }

    fn sign(&self, url: &str, payload: &str) -> Option<String> {
        let (endpoint, key) = self.0.as_ref()?;
        if url != endpoint || payload.len() > 2048 {
            return None;
        }
        // Restrict signing to the client-side host login domain, never server tickets.
        let fields: Vec<Value> = serde_json::from_str(payload).ok()?;
        if !(8..=9).contains(&fields.len())
            || fields[0] != "terra.relay.v1"
            || fields[1] != "login"
            || uuid::Uuid::parse_str(fields[2].as_str()?).is_err()
            || uuid::Uuid::parse_str(fields[4].as_str()?).is_err()
            || fields[6] != ""
        {
            return None;
        }
        if fields.len() == 9
            && (fields[3] != "host"
                || !fields[8]["url"].as_str()?.starts_with("wss://")
                || fields[8]["code"].as_str()?.len() != 6
                || !fields[8]["code"]
                    .as_str()?
                    .bytes()
                    .all(|x| x.is_ascii_digit()))
        {
            return None;
        }
        match fields[3].as_str()? {
            "test" if fields[5] == "" && fields[7].is_null() => {}
            "host" if fields[5].as_str()?.len() == 88 && fields[7].is_null() => {}
            "resume" if fields[7]["role"] == "host" && fields[7]["id"] == fields[4] => {}
            _ => return None,
        }
        let mut proof = Hmac::<Sha256>::new_from_slice(key.as_bytes()).ok()?;
        proof.update(payload.as_bytes());
        Some(STANDARD.encode(proof.finalize().into_bytes()))
    }
}

#[tauri::command]
pub fn relay_profile(profile: State<'_, RelayProfile>) -> Option<String> {
    profile.0.as_ref().map(|(address, _)| address.clone())
}

#[tauri::command]
pub fn relay_proof(
    profile: State<'_, RelayProfile>,
    url: String,
    payload: String,
) -> Result<String, String> {
    profile
        .sign(&url, &payload)
        .ok_or_else(|| "本机中继配置不可用".into())
}

// Refuse a second live pairing and ignore a delayed clear for a previous
// pairing. The DB instance lock excludes a second process for this profile.
#[cfg(any(target_os = "macos", test))]
fn allow_slot(existing: Option<&str>, incoming: &str, now: i64) -> bool {
    let Some(existing) = existing else {
        return true;
    };
    if incoming == existing {
        return true;
    }
    serde_json::from_str::<Value>(existing)
        .ok()
        .and_then(|v| v["ticket"]["until"].as_i64())
        .is_some_and(|until| until <= now)
}
#[cfg(any(target_os = "macos", test))]
fn owns_slot(existing: &str, expected: &str) -> bool {
    uuid::Uuid::parse_str(expected).is_ok()
        && serde_json::from_str::<Value>(existing)
            .is_ok_and(|v| v["ticket"]["link"].as_str() == Some(expected))
}

// One account, bound to this app's identifier. No arbitrary Keychain query
// or caller-supplied service names cross the webview boundary.
#[tauri::command]
pub async fn relay_pairing(
    app: tauri::AppHandle,
    op: String,
    record: Option<String>,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "macos")]
    {
        let service = format!("{}.pairing.v2", app.config().identifier);
        tauri::async_runtime::spawn_blocking(move || {
            use security_framework::passwords::{
                delete_generic_password, get_generic_password, set_generic_password,
            };
            const ACCOUNT: &str = "Terra mobile";
            const MISSING: i32 = -25300;
            let unavailable = || "无法访问 Terra 的钥匙串项目".to_owned();
            static SLOT: std::sync::Mutex<()> = std::sync::Mutex::new(());
            let _guard = SLOT.lock().map_err(|_| unavailable())?;
            let read = || match get_generic_password(&service, ACCOUNT) {
                Ok(b) if b.len() <= 4096 => {
                    String::from_utf8(b).map(Some).map_err(|_| unavailable())
                }
                Err(e) if e.code() == MISSING => Ok(None),
                _ => Err(unavailable()),
            };
            match op.as_str() {
                "load" => read(),
                "save" => {
                    let value = record.filter(|r| r.len() <= 4096).ok_or_else(unavailable)?;
                    let data: Value = serde_json::from_str(&value).map_err(|_| unavailable())?;
                    let now = chrono::Utc::now().timestamp_millis();
                    if data["ticket"]["role"] != "host"
                        || data["ticket"]["v"] != 2
                        || uuid::Uuid::parse_str(
                            data["ticket"]["link"].as_str().unwrap_or_default(),
                        )
                        .is_err()
                        || !data["writable"].is_boolean()
                        || !data["binding"].is_string()
                        || data["ticket"]["until"].as_i64().unwrap_or_default() <= now
                    {
                        return Err("设备授权无效".into());
                    }
                    if !allow_slot(read()?.as_deref(), &value, now) {
                        return Err("请先解除当前配对".into());
                    }
                    set_generic_password(&service, ACCOUNT, value.as_bytes())
                        .map_err(|_| unavailable())?;
                    Ok(None)
                }
                "clear" => {
                    let Some(current) = read()? else {
                        return Ok(None);
                    };
                    if !owns_slot(&current, record.as_deref().unwrap_or_default()) {
                        return Ok(None);
                    }
                    match delete_generic_password(&service, ACCOUNT) {
                        Ok(()) => Ok(None),
                        Err(e) if e.code() == MISSING => Ok(None),
                        Err(_) => Err(unavailable()),
                    }
                }
                _ => Err("未知配对操作".into()),
            }
        })
        .await
        .map_err(|_| "无法读写 Terra 的设备授权".to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, op, record);
        Err("本平台暂不支持保存配对".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn live_slot_rejects_replacement_and_stale_cleanup() {
        let a = uuid::Uuid::new_v4().to_string();
        let b = uuid::Uuid::new_v4().to_string();
        let make = |id: &str| serde_json::json!({"ticket":{"link":id,"until":500}}).to_string();
        let x = make(&a);
        let y = make(&b);
        assert!(allow_slot(None, &x, 200));
        assert!(allow_slot(Some(&x), &x, 200));
        assert!(!allow_slot(Some(&x), &y, 200));
        assert!(!allow_slot(Some("incomplete"), &y, 200));
        assert!(allow_slot(Some(&x), &y, 500));
        assert!(owns_slot(&y, &b));
        assert!(!owns_slot(&y, &a));
        assert!(!owns_slot(&y, ""));
    }
    #[test]
    fn only_signs_pinned_host_login() {
        let url = "wss://example.org/";
        let profile = RelayProfile(Some((url.into(), "X".repeat(43))));
        let s = serde_json::json!([
            "terra.relay.v1",
            "login",
            uuid::Uuid::new_v4(),
            "test",
            uuid::Uuid::new_v4(),
            "",
            "",
            null
        ])
        .to_string();
        assert_eq!(profile.sign(url, &s).unwrap().len(), 44);
        assert!(profile.sign("wss://other.example.org/", &s).is_none());
        assert!(profile.sign(url, &s.replace("login", "resume")).is_none());
        assert!(profile.sign(url, &s.replace("test", "phone")).is_none());
        assert!(profile.sign(url, "[]").is_none());
    }
}
