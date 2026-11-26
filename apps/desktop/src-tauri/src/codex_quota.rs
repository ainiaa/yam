// Author: Jeff.Liu.
use crate::codex_conversation::{native_home, read_app_server, ReadRpc};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    process::Command,
    sync::{atomic::AtomicBool, Mutex},
    time::{Duration, Instant},
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QuotaWindow {
    remaining_percent: u64,
    duration_minutes: Option<u64>,
    resets_at: Option<u64>,
}

fn quota_windows(reply: &Value) -> Vec<QuotaWindow> {
    let legacy = &reply["rateLimits"];
    let bucket = reply["rateLimitsByLimitId"].get("codex").or_else(|| {
        (legacy["limitId"].is_null() || legacy["limitId"] == "codex").then_some(legacy)
    });
    let Some(bucket) = bucket else {
        return Vec::new();
    };
    ["primary", "secondary"]
        .into_iter()
        .filter_map(|key| {
            let window = &bucket[key];
            let used = window["usedPercent"].as_u64().filter(|used| *used <= 100)?;
            Some(QuotaWindow {
                remaining_percent: 100 - used,
                duration_minutes: window["windowDurationMins"]
                    .as_u64()
                    .filter(|minutes| *minutes > 0),
                resets_at: window["resetsAt"]
                    .as_u64()
                    .filter(|seconds| (1..=8_640_000_000_000).contains(seconds)),
            })
        })
        .collect()
}

fn read_quota(rpc: &mut ReadRpc<'_>) -> Result<Option<Vec<QuotaWindow>>, String> {
    let reply = rpc("account/read", json!({"refreshToken": false}))?;
    let account = &reply["account"];
    if account["type"] != "chatgpt"
        || account["planType"]
            .as_str()
            .is_none_or(|plan| matches!(plan, "" | "free" | "unknown"))
    {
        return Ok(None);
    }
    let reply = rpc("account/rateLimits/read", Value::Null)?;
    let windows = quota_windows(&reply);
    Ok(Some(windows))
}

#[tauri::command]
pub(crate) async fn read_codex_quota() -> Result<Option<Vec<QuotaWindow>>, String> {
    static READING: Mutex<()> = Mutex::new(());
    tauri::async_runtime::spawn_blocking(|| {
        let _read = READING.try_lock().map_err(|_| "quota_unavailable")?;
        let (home, provider) = native_home().map_err(|_| "quota_unavailable")?;
        if provider != "openai" {
            return Ok(None);
        }
        let program = crate::find_executable("codex").ok_or("quota_unavailable")?;
        #[cfg(windows)]
        if program
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
        {
            return Ok(None);
        }
        let mut command = Command::new(program);
        command.args(["--no-daemon", "app-server", "--listen", "stdio://"]);
        read_app_server(
            command,
            &home,
            &home,
            &AtomicBool::new(false),
            Instant::now() + Duration::from_secs(10),
            read_quota,
        )
        .map_err(|_| "quota_unavailable".into())
    })
    .await
    .map_err(|_| "quota_unavailable".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn codex_quota_reads_only_subscription_and_prefers_codex_bucket() {
        for account in [
            json!(null),
            json!({"type":"apiKey"}),
            json!({"type":"chatgpt","planType":"free"}),
        ] {
            let mut methods = Vec::new();
            let quota = read_quota(&mut |method, _| {
                methods.push(method.to_owned());
                Ok(json!({"account":account}))
            })
            .unwrap();
            assert!(quota.is_none());
            assert_eq!(methods, ["account/read"]);
        }
        let mut methods = Vec::new();
        let quota = read_quota(&mut |method, params| {
            methods.push(method.to_owned());
            Ok(match method {
                "account/read" => {
                    assert_eq!(params, json!({"refreshToken":false}));
                    json!({"account":{"type":"chatgpt","planType":"plus","email":"private"}})
                }
                "account/rateLimits/read" => json!({
                    "rateLimits":{"primary":{"usedPercent":99}},
                    "rateLimitsByLimitId":{"codex":{
                        "primary":{"usedPercent":35,"windowDurationMins":300,"resetsAt":1800000000},
                        "secondary":{"usedPercent":100,"windowDurationMins":10080}}}
                }),
                _ => panic!("unexpected RPC {method}"),
            })
        })
        .unwrap()
        .unwrap();
        assert_eq!(methods, ["account/read", "account/rateLimits/read"]);
        assert_eq!(
            serde_json::to_value(quota).unwrap(),
            json!([
                {"remainingPercent":65,"durationMinutes":300,"resetsAt":1800000000},
                {"remainingPercent":0,"durationMinutes":10080,"resetsAt":null}
            ])
        );
    }

    #[test]
    fn codex_quota_ignores_malformed_windows_and_different_buckets() {
        let invalid = json!({"rateLimits":{"limitId":"other","primary":{"usedPercent":15}}});
        assert!(quota_windows(&invalid).is_empty());
        let legacy = json!({"rateLimits":{
            "primary":{"usedPercent":101},
            "secondary":{"usedPercent":0,"windowDurationMins":-1,"resetsAt":-1}
        }});
        let windows = quota_windows(&legacy);
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].remaining_percent, 100);
        assert_eq!(windows[0].duration_minutes, None);
        assert_eq!(windows[0].resets_at, None);
    }

    #[test]
    fn codex_quota_propagates_read_failure() {
        assert_eq!(
            read_quota(&mut |method, _| match method {
                "account/read" => Ok(json!({"account":{"type":"chatgpt","planType":"pro"}})),
                _ => Err("unavailable".into()),
            })
            .unwrap_err(),
            "unavailable"
        );
    }
}
