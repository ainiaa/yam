// Author: Jeff.Liu. Export only explicitly supplied preferences; never read credentials or sessions.
use serde::Deserialize;
use serde_json::Value;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Backup {
    version: u32,
    settings: std::collections::BTreeMap<String, Value>,
    connections: Vec<Connection>,
    #[serde(default, rename = "piRouting")]
    pi_routing: Option<Value>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Connection {
    name: String,
    adapter: String,
    provider: crate::provider_launch::ProviderConfig,
}
fn fields(value: &Value, allowed: &[&str]) -> bool {
    value.as_object().is_some_and(|map| {
        map.len() == allowed.len() && map.keys().all(|k| allowed.contains(&k.as_str()))
    })
}
const TASK_TYPES: &[&str] = &[
    "transform",
    "answer",
    "repository",
    "coding",
    "review",
    "other",
];
const RULE_EFFORTS: &[&str] = &["medium", "high", "xhigh", "max"];

fn one_of(value: &Value, choices: &[&str]) -> bool {
    value.as_str().is_some_and(|value| choices.contains(&value))
}

fn marker(value: &Value) -> bool {
    value.as_str().is_some_and(|value| {
        let mut chars = value.chars();
        chars.next().is_some_and(char::is_alphanumeric)
            && chars.clone().count() < 64
            && chars.all(|ch| ch.is_alphanumeric() || "._:-".contains(ch))
    })
}

fn policy_text_control(ch: char) -> bool {
    // Match the JavaScript rule validator's Unicode control and format categories.
    ch.is_control()
        || matches!(
            ch,
            '\u{ad}' | '\u{600}'..='\u{605}' | '\u{61c}' | '\u{6dd}' | '\u{70f}'
                | '\u{890}'..='\u{891}' | '\u{8e2}' | '\u{180e}' | '\u{200b}'..='\u{200f}'
                | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{206f}'
                | '\u{feff}' | '\u{fff9}'..='\u{fffb}' | '\u{110bd}' | '\u{110cd}'
                | '\u{13430}'..='\u{1343f}' | '\u{1bca0}'..='\u{1bca3}'
                | '\u{1d173}'..='\u{1d17a}' | '\u{e0001}' | '\u{e0020}'..='\u{e007f}'
        )
}

fn partial_fields(value: &Value, allowed: &[&str]) -> bool {
    value.as_object().is_some_and(|object| {
        !object.is_empty() && object.keys().all(|key| allowed.contains(&key.as_str()))
    })
}

fn optional_rows<'a>(
    policy: &'a Value,
    key: &str,
    limit: usize,
    valid: impl FnMut(&'a Value) -> bool,
) -> bool {
    policy.get(key).is_none_or(|value| {
        value
            .as_array()
            .is_some_and(|rows| rows.len() <= limit && rows.iter().all(valid))
    })
}

fn policy_extensions(policy: &Value, model: impl Fn(&Value) -> bool) -> bool {
    let mut keys = vec!["v", "rules", "fallback"];
    for key in ["classificationRules", "executionRules", "workflows"] {
        if policy.get(key).is_some() {
            keys.push(key);
        }
    }
    let mut workflow_ids = std::collections::BTreeSet::new();
    fields(policy, &keys)
        && optional_rows(policy, "classificationRules", 16, |rule| {
            fields(rule, &["prefix", "task", "enabled"])
                && rule["enabled"].is_boolean()
                && marker(&rule["prefix"])
                && one_of(&rule["task"], TASK_TYPES)
        })
        && optional_rows(policy, "executionRules", 16, |rule| {
            let when = &rule["when"];
            let action = &rule["use"];
            fields(rule, &["when", "use", "enabled"])
                && rule["enabled"].is_boolean()
                && partial_fields(when, &["task", "workspace", "depth"])
                && when.get("task").is_none_or(|task| one_of(task, TASK_TYPES))
                && when
                    .get("depth")
                    .is_none_or(|depth| one_of(depth, &["normal", "deep"]))
                && when.get("workspace").is_none_or(|value| {
                    value.as_str().is_some_and(|path| {
                        path.starts_with('/')
                            && path.encode_utf16().count() <= 1024
                            && !path.chars().any(char::is_control)
                            && !path.split('/').any(|part| matches!(part, "." | ".."))
                    })
                })
                && partial_fields(action, &["model", "effort", "workflow"])
                && action
                    .get("model")
                    .is_none_or(|key| one_of(key, &["small", "medium", "strong"]) || model(key))
                && action
                    .get("effort")
                    .is_none_or(|effort| one_of(effort, RULE_EFFORTS))
                && action.get("workflow").is_none_or(marker)
        })
        && optional_rows(policy, "workflows", 6, |workflow| {
            let roles: &[&str] = match workflow["preset"].as_str() {
                Some("delivery") => &["plan", "implement", "review"],
                Some("review") => &["review", "audit"],
                _ => return false,
            };
            let has_paths = workflow.get("paths").is_some();
            let allowed = ["id", "name", "preset", "roles", "paths"];
            fields(workflow, &allowed[..if has_paths { 5 } else { 4 }])
                && marker(&workflow["id"])
                && workflow["id"] != "single"
                && workflow_ids.insert(workflow["id"].as_str().unwrap_or_default())
                && workflow["name"].as_str().is_some_and(|name| {
                    !name.trim().is_empty()
                        && name.encode_utf16().count() <= 80
                        && !name.chars().any(policy_text_control)
                })
                && workflow.get("paths").is_none_or(|value| {
                    value.as_array().is_some_and(|paths| {
                        let mut seen = std::collections::BTreeSet::new();
                        (1..=16).contains(&paths.len())
                            && paths.iter().all(|value| {
                                value.as_str().is_some_and(|path| {
                                    path.encode_utf16().count() <= 320
                                        && seen.insert(path)
                                        && !path
                                            .chars()
                                            .any(|ch| ch == '\\' || policy_text_control(ch))
                                        && path.split('/').all(|part| {
                                            !matches!(part, "" | "." | "..")
                                                && !part.eq_ignore_ascii_case(".git")
                                        })
                                })
                            })
                    })
                })
                && fields(&workflow["roles"], roles)
                && roles.iter().all(|role| {
                    workflow["roles"][*role]
                        .as_array()
                        .is_some_and(|candidates| {
                            (1..=4).contains(&candidates.len())
                                && candidates.iter().enumerate().all(|(index, candidate)| {
                                    fields(candidate, &["runner", "model", "effort", "billing"])
                                        && one_of(&candidate["runner"], &["codex", "model"])
                                        && (*role != "implement" || candidate["runner"] == "codex")
                                        && one_of(
                                            &candidate["billing"],
                                            &["subscription", "api", "gateway"],
                                        )
                                        && (candidate["runner"] != "codex"
                                            || candidate["billing"] == "subscription")
                                        && model(&candidate["model"])
                                        && (one_of(&candidate["effort"], RULE_EFFORTS)
                                            || one_of(
                                                &candidate["effort"],
                                                &["off", "minimal", "low"],
                                            ))
                                        && !candidates[..index].contains(candidate)
                                })
                        })
                })
        })
}
fn portable_policy(value: &Value) -> bool {
    let model = |value: &Value| {
        value.as_str().is_some_and(|key| {
            key.encode_utf16().count() <= 512
                && key.split_once('/').is_some_and(|(provider, id)| {
                    !provider.is_empty()
                        && !id.is_empty()
                        && provider
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
                        && id
                            .chars()
                            .all(|c| !c.is_whitespace() && !c.is_control() && c != '\u{feff}')
                })
        })
    };
    let text = |value: &Value, limit: usize| {
        value
            .as_str()
            .is_some_and(|s| !s.trim().is_empty() && s.encode_utf16().count() <= limit)
    };
    let tiered = value["v"] == 2;
    let mut keys = vec![
        "v",
        "small",
        "strong",
        "classifier",
        "model",
        "effort",
        "billing",
        "rules",
    ];
    let mut roles = vec!["small", "strong", "classifier"];
    let valid_backups = |backups: &[Value], primary: &Value, allow_empty: bool| {
        backups.len() <= 7
            && backups.iter().enumerate().all(|(index, key)| {
                (allow_empty && key == "")
                    || (model(primary)
                        && model(key)
                        && key != primary
                        && !backups[..index].contains(key))
            })
    };
    if let Some(effort) = value.get("classifierEffort") {
        keys.push("classifierEffort");
        if !effort.as_str().is_some_and(|level| {
            ["off", "minimal", "low", "medium", "high", "xhigh", "max"].contains(&level)
        }) {
            return false;
        }
    }
    if let Some(channel) = value.get("classifierBilling") {
        keys.push("classifierBilling");
        if !channel.as_str().is_some_and(|channel| {
            ["subscription", "api", "gateway"].contains(&channel)
                && (value["billing"] != "subscription" || channel == "subscription")
        }) {
            return false;
        }
    }
    if tiered {
        keys.push("medium");
        roles.push("medium");
    }
    let fallbacks = match value.get("classifierFallbacks") {
        None => &[][..],
        Some(fallbacks) => {
            keys.push("classifierFallbacks");
            let Some(fallbacks) = fallbacks.as_array() else {
                return false;
            };
            if !valid_backups(fallbacks, &value["classifier"], false) {
                return false;
            }
            fallbacks.as_slice()
        }
    };
    let mut execution_fallbacks = Vec::new();
    if let Some(execution) = value.get("executionFallbacks") {
        keys.push("executionFallbacks");
        let Some(execution) = execution.as_object() else {
            return false;
        };
        for (tier, backups) in execution {
            let Some(backups) = backups.as_array() else {
                return false;
            };
            if !["small", "medium", "strong"].contains(&tier.as_str())
                || !valid_backups(backups, &value[tier], true)
            {
                return false;
            }
            execution_fallbacks.extend(backups);
        }
    }
    if !fields(value, &keys)
        || !(value["v"] == 1 || tiered)
        || !roles.iter().all(|key| {
            model(&value[key]) || *key != "medium" && value["model"] != "auto" && value[key] == ""
        })
        || !(value["model"] == "auto" || model(&value["model"]))
        || !value["effort"].as_str().is_some_and(|v| {
            [
                "auto", "off", "minimal", "low", "medium", "high", "xhigh", "max",
            ]
            .contains(&v)
        })
        || !value["billing"]
            .as_str()
            .is_some_and(|v| ["configured", "subscription"].contains(&v))
    {
        return false;
    }
    if value["billing"] == "subscription"
        && roles
            .iter()
            .copied()
            .chain(std::iter::once("model"))
            .map(|key| &value[key])
            .chain(fallbacks)
            .chain(execution_fallbacks)
            .any(|key| {
                let key = key.as_str().unwrap_or("");
                !key.is_empty()
                    && key != "auto"
                    && !key.starts_with("yam-codex/")
                    && !key.starts_with("openai-codex/")
                    && !key.starts_with("openai/")
            })
    {
        return false;
    }
    let policy = &value["rules"];
    if !policy_extensions(policy, model)
        || !(policy["v"] == 1 || tiered && policy["v"] == 2)
        || policy.to_string().len() > 6000
        || !fields(&policy["fallback"], &["model", "effort"])
        || policy["fallback"]["model"] != if policy["v"] == 2 { "medium" } else { "strong" }
        || !policy["fallback"]["effort"]
            .as_str()
            .is_some_and(|v| ["high", "xhigh", "max"].contains(&v))
    {
        return false;
    }
    let Some(rules) = policy["rules"].as_array().filter(|rows| rows.len() == 6) else {
        return false;
    };
    let mut seen = std::collections::BTreeSet::new();
    rules.iter().all(|rule| {
        let task = rule["task"].as_str().unwrap_or("");
        fields(
            rule,
            &["task", "description", "examples", "model", "effort"],
        ) && TASK_TYPES.contains(&task)
            && seen.insert(task)
            && text(&rule["description"], 600)
            && rule["examples"]
                .as_array()
                .is_some_and(|rows| rows.len() <= 4 && rows.iter().all(|v| text(v, 160)))
            && rule["model"].as_str().is_some_and(|v| {
                ["small", "strong"].contains(&v) || policy["v"] == 2 && v == "medium"
            })
            && one_of(&rule["effort"], RULE_EFFORTS)
            && (["transform", "answer"].contains(&task)
                || (rule["model"] == "strong" || policy["v"] == 2 && rule["model"] == "medium")
                    && rule["effort"] != "medium")
    })
}
pub(super) fn encode(raw: &str) -> Result<Vec<u8>, &'static str> {
    if raw.len() > 1024 * 1024 {
        return Err("size_limit");
    }
    let backup: Backup = serde_json::from_str(raw).map_err(|_| "invalid_backup")?;
    if ![1, 2].contains(&backup.version)
        || backup.connections.len() > 32
        || backup.settings.len() > 5
        || backup
            .pi_routing
            .as_ref()
            .is_some_and(|value| !portable_policy(value))
    {
        return Err("invalid_backup");
    }
    for (key, value) in &backup.settings {
        let valid = match key.as_str() {
            "yam.appAppearance.v1" => {
                fields(
                    value,
                    &["language", "theme", "background", "backgroundStrength"],
                ) && value["background"].is_null()
            }
            "yam.terminalSettings" => fields(value, &["fontFamily", "fontSize", "theme"]),
            "yam.terminalCursor.v1" => fields(value, &["shape", "blink"]),
            "yam.terminalLineHeight.v1" => fields(value, &["lineHeight"]),
            "yam.appShortcuts.v1" => {
                (fields(value, &["version", "bindings"])
                    || (fields(value, &["version", "bindings", "sendMode"])
                        && matches!(value["sendMode"].as_str(), Some("enter" | "modifier"))))
                    && value["version"] == 1
                    && value["bindings"].as_object().is_some_and(|bindings| {
                        bindings.keys().all(|key| {
                            [
                                "terminal",
                                "palette",
                                "split-horizontal",
                                "split-vertical",
                                "attention",
                                "previous",
                                "search",
                                "pause",
                                "clear-display",
                            ]
                            .contains(&key.as_str())
                        }) && bindings
                            .values()
                            .all(|v| v.is_null() || fields(v, &["key", "shift"]))
                    })
            }
            _ => false,
        };
        if !valid {
            return Err("invalid_backup");
        }
    }
    for row in &backup.connections {
        if row.name.trim().is_empty()
            || row.name.chars().count() > 80
            || row.name.chars().any(char::is_control)
            || row.provider.validate(&row.adapter, "").is_err()
        {
            return Err("invalid_backup");
        }
    }
    let value: Value = serde_json::from_str(raw).map_err(|_| "invalid_backup")?;
    if (backup.version == 2) != value.get("piRouting").is_some() {
        return Err("invalid_backup");
    }
    serde_json::to_vec_pretty(&value).map_err(|_| "encode_failed")
}

#[cfg(test)]
mod tests {
    use super::*;
    fn portable_backup() -> Value {
        let rules: Vec<_> = ["transform", "answer", "repository", "coding", "review", "other"]
            .iter()
            .map(|task| serde_json::json!({"task":task,"description":"Task intent","examples":[],"model":"strong","effort":"high"}))
            .collect();
        serde_json::json!({"version":2,"settings":{},"connections":[],"piRouting":{
            "v":1,"small":"yam-codex/sol","strong":"yam-codex/sol","classifier":"yam-codex/sol",
            "model":"auto","effort":"auto","billing":"subscription",
            "rules":{"v":1,"rules":rules,"fallback":{"model":"strong","effort":"high"}}
        }})
    }
    #[test]
    fn portable_pi_policy_export_keeps_classifier_reasoning_and_rejects_invalid_values() {
        for level in ["off", "minimal", "low", "medium", "high", "xhigh", "max"] {
            let mut value = portable_backup();
            value["piRouting"]["classifierEffort"] = level.into();
            let encoded = encode(&value.to_string()).unwrap();
            assert_eq!(serde_json::from_slice::<Value>(&encoded).unwrap(), value);
        }
        for invalid in [
            Value::Null,
            serde_json::json!("auto"),
            serde_json::json!(42),
        ] {
            let mut value = portable_backup();
            value["piRouting"]["classifierEffort"] = invalid;
            assert!(encode(&value.to_string()).is_err());
        }
    }
    #[test]
    fn portable_pi_policy_export_accepts_v2_and_keeps_v1_compatible() {
        let value = portable_backup();
        let result = encode(&value.to_string()).unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&result).unwrap(), value);
        assert!(encode(r#"{"version":2,"settings":{},"connections":[],"piRouting":null}"#).is_ok());
        assert!(encode(r#"{"version":1,"settings":{},"connections":[]}"#).is_ok());
    }

    #[test]
    fn shortcuts_backup_preserves_the_conversation_send_mode() {
        let mut value = serde_json::json!({"version":1,"connections":[],"settings":{
            "yam.appShortcuts.v1":{"version":1,"bindings":{"terminal":{"key":"n","shift":false}},"sendMode":"modifier"}
        }});
        let result = encode(&value.to_string()).unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&result).unwrap(), value);
        value["settings"]["yam.appShortcuts.v1"]["sendMode"] = "arbitrary".into();
        assert!(encode(&value.to_string()).is_err());
    }
    #[test]
    fn portable_pi_policy_export_keeps_scoped_classification_execution_and_workflow_rules() {
        let mut value = portable_backup();
        let rules = &mut value["piRouting"]["rules"];
        rules["classificationRules"] = serde_json::json!([
            {"prefix":"yam:review","task":"review","enabled":true}
        ]);
        rules["executionRules"] = serde_json::json!([
            {"when":{"task":"review","workspace":"/repo","depth":"deep"},
             "use":{"model":"strong","effort":"max","workflow":"review"},"enabled":true}
        ]);
        let candidate = serde_json::json!({
            "runner":"codex","model":"yam-codex/sol","effort":"high","billing":"subscription"
        });
        rules["workflows"] = serde_json::json!([{
            "id":"review","name":"Review","preset":"review","paths":["src"],
            "roles":{"review":[candidate.clone()],"audit":[candidate]}
        }]);
        let result = encode(&value.to_string()).unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&result).unwrap(), value);
        for (pointer, invalid) in [
            (
                "/piRouting/rules/classificationRules/0/prefix",
                serde_json::json!("two words"),
            ),
            (
                "/piRouting/rules/workflows/0/paths/0",
                serde_json::json!("../secret"),
            ),
            (
                "/piRouting/rules/workflows/0/name",
                serde_json::json!("Review\u{202e}"),
            ),
            (
                "/piRouting/rules/workflows/0/paths/0",
                serde_json::json!("src\u{202e}"),
            ),
            (
                "/piRouting/rules/workflows/0/roles/review/0",
                serde_json::json!({"apiKey":"private"}),
            ),
        ] {
            let mut bad = value.clone();
            *bad.pointer_mut(pointer).unwrap() = invalid;
            assert!(encode(&bad.to_string()).is_err(), "{pointer}");
        }
        value["piRouting"]["rules"]["workflows"][0]["roles"]["review"][0]["apiKey"] =
            "private".into();
        assert!(encode(&value.to_string()).is_err());
    }
    #[test]
    fn portable_pi_policy_retains_classifier_order_and_rejects_invalid_fallbacks() {
        let mut value = portable_backup();
        value["piRouting"]["classifierBilling"] = "subscription".into();
        value["piRouting"]["classifierFallbacks"] =
            serde_json::json!(["openai/backup", "openai-codex/next", "yam-codex/last"]);
        assert_eq!(
            serde_json::from_slice::<Value>(&encode(&value.to_string()).unwrap()).unwrap(),
            value
        );
        value["piRouting"]["classifierBilling"] = "api".into();
        assert!(encode(&value.to_string()).is_err());
        value["piRouting"]["classifierBilling"] = "subscription".into();
        for invalid in [
            serde_json::json!(null),
            serde_json::json!(["yam-codex/sol"]),
            serde_json::json!(["yam-codex/backup", "yam-codex/backup"]),
            serde_json::json!([
                "yam-codex/a",
                "yam-codex/b",
                "yam-codex/c",
                "yam-codex/d",
                "yam-codex/e",
                "yam-codex/f",
                "yam-codex/g",
                "yam-codex/h"
            ]),
            serde_json::json!(["yam-gateway/paid"]),
        ] {
            value["piRouting"]["classifierFallbacks"] = invalid;
            assert!(encode(&value.to_string()).is_err());
        }
        let mut fixed = portable_backup();
        for role in ["small", "strong", "classifier"] {
            fixed["piRouting"][role] = "".into();
        }
        fixed["piRouting"]["model"] = "yam-codex/sol".into();
        assert!(encode(&fixed.to_string()).is_ok());
        fixed["piRouting"]["classifierFallbacks"] = serde_json::json!(["yam-codex/backup"]);
        assert!(encode(&fixed.to_string()).is_err());
    }
    #[test]
    fn portable_pi_policy_keeps_ordered_execution_backups_and_billing() {
        let mut value = portable_backup();
        value["piRouting"]["executionFallbacks"] =
            serde_json::json!({"strong":["yam-codex/a","","openai-codex/c"]});
        assert_eq!(
            serde_json::from_slice::<Value>(&encode(&value.to_string()).unwrap()).unwrap(),
            value
        );
        for invalid in [
            serde_json::json!({"strong":["yam-codex/a","p/paid"]}),
            serde_json::json!({"strong":["yam-codex/sol"]}),
            serde_json::json!({"strong":["yam-codex/a","yam-codex/a"]}),
            serde_json::json!({"medium":["yam-codex/a"]}),
        ] {
            value["piRouting"]["executionFallbacks"] = invalid;
            assert!(encode(&value.to_string()).is_err());
        }
    }
    #[test]
    fn portable_pi_policy_export_accepts_catalog_names_and_utf16_boundary() {
        for key in [
            "p/model@2026".to_string(),
            "p/模型".into(),
            format!("p/{}", "字".repeat(510)),
        ] {
            let mut value = portable_backup();
            value["piRouting"]["billing"] = "configured".into();
            for role in ["small", "strong", "classifier", "model"] {
                value["piRouting"][role] = key.clone().into();
            }
            let encoded = encode(&value.to_string()).unwrap();
            assert_eq!(serde_json::from_slice::<Value>(&encoded).unwrap(), value);
        }
        for key in [
            format!("p/{}", "字".repeat(511)),
            "p/two words".into(),
            "p/control\u{85}".into(),
            "p/space\u{feff}".into(),
            "p/NUL\0".into(),
        ] {
            let mut value = portable_backup();
            value["piRouting"]["billing"] = "configured".into();
            value["piRouting"]["small"] = key.into();
            assert!(encode(&value.to_string()).is_err());
        }
    }
    #[test]
    fn portable_pi_policy_export_rejects_credentials_invalid_rules_and_unknown_versions() {
        for kind in [
            "gateway",
            "token",
            "unknown-rule",
            "billing",
            "unsafe-floor",
            "version",
            "missing-policy",
            "legacy-policy",
            "model",
            "huge-description",
        ] {
            let mut value = portable_backup();
            match kind {
                "gateway" | "token" => value["piRouting"][kind] = "PRIVATE_SECRET".into(),
                "unknown-rule" => value["piRouting"]["rules"]["token"] = "PRIVATE_SECRET".into(),
                "billing" => value["piRouting"]["strong"] = "yam-gateway/api".into(),
                "unsafe-floor" => value["piRouting"]["rules"]["rules"][2]["model"] = "small".into(),
                "version" => value["version"] = 3.into(),
                "missing-policy" => {
                    value.as_object_mut().unwrap().remove("piRouting");
                }
                "legacy-policy" => value["version"] = 1.into(),
                "model" => value["piRouting"]["small"] = "https://user:secret@host".into(),
                "huge-description" => {
                    value["piRouting"]["rules"]["rules"][0]["description"] = "x".repeat(601).into()
                }
                _ => unreachable!(),
            }
            assert!(encode(&value.to_string()).is_err(), "{kind}");
        }
    }
    #[test]
    fn portable_pi_policy_export_three_tier_retains_medium_and_subscription_floor() {
        let mut value = portable_backup();
        value["piRouting"]["v"] = 2.into();
        value["piRouting"]["medium"] = "yam-codex/medium".into();
        value["piRouting"]["rules"]["v"] = 2.into();
        value["piRouting"]["rules"]["fallback"]["model"] = "medium".into();
        value["piRouting"]["rules"]["rules"][2]["model"] = "medium".into();
        assert_eq!(
            serde_json::from_slice::<Value>(&encode(&value.to_string()).unwrap()).unwrap(),
            value
        );
        for medium in [
            serde_json::json!(null),
            serde_json::json!("p/paid"),
            serde_json::json!(""),
        ] {
            let mut invalid = value.clone();
            invalid["piRouting"]["medium"] = medium;
            assert!(encode(&invalid.to_string()).is_err());
        }
        let mut invalid = value.clone();
        invalid["piRouting"]["rules"]["rules"][2]["model"] = "small".into();
        assert!(encode(&invalid.to_string()).is_err());
        invalid = value;
        invalid["piRouting"]["v"] = 1.into();
        assert!(encode(&invalid.to_string()).is_err());
    }
}
