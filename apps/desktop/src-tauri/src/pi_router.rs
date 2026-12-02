// Author: Jeff.Liu. Reuse Pi's terminal UI, native session tree and provider configuration.
use portable_pty::CommandBuilder;
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
};

pub(super) const DEFAULT_ARGS: &str = "";

pub(super) fn set_display_locale<R: tauri::Runtime>(
    builder: &mut CommandBuilder,
    app: &tauri::AppHandle<R>,
) {
    let locale = if super::system_entry::notification_chinese(app) {
        "zh-CN"
    } else {
        "en"
    };
    builder.env("YAM_PI_DISPLAY_LOCALE", locale);
}

fn option_takes_value(key: &str) -> bool {
    matches!(
        key,
        "--model"
            | "--thinking"
            | "--provider"
            | "--yam-small"
            | "--yam-medium"
            | "--yam-strong"
            | "--yam-classifier"
            | "--yam-classifier-fallbacks"
            | "--yam-classifier-billing"
            | "--yam-execution-fallbacks"
            | "--yam-gateway"
            | "--yam-fixed-model"
            | "--yam-delegate-connection"
            | "--yam-effort"
            | "--yam-rules"
            | "--yam-billing"
            | "--tools"
            | "--skill"
            | "--append-system-prompt"
            | "--system-prompt"
            | "--prompt-template"
            | "--theme"
    )
}

pub(super) fn launch_options(args: &[String]) -> impl Iterator<Item = (&str, &[String])> {
    let mut remaining = args;
    std::iter::from_fn(move || {
        let first = remaining.first()?;
        let key = first.split('=').next().unwrap_or_default();
        let count = if option_takes_value(key) && !first.contains('=') {
            remaining.len().min(2)
        } else {
            1
        };
        let (option, rest) = remaining.split_at(count);
        remaining = rest;
        Some((key, option))
    })
}

pub(super) fn command(
    exe: &Path,
    launch: &crate::AgentLaunch,
    resuming: bool,
) -> Result<CommandBuilder, String> {
    if launch.mode != "interactive" || launch.provider.is_some() {
        return Err("Pi routing supports local interactive sessions using Pi configuration or its gateway flag".into());
    }
    let args = crate::parse_agent_args(if launch.extra_args.trim().is_empty() {
        DEFAULT_ARGS
    } else {
        &launch.extra_args
    })?;
    let mut retained = Vec::new();
    let mut routing_off = false;
    let mut routing_options = false;
    let mut has_delegate_connection = false;
    let (mut native_model, mut native_thinking, mut controlled_effort) = (false, false, false);
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg == "--yam-routing-off" {
            routing_off = true;
            continue;
        }
        let key = arg.split('=').next().unwrap_or("");
        if matches!(
            key,
            "--session"
                | "--session-dir"
                | "--resume"
                | "--continue"
                | "-r"
                | "-c"
                | "--mode"
                | "--no-session"
                | "--no-extensions"
                | "--print"
                | "-p"
                | "--help"
                | "-h"
                | "--version"
                | "-v"
                | "--extension"
                | "-e"
        ) || arg == "--"
            || (!arg.starts_with('-'))
        {
            return Err("Pi session identity and YAM extension are managed by YAM; use native commands inside the session".into());
        }
        // Explicit options with values must stay literal, including values beginning with a dash.
        let takes_value = option_takes_value(key);
        if !takes_value
            && !matches!(
                key,
                "--no-skills" | "--no-prompt-templates" | "--offline" | "--no-themes"
            )
        {
            return Err(format!("Unsupported Pi launch flag: {key}; configure native settings or use the session commands"));
        }
        let value = if takes_value && !arg.contains('=') {
            Some(iter.next().ok_or("Missing Pi option value")?)
        } else {
            None
        };
        let option = value
            .map(String::as_str)
            .or_else(|| arg.split_once('=').map(|(_, value)| value));
        if key == "--yam-delegate-connection" {
            #[derive(serde::Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Binding {
                adapter: String,
                model: String,
                #[serde(deserialize_with = "crate::required_nullable")]
                provider: Option<crate::provider_launch::ProviderConfig>,
            }
            if has_delegate_connection {
                return Err("Choose only one Pi delegation connection".into());
            }
            has_delegate_connection = true;
            let binding: Binding = serde_json::from_str(option.unwrap_or_default())
                .map_err(|_| "Invalid Pi delegation connection")?;
            if !matches!(binding.adapter.as_str(), "agy" | "codex") {
                return Err("Invalid Pi delegation executor".into());
            }
            if let Some(provider) = binding.provider {
                if provider.model != binding.model
                    || binding.adapter == "agy" && provider.id != "gemini"
                {
                    return Err(
                        "Pi delegation connection differs from the selected model or executor"
                            .into(),
                    );
                }
                provider.validate(&binding.adapter, "")?;
            } else if binding.model.len() > 200
                || !binding
                    .model
                    .starts_with(|c: char| c.is_ascii_alphanumeric())
                || !binding
                    .model
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
            {
                return Err("Invalid native Pi delegation model".into());
            }
        }
        routing_options |= key.starts_with("--yam-")
            || key == "--model"
                && option.is_some_and(|model| model.split(':').next() == Some("yam/auto"));
        if resuming && matches!(key, "--model" | "--thinking" | "--provider") {
            continue;
        }
        native_model |= key == "--model";
        native_thinking |= key == "--thinking";
        controlled_effort |= key == "--yam-effort";
        retained.push(arg.clone());
        if let Some(v) = value {
            retained.push(v.clone());
        }
    }
    if routing_off && routing_options {
        return Err("Pi routing is disabled; remove routing options from the launch".into());
    }
    let mut b = CommandBuilder::new(exe);
    b.env("YAM_PI_ROUTING_OFF", if routing_off { "1" } else { "0" });
    b.env("PATH", crate::agent_path());
    b.env("YAM_PI_EXECUTABLE", exe);
    for name in ["codex", "claude", "agy", "gemini"] {
        if let Some(path) = crate::find_executable(name) {
            b.env(format!("YAM_{}_EXECUTABLE", name.to_uppercase()), path);
        }
    }
    b.env(
        "YAM_PI_EXPLICIT_THINKING",
        if native_thinking { "1" } else { "0" },
    );
    if !resuming && !routing_off {
        if !native_model {
            b.args(["--model", "yam/auto"]);
        }
        if !native_model && !native_thinking && !controlled_effort {
            b.args(["--thinking", "off"]);
        }
    }
    b.args(retained);
    if let Some(prompt) = &launch.prompt {
        if !resuming {
            if prompt.contains('\0') || prompt.len() > 1024 * 1024 {
                return Err("Invalid Pi prompt".into());
            }
            b.args(["--", prompt]);
        }
    }
    Ok(b)
}
pub(super) fn stage(root: &Path) -> Result<PathBuf, String> {
    static STAGE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _stage = STAGE
        .lock()
        .map_err(|_| "Cannot lock Pi extension staging")?;
    let sources = [
        ("entry.ts", include_str!("../pi/entry.ts")),
        ("router.mjs", include_str!("../pi/router.mjs")),
        ("model-label.mjs", include_str!("../pi/model-label.mjs")),
        ("policy.mjs", include_str!("../pi/policy.mjs")),
        ("task-rules.mjs", include_str!("../pi/task-rules.mjs")),
        ("control.mjs", include_str!("../pi/control.mjs")),
        ("conversation.mjs", include_str!("../pi/conversation.mjs")),
        ("failure.mjs", include_str!("../pi/failure.mjs")),
        ("agent-plan.mjs", include_str!("../pi/agent-plan.mjs")),
        (
            "agent-executor.mjs",
            include_str!("../pi/agent-executor.mjs"),
        ),
        (
            "agent-orchestrator.mjs",
            include_str!("../pi/agent-orchestrator.mjs"),
        ),
        ("native-codex.mjs", include_str!("../pi/native-codex.mjs")),
        (
            "handoff-context.mjs",
            include_str!("../pi/handoff-context.mjs"),
        ),
    ];
    let hash = format!(
        "{:x}",
        Sha256::digest(
            sources
                .iter()
                .map(|(_, s)| *s)
                .collect::<String>()
                .as_bytes()
        )
    );
    let parent = root.join("pi-router");
    crate::background::private_root(&parent)?;
    let directory = parent.join(hash);
    crate::background::private_root(&directory)?;
    for (name, source) in sources {
        let path = directory.join(name);
        match std::fs::symlink_metadata(&path) {
            Ok(_) => {
                let mut bytes = Vec::new();
                crate::background::private_file(&path, false)?
                    .take(source.len() as u64 + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|_| "Cannot read Pi extension")?;
                if bytes != source.as_bytes() {
                    return Err("Pi extension was modified; refusing to launch".into());
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let mut f = crate::background::private_file(&path, true)?;
                f.write_all(source.as_bytes())
                    .and_then(|_| f.sync_all())
                    .map_err(|_| "Cannot save Pi extension")?;
            }
            Err(_) => return Err("Cannot inspect Pi extension".into()),
        }
    }
    Ok(directory.join("entry.ts"))
}
pub(super) fn session_file(root: &Path, id: &str) -> Result<PathBuf, String> {
    if !crate::valid_resume_id(id) || id.len() != 36 {
        return Err("Invalid Pi session identity".into());
    }
    Ok(root.join("pi-sessions").join(format!("{id}.jsonl")))
}
pub(super) fn validate_session(root: &Path, id: &str, cwd: &Path) -> Result<(), String> {
    let file = session_file(root, id)?;
    let metadata = std::fs::symlink_metadata(&file)
        .map_err(|_| "Pi session is missing; no new conversation was created")?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err("Invalid Pi session file".into());
    }
    // Pi creates ordinary files; the owned 0700 directory protects its transcript without altering Pi's writes.
    crate::background::private_root(file.parent().ok_or("Invalid Pi session directory")?)?;
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let input = options.open(&file).map_err(|_| "Cannot open Pi session")?;
    let meta = input.metadata().map_err(|_| "Cannot inspect Pi session")?;
    if !meta.is_file() {
        return Err("Invalid Pi session file".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.uid() != unsafe { libc::geteuid() } {
            return Err("Pi session belongs to another user".into());
        }
    }
    let mut reader = std::io::BufReader::new(input.take(65537));
    use std::io::BufRead;
    let mut line = Vec::new();
    reader
        .read_until(b'\n', &mut line)
        .map_err(|_| "Cannot read Pi session")?;
    if line.len() > 65536 || line.last() != Some(&b'\n') {
        return Err("Invalid Pi session header".into());
    }
    let header: serde_json::Value =
        serde_json::from_slice(&line).map_err(|_| "Invalid Pi session header")?;
    let saved = header["cwd"]
        .as_str()
        .ok_or("Missing Pi project directory")?;
    let current = cwd
        .canonicalize()
        .map_err(|_| "Pi project is unavailable")?;
    let recorded = Path::new(saved)
        .canonicalize()
        .map_err(|_| "Pi project is unavailable")?;
    if header["type"] != "session" || recorded != current {
        return Err("Pi session belongs to a different project".into());
    }
    Ok(())
}

// Author: Jeff.Liu.
#[cfg(test)]
mod tests {
    use super::super::*;
    fn launch() -> AgentLaunch {
        serde_json::from_value(serde_json::json!({"adapter":"pi","mode":"interactive","extra_args":"--yam-small native/small --yam-strong native/strong","prompt":null})).unwrap()
    }
    #[test]
    fn pi_rejects_gemini_models_that_the_agy_connection_cannot_launch() {
        let binding = serde_json::json!({
            "adapter":"agy","model":"models/gemini-pro",
            "provider":{"id":"gemini","model":"models/gemini-pro","base_url":"https://example.invalid","api_key_env":"TEST_KEY"}
        });
        let launch: crate::AgentLaunch = serde_json::from_value(serde_json::json!({
            "adapter":"pi","mode":"interactive","extra_args":format!("--yam-delegate-connection '{binding}'"),"prompt":null
        })).unwrap();
        assert!(super::command(Path::new("pi"), &launch, false).is_err());
    }

    #[test]
    fn pi_delegate_connection_survives_resume_and_rejects_ambiguous_bindings() {
        let mut value = launch();
        let binding = r#"{"adapter":"codex","model":"vendor/m","provider":{"id":"custom","model":"vendor/m","base_url":"http://127.0.0.1:3425","api_key_env":null}}"#;
        value.extra_args = format!("--yam-delegate-connection '{binding}'");
        for resuming in [false, true] {
            let cmd = super::command(Path::new("/fake/pi"), &value, resuming).unwrap();
            assert!(cmd
                .get_argv()
                .windows(2)
                .any(|args| args[0] == "--yam-delegate-connection" && args[1] == binding));
        }
        for invalid in [
            format!("{0} {0}", value.extra_args),
            value.extra_args.replace("custom", "gemini"),
            value.extra_args.replace("api_key_env", "raw_key"),
        ] {
            value.extra_args = invalid;
            assert!(super::command(Path::new("/fake/pi"), &value, false).is_err());
        }
    }

    #[test]
    fn plain_pi_does_not_inject_routing_and_keeps_native_options() {
        let mut launch = launch();
        launch.extra_args = "--yam-routing-off --model native/small --thinking high".into();
        let start = super::command(Path::new("pi"), &launch, false).unwrap();
        assert_eq!(
            start.get_argv(),
            &["pi", "--model", "native/small", "--thinking", "high"]
        );
        assert_eq!(
            start.get_env("YAM_PI_ROUTING_OFF"),
            Some(std::ffi::OsStr::new("1"))
        );
        let resume = super::command(Path::new("pi"), &launch, true).unwrap();
        assert_eq!(resume.get_argv(), &["pi"]);
        assert_eq!(
            resume.get_env("YAM_PI_ROUTING_OFF"),
            Some(std::ffi::OsStr::new("1"))
        );
        launch.extra_args = "--yam-routing-off --yam-small native/small".into();
        assert!(super::command(Path::new("pi"), &launch, false).is_err());
        launch.extra_args = "--yam-routing-off --model yam/auto:high".into();
        assert!(super::command(Path::new("pi"), &launch, false).is_err());
    }

    #[test]
    fn pi_router_new_defaults_do_not_pin_magpie_subscription_models() {
        let mut l = launch();
        l.extra_args.clear();
        let b = super::command(Path::new("pi"), &l, false).unwrap();
        assert!(!b.get_argv().iter().any(|a| a == "--yam-gateway"));
        assert!(!b
            .get_argv()
            .iter()
            .any(|a| a == "--yam-small" || a == "--yam-strong"));
    }

    #[test]
    fn pi_router_launch_accepts_native_role_flags_without_changing_official_defaults() {
        let builder = agent_command(Path::new("pi"), &launch())
            .expect("Pi auto router is an installed adapter");
        assert!(builder
            .get_argv()
            .windows(2)
            .any(|a| a == ["--model", "yam/auto"]));
        assert!(builder
            .get_argv()
            .windows(2)
            .any(|a| a == ["--yam-strong", "native/strong"]));
        let mut official = launch();
        official.adapter = "codex".into();
        official.extra_args = "--model chosen -c model_reasoning_effort=high".into();
        let before = agent_command(Path::new("codex"), &official).unwrap();
        assert!(!before.get_argv().iter().any(|v| v == "yam/auto"));
    }
    #[test]
    fn pi_router_classifier_chain_is_preserved_at_launch_and_resume() {
        let mut launch = launch();
        let fallbacks = r#"["native/backup","native/last"]"#;
        launch.extra_args = format!(
            "--yam-classifier native/primary --yam-classifier-fallbacks '{fallbacks}' --yam-classifier-billing api"
        );
        for resuming in [false, true] {
            let builder = super::command(Path::new("pi"), &launch, resuming).unwrap();
            assert!(builder
                .get_argv()
                .windows(2)
                .any(|args| args == ["--yam-classifier-fallbacks", fallbacks]));
            assert!(builder
                .get_argv()
                .windows(2)
                .any(|args| args == ["--yam-classifier-billing", "api"]));
        }
    }
    #[test]
    fn pi_router_execution_backups_are_preserved_at_launch_and_resume() {
        let mut launch = launch();
        let fallbacks = r#"{"strong":["native/backup","native/last"]}"#;
        launch.extra_args =
            format!("--yam-strong native/primary --yam-execution-fallbacks '{fallbacks}'");
        for resuming in [false, true] {
            let builder = super::command(Path::new("pi"), &launch, resuming).unwrap();
            assert!(builder
                .get_argv()
                .windows(2)
                .any(|args| args == ["--yam-execution-fallbacks", fallbacks]));
        }
    }
    #[cfg(unix)]
    #[test]
    fn pi_runtime_probe_runs_while_catalog_lock_is_held() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("yam-pi-runtime-{}", next_session_id()));
        std::fs::create_dir(&root).unwrap();
        let executable = root.join("fake-pi");
        std::fs::write(
            &executable,
            "#!/bin/sh\nfor arg in \"$@\"; do\nif [ \"$arg\" = --yam-runtime-probe ]; then\nprintf '%s\\n' '{\"type\":\"yam_catalog\",\"runtime\":1}'\nexit 0\nfi\ndone\nexit 1\n",
        ).unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let catalog = super::CATALOG_PROBE.lock().unwrap();
        let result = super::validate_runtime(&executable, &root, &root);
        drop(catalog);
        std::fs::remove_dir_all(root).unwrap();
        assert_eq!(result, Ok(()));
    }
    #[cfg(unix)]
    #[test]
    fn pi_catalog_falls_back_for_metadata_only_without_blocking_on_verification() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("yam-pi-catalog-{}", next_session_id()));
        std::fs::create_dir(&root).unwrap();
        let executable = root.join("fake-pi");
        std::fs::write(
            &executable,
            "#!/bin/sh\nprintf '%s\\n' '{\"type\":\"yam_catalog\",\"runtime\":1,\"probe\":{\"ok\":true},\"models\":[{\"key\":\"magpie/vendor/model\",\"levels\":[\"high\"]}]}'\n",
        ).unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let missing = root.join("missing-project");
        let lock = super::CATALOG_PROBE.lock().unwrap();
        let result = super::probe_catalog(&executable, &root, None, &missing, None, false);
        drop(lock);
        let runtime = super::validate_runtime(&executable, &root, &missing);
        let verification = super::probe_catalog(
            &executable,
            &root,
            None,
            &missing,
            Some("magpie/vendor/model"),
            false,
        );
        std::fs::remove_dir_all(root).unwrap();
        assert_eq!(result.unwrap()["models"][0]["key"], "magpie/vendor/model");
        assert!(runtime.is_err());
        assert!(verification.unwrap_err().contains("Working directory"));
    }
    #[test]
    fn pi_router_rules_flag_is_literal_and_rules_module_is_staged() {
        let mut l = launch();
        l.extra_args =
            "--yam-small native/small --yam-strong native/strong --yam-rules '{\"v\":1}'".into();
        let builder = agent_command(Path::new("pi"), &l).unwrap();
        assert!(builder
            .get_argv()
            .windows(2)
            .any(|a| a == ["--yam-rules", "{\"v\":1}"]));
        let root = std::env::temp_dir().join(format!("yam-pi-rules-{}", next_session_id()));
        let entry = super::stage(&root).unwrap();
        assert!(entry.parent().unwrap().join("task-rules.mjs").is_file());
        assert!(entry.parent().unwrap().join("failure.mjs").is_file());
        assert!(entry.parent().unwrap().join("model-label.mjs").is_file());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn routing_review_pi_inline_model_effort_and_native_defaults_are_not_overridden() {
        for choice in ["native/strong:high", "native/strong"] {
            let mut l = launch();
            l.extra_args =
                format!("--model {choice} --yam-small native/small --yam-strong native/strong");
            let b = agent_command(Path::new("pi"), &l).unwrap();
            assert!(
                !b.get_argv().iter().any(|a| a == "--thinking"),
                "explicit physical model owns its native effort default"
            );
        }
    }
    #[test]
    fn pi_router_explicit_model_and_effort_are_preserved() {
        let mut manual = launch();
        manual.extra_args = "--model native/strong --thinking max".into();
        let b = agent_command(Path::new("pi"), &manual).unwrap();
        assert_eq!(b.get_argv().iter().filter(|a| *a == "--model").count(), 1);
        assert!(b.get_argv().windows(2).any(|a| a == ["--thinking", "max"]));
    }
    #[test]
    fn pi_router_native_session_restore_reads_normal_pi_permissions_and_rejects_wrong_project() {
        let root = std::env::temp_dir().join(format!("yam-pi-{}", next_session_id()));
        std::fs::create_dir_all(root.join("pi-sessions")).unwrap();
        let id = "01234567-1234-1234-1234-0123456789ab";
        let file = super::session_file(&root, id).unwrap();
        let project = root.join("project");
        std::fs::create_dir(&project).unwrap();
        std::fs::write(
            &file,
            format!("{}\n", serde_json::json!({"type":"session","cwd":project})),
        )
        .unwrap();
        assert!(super::validate_session(&root, id, &project).is_ok());
        assert!(super::validate_session(&root, id, Path::new("/other")).is_err());
        let physical = project.canonicalize().unwrap();
        std::fs::write(
            &file,
            format!("{}\n", serde_json::json!({"type":"session","cwd":physical})),
        )
        .unwrap();
        #[cfg(unix)]
        {
            let alias = root.join("alias");
            std::os::unix::fs::symlink(&project, &alias).unwrap();
            assert!(super::validate_session(&root, id, &alias).is_ok());
        }
        std::fs::write(&file, vec![b'x'; 65537]).unwrap();
        assert!(super::validate_session(&root, id, &project).is_err());
        assert!(super::validate_session(&root, "../escape", Path::new("/repo")).is_err());
        std::fs::remove_file(&file).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("/etc/passwd", &file).unwrap();
            assert!(super::validate_session(&root, id, Path::new("/repo")).is_err());
        }
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn pi_router_resume_does_not_reapply_startup_selection_over_native_locks() {
        let mut l = launch();
        l.extra_args="--model native/small --thinking low --yam-small native/small --yam-strong native/strong".into();
        let b =
            resume_command(Path::new("pi"), &l, "01234567-1234-1234-1234-0123456789ab").unwrap();
        assert!(!b
            .get_argv()
            .iter()
            .any(|a| a == "--model" || a == "--thinking"));
        assert!(b.get_argv().iter().any(|a| a == "--yam-strong"));
    }
    #[test]
    fn pi_router_cannot_override_owned_session_or_disable_its_extension() {
        for args in [
            "--no-extensions",
            "--session /other",
            "--mode rpc",
            "--no-session",
        ] {
            let mut bad = launch();
            bad.extra_args = args.into();
            assert!(agent_command(Path::new("pi"), &bad).is_err(), "{args}");
        }
    }
}

// Private per-runtime descriptor; the frontend receives only its public state.
pub(super) fn control_file(root: &Path, id: &str) -> Result<PathBuf, String> {
    if !id.starts_with("s-")
        || id.len() > 128
        || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err("Invalid Pi runtime identity".into());
    }
    let directory = root.join("pi-controls");
    crate::background::private_root(&directory)?;
    Ok(directory.join(format!("{id}.json")))
}
fn descriptor(root: &Path, id: &str, generation: &str) -> Result<serde_json::Value, String> {
    let path = control_file(root, id)?;
    let mut bytes = Vec::new();
    crate::background::private_file(&path, false)?
        .take(65537)
        .read_to_end(&mut bytes)
        .map_err(|_| "Cannot read Pi state")?;
    if bytes.len() > 65536 {
        return Err("Pi state exceeds limit".into());
    }
    let value: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|_| "Invalid Pi state")?;
    if value["v"] != 1
        || value["state"]["generation"].as_str() != Some(generation)
        || !value["token"]
            .as_str()
            .is_some_and(|t| t.len() == 64 && t.bytes().all(|b| b.is_ascii_hexdigit()))
        || value["port"].as_u64().is_none_or(|p| p == 0 || p > 65535)
        || value["state"]["revision"].as_u64().is_none()
    {
        return Err("Pi state does not match this runtime generation".into());
    }
    Ok(value)
}
pub(super) fn read_state(
    root: &Path,
    record: &crate::SessionRecord,
) -> Result<serde_json::Value, String> {
    require_pi(record)?;
    let path = control_file(root, &record.summary.session_id)?;
    let state = if path.try_exists().map_err(|_| "Cannot inspect Pi state")? {
        descriptor(root, &record.summary.session_id, &record.agent.generation)?["state"].clone()
    } else {
        serde_json::Value::Null
    };
    Ok(
        serde_json::json!({"active":(["starting","running"].contains(&record.status.as_str())),"state":state}),
    )
}
fn require_pi(record: &crate::SessionRecord) -> Result<(), String> {
    if !record
        .summary
        .launch
        .as_ref()
        .is_some_and(|l| l.adapter == "pi" || crate::codex_routing::route(l).is_some())
    {
        return Err("Session is not a Pi runtime".into());
    }
    Ok(())
}
pub(super) fn control_request(
    root: &Path,
    record: &crate::SessionRecord,
    generation: &str,
    request: serde_json::Value,
) -> Result<serde_json::Value, String> {
    control_request_inner(root, record, generation, request, false)
}

pub(super) fn conversation_request(
    root: &Path,
    record: &crate::SessionRecord,
    generation: &str,
    request: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let agent = &record.agent;
    let action = request["action"].as_str();
    let managed_codex = record
        .summary
        .launch
        .as_ref()
        .is_some_and(|launch| crate::codex_routing::route(launch).is_some());
    let managed_native_chat = record
        .summary
        .launch
        .as_ref()
        .is_some_and(super::cli_conversation::enabled);
    // Piped CLIs admit input inside their native bridge. A missed owner event cannot leave them busy.
    let may_send = !agent.route_pending
        && (managed_native_chat
            || matches!(
                agent.phase.as_str(),
                "idle" | "response_finished" | "interrupted"
            )
            || (managed_codex && agent.phase == "failed"));

    if !(matches!(
        action,
        Some(
            "conversation-state"
                | "conversation-send"
                | "conversation-config"
                | "conversation-interrupt"
        )
    ) || ((managed_codex || managed_native_chat) && action == Some("conversation-approval")))
        || record.summary.ssh.is_some()
        || !record.summary.launch.as_ref().is_some_and(|launch| {
            (matches!(launch.adapter.as_str(), "pi" | "omp")
                || managed_codex
                || managed_native_chat)
                && launch.mode == "interactive"
        })
        || agent.integration != "connected"
        || agent.agent_session_id.as_deref() != request["data"]["nativeId"].as_str()
        || agent.agent_session_id.is_none()
        || agent.phase == "shell"
        || (matches!(action, Some("conversation-send" | "conversation-config")) && !may_send)
    {
        return Ok(serde_json::json!({"rejected":true}));
    }
    let mut result = control_request_inner(root, record, generation, request, true)?;
    if !may_send && result.get("ready").is_some() {
        result["ready"] = false.into();
    }
    Ok(result)
}

fn control_request_inner(
    root: &Path,
    record: &crate::SessionRecord,
    generation: &str,
    request: serde_json::Value,
    conversation: bool,
) -> Result<serde_json::Value, String> {
    use std::net::{Shutdown, SocketAddr, TcpStream};
    use std::time::Duration;
    let control_failure = |sent: bool| {
        serde_json::json!({"controlFailure":{
            "category":if sent {"unknown"} else {"connection"},
            "stage":"control",
            "code":if sent {"control-result-unknown"} else {"control-unavailable"},
            "dispatch":if sent {"unknown"} else {"not-started"},
            "nextAction":"refresh-state"
        }})
    };
    if !conversation {
        require_pi(record)?;
    }
    if record.status != "running" || record.agent.generation != generation {
        return Err("Pi runtime ended or changed; refresh before changing routing".into());
    }
    let object = request.as_object().ok_or("Invalid Pi control")?;
    if object
        .keys()
        .any(|k| !["action", "revision", "data"].contains(&k.as_str()))
        || (!conversation
            && (request["revision"].as_u64().is_none()
                || ![
                    "set",
                    "reset",
                    "retry",
                    "catalog",
                    "rules",
                    "preview",
                    "native-recovery",
                    "native-reset",
                    "mode",
                ]
                .contains(&request["action"].as_str().unwrap_or(""))))
        || request.to_string().len() > 32768
    {
        return Err("Invalid Pi control".into());
    }
    let value = descriptor(root, &record.summary.session_id, generation)?;
    let address = SocketAddr::from((
        [127, 0, 0, 1],
        value["port"].as_u64().ok_or("Invalid Pi control port")? as u16,
    ));
    let mut stream = match TcpStream::connect_timeout(&address, Duration::from_secs(2)) {
        Ok(stream) => stream,
        Err(_) => return Ok(control_failure(false)),
    };
    if stream
        .set_read_timeout(Some(Duration::from_secs(18)))
        .is_err()
        || stream
            .set_write_timeout(Some(Duration::from_secs(2)))
            .is_err()
    {
        return Ok(control_failure(false));
    }
    let mut wire = request;
    wire["token"] = value["token"].clone();
    wire["generation"] = generation.into();
    // Once sending begins, even a rejection can follow a mutation whose publication failed.
    if stream
        .write_all(wire.to_string().as_bytes())
        .and_then(|_| stream.shutdown(Shutdown::Write))
        .is_err()
    {
        return Ok(control_failure(true));
    }
    let mut bytes = Vec::new();
    if stream
        .take(2 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return Ok(control_failure(true));
    }
    if bytes.len() > 2 * 1024 * 1024 {
        return Ok(control_failure(true));
    }
    let response: serde_json::Value = match serde_json::from_slice(&bytes) {
        Ok(response) => response,
        Err(_) => return Ok(control_failure(true)),
    };
    if response["ok"] != true
        || response["state"]["generation"] != generation
        || response["state"]["revision"].as_u64().is_none()
    {
        return Ok(control_failure(true));
    }
    // Never forward arbitrary fields (including a descriptor credential) to the webview.
    if conversation {
        return Ok(response["conversation"].clone());
    }
    Ok(serde_json::json!({"state":response["state"],"models":response["models"]}))
}
static CATALOG_PROBE: std::sync::Mutex<()> = std::sync::Mutex::new(());
fn set_probe_codex(command: &mut std::process::Command, executable: Option<&Path>) {
    if let Some(executable) = executable {
        command.env("YAM_CODEX_EXECUTABLE", executable);
    }
}
fn validate_probe_model(model: Option<&str>) -> Result<(), String> {
    if let Some(value) = model {
        let Some((provider, id)) = value.split_once('/') else {
            return Err("Invalid Pi setup model".into());
        };
        if provider.is_empty()
            || id.is_empty()
            || value.len() > 512
            || value.chars().any(|c| c.is_whitespace() || c.is_control())
        {
            return Err("Invalid Pi setup model".into());
        }
    }
    Ok(())
}
pub(super) fn catalog(
    root: &Path,
    gateway: Option<&str>,
    cwd: &Path,
    probe_model: Option<&str>,
) -> Result<serde_json::Value, String> {
    let exe = crate::find_executable("pi").ok_or("Pi executable unavailable")?;
    probe_catalog(&exe, root, gateway, cwd, probe_model, false)
}
pub(super) fn validate_runtime(executable: &Path, root: &Path, cwd: &Path) -> Result<(), String> {
    let value = probe_catalog(executable, root, None, cwd, None, true)?;
    if value["runtime"] != 1 {
        return Err(
            "Pi did not confirm the required YAM routing APIs; update or configure Pi and retry"
                .into(),
        );
    }
    Ok(())
}
fn probe_catalog(
    exe: &Path,
    root: &Path,
    gateway: Option<&str>,
    cwd: &Path,
    probe_model: Option<&str>,
    runtime_only: bool,
) -> Result<serde_json::Value, String> {
    use std::{
        io::{BufRead, BufReader},
        process::{Command, Stdio},
        sync::mpsc,
        time::Duration,
    };
    if gateway.is_some_and(|s| s.len() > 2048 || s.chars().any(char::is_control)) {
        return Err("Invalid Pi gateway".into());
    }
    validate_probe_model(probe_model)?;
    let use_default_directory = !runtime_only && probe_model.is_none() && !cwd.is_dir();
    let cwd = if use_default_directory { root } else { cwd };
    crate::validate_working_directory(&cwd.to_string_lossy())?;
    let _probe = if probe_model.is_some() {
        Some(
            CATALOG_PROBE
                .try_lock()
                .map_err(|_| "A Pi catalog check is already running; retry shortly")?,
        )
    } else {
        None
    };
    let entry = stage(root)?;
    let mut command = Command::new(exe);
    command
        .args([
            "--mode",
            "rpc",
            "--no-extensions",
            "--no-skills",
            "--no-context-files",
            "--no-prompt-templates",
            "--offline",
            "--no-session",
            "--extension",
        ])
        .arg(entry)
        .arg(if runtime_only {
            "--yam-runtime-probe"
        } else {
            "--yam-catalog-probe"
        })
        .current_dir(cwd)
        .env("PATH", crate::agent_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("YAM_") {
            command.env_remove(key);
        }
    }
    if !runtime_only {
        set_probe_codex(&mut command, crate::find_executable("codex").as_deref());
    }
    if let Some(gateway) = gateway {
        command.args(["--yam-gateway", gateway]);
    }
    if let Some(model) = probe_model {
        command.args(["--yam-setup-model", model]);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command
        .spawn()
        .map_err(|_| "Cannot start Pi catalog preflight")?;
    #[cfg(windows)]
    let job = super::agent_bridge::attach_query_job(&mut child)?;
    let output = child.stdout.take().ok_or("Pi catalog output unavailable")?;
    let (sender, receiver) = mpsc::sync_channel(1);
    let reader = std::thread::spawn(move || {
        for line in BufReader::new(output.take(2 * 1024 * 1024)).lines() {
            let Ok(line) = line else { break };
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) {
                let value =
                    if value["type"] == "extension_ui_request" && value["method"] == "notify" {
                        serde_json::from_str(value["message"].as_str().unwrap_or(""))
                            .unwrap_or(serde_json::Value::Null)
                    } else {
                        value
                    };
                if value["type"] == "yam_catalog" {
                    let _ = sender.send(value);
                    return;
                }
            }
        }
    });
    let result = receiver
        .recv_timeout(Duration::from_secs(if probe_model.is_some() {
            60
        } else {
            18
        }))
        .map_err(|_| "Pi catalog unavailable or timed out".to_string());
    #[cfg(unix)]
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    let _ = child.kill();
    #[cfg(windows)]
    drop(job);
    let _ = child.wait();
    let _ = reader.join();
    let value = result?;
    if let Some(error) = value["error"].as_str() {
        return Err(error.to_string());
    }
    if runtime_only {
        return Ok(value);
    }
    let models = value["models"].as_array().ok_or("Invalid Pi catalog")?;
    if models.len() > 4096
        || models.iter().any(|m| {
            m["key"]
                .as_str()
                .is_none_or(|k| k.encode_utf16().count() > 512)
                || !m["levels"].is_array()
        })
    {
        return Err("Invalid Pi catalog".into());
    }
    if probe_model.is_some() && !value["probe"]["ok"].is_boolean() {
        return Err("Pi model verification returned an invalid result".into());
    }
    Ok(
        serde_json::json!({"models":models,"preferred":value["preferred"].as_str(),"warning":value["warning"].as_str(),"probe":value.get("probe"),"runtime":value["runtime"],"used_default_directory":use_default_directory}),
    )
}

#[cfg(test)]
mod control_tests {
    use super::*;
    #[test]
    fn setup_probe_rejects_unbounded_or_non_model_inputs() {
        assert!(validate_probe_model(Some("yam-codex/gpt-6.1-sol")).is_ok());
        assert!(validate_probe_model(None).is_ok());
        for invalid in ["", "x", "--model", "p/", "/m", "p/a b", "p/\n"] {
            assert!(validate_probe_model(Some(invalid)).is_err(), "{invalid:?}");
        }
    }
    #[test]
    fn setup_probe_passes_discovered_codex_to_pi_without_requiring_shell_environment() {
        let mut command = std::process::Command::new("pi");
        set_probe_codex(&mut command, Some(Path::new("/opt/codex")));
        assert_eq!(
            command
                .get_envs()
                .find(|(key, _)| *key == "YAM_CODEX_EXECUTABLE")
                .and_then(|(_, value)| value),
            Some(std::ffi::OsStr::new("/opt/codex"))
        );
    }
    #[test]
    fn pi_control_descriptor_rejects_generation_links_and_oversize_without_exposing_secret() {
        let root = std::env::temp_dir().join(format!(
            "yam-pi-control-{}",
            crate::gemini_resume::new_id().unwrap()
        ));
        let path = control_file(&root, "s-pi-test").unwrap();
        let mut file = crate::background::private_file(&path, true).unwrap();
        let state = serde_json::json!({"v":1,"port":12345,"token":"a".repeat(64),"state":{"revision":1,"generation":"g"}});
        file.write_all(state.to_string().as_bytes()).unwrap();
        drop(file);
        assert!(descriptor(&root, "s-pi-test", "g").is_ok());
        assert!(descriptor(&root, "s-pi-test", "other").is_err());
        assert!(control_file(&root, "../escaped").is_err());
        std::fs::write(&path, vec![b'x'; 65537]).unwrap();
        assert!(descriptor(&root, "s-pi-test", "g").is_err());
        std::fs::remove_file(&path).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("/dev/null", &path).unwrap();
            assert!(descriptor(&root, "s-pi-test", "g").is_err());
        }
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn pi_owner_control_is_scoped_bounded_and_never_returns_descriptor_credentials() {
        use std::net::TcpListener;
        let root = std::env::temp_dir().join(format!(
            "yam-pi-control-wire-{}",
            crate::gemini_resume::new_id().unwrap()
        ));
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let token = "a".repeat(64);
        let path = control_file(&root, "s-pi-wire").unwrap();
        let descriptor = serde_json::json!({"v":1,"port":listener.local_addr().unwrap().port(),"token":token,"state":{"generation":"g","revision":1}});
        crate::background::private_file(&path, true)
            .unwrap()
            .write_all(descriptor.to_string().as_bytes())
            .unwrap();
        let agent = crate::agent_events::AgentState {
            generation: "g".into(),
            ..Default::default()
        };
        let mut record:crate::SessionRecord=serde_json::from_value(serde_json::json!({"summary":{"session_id":"s-pi-wire","cwd":"/tmp","command":null,"status":"running","launch":{"adapter":"pi","mode":"interactive","extra_args":"","prompt":null}},"status":"running","exit_code":null,"reason":null,"started_at":0,"ended_at":null,"agent":agent})).unwrap();
        assert_eq!(read_state(&root, &record).unwrap()["active"], true);
        let request =
            serde_json::json!({"action":"preview","revision":1,"data":{"text":"\0".repeat(4000)}});
        assert!(control_request(&root, &record, "old", request.clone()).is_err());
        assert!(control_request(
            &root,
            &record,
            "g",
            serde_json::json!({"action":"execute","revision":1})
        )
        .is_err());
        record.status = "stopped".into();
        assert!(control_request(&root, &record, "g", request.clone()).is_err());
        record.status = "running".into();
        let worker = std::thread::spawn(move || {
            for action in ["preview", "native-recovery", "native-reset"] {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(std::time::Duration::from_secs(2)))
                    .unwrap();
                let mut raw = String::new();
                stream.read_to_string(&mut raw).unwrap();
                let wire: serde_json::Value = serde_json::from_str(&raw).unwrap();
                assert_eq!(wire["token"], token);
                assert_eq!(wire["generation"], "g");
                assert_eq!(wire["action"], action);
                stream.write_all(serde_json::json!({"ok":true,"token":token,"state":{"generation":"g","revision":2},"models":[]}).to_string().as_bytes()).unwrap();
            }
        });
        let reply = control_request(&root, &record, "g", request).unwrap();
        assert!(reply.get("token").is_none());
        assert_eq!(reply["state"]["revision"], 2);
        for action in ["native-recovery", "native-reset"] {
            let request = serde_json::json!({"action":action,"revision":1,"data":{"receiptId":"receipt-current","confirmed":true}});
            assert!(control_request(&root, &record, "old", request.clone()).is_err());
            record.status = "stopped".into();
            assert!(control_request(&root, &record, "g", request.clone()).is_err());
            record.status = "running".into();
            let reply = control_request(&root, &record, "g", request).unwrap();
            assert!(reply.get("token").is_none());
        }
        worker.join().unwrap();
        record.summary.launch = None;
        assert!(read_state(&root, &record).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn pi_conversation_uses_owned_live_identity_and_returns_only_the_conversation_result() {
        use std::net::TcpListener;
        let root = std::env::temp_dir().join(format!(
            "yam-pi-conversation-{}",
            crate::gemini_resume::new_id().unwrap()
        ));
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let token = "a".repeat(64);
        let path = control_file(&root, "s-pi-chat").unwrap();
        let descriptor = serde_json::json!({"v":1,"port":listener.local_addr().unwrap().port(),"token":token,"state":{"generation":"g","revision":1}});
        crate::background::private_file(&path, true)
            .unwrap()
            .write_all(descriptor.to_string().as_bytes())
            .unwrap();
        let mut record: crate::SessionRecord = serde_json::from_value(serde_json::json!({"summary":{"session_id":"s-pi-chat","cwd":"/tmp","status":"running","launch":{"adapter":"pi","mode":"interactive","extra_args":""}},"status":"running","started_at":0})).unwrap();
        record.agent.generation = "g".into();
        record.agent.integration = "connected".into();
        record.agent.phase = "shell".into();
        record.agent.agent_session_id = Some("native".into());
        let request = serde_json::json!({"action":"conversation-send","data":{"nativeId":"native","requestId":"request","text":"你好"}});
        assert_eq!(
            conversation_request(&root, &record, "g", request.clone()).unwrap()["rejected"],
            true
        );
        record.agent.phase = "idle".into();
        assert!(conversation_request(&root, &record, "old", request.clone()).is_err());
        let mut foreign = request.clone();
        foreign["data"]["nativeId"] = "foreign".into();
        assert_eq!(
            conversation_request(&root, &record, "g", foreign).unwrap()["rejected"],
            true
        );
        assert!(control_request(&root, &record, "g", request.clone()).is_err());
        let worker = std::thread::spawn(move || {
            for _ in 0..4 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut bytes = String::new();
                stream
                    .set_read_timeout(Some(std::time::Duration::from_secs(2)))
                    .unwrap();
                stream.read_to_string(&mut bytes).unwrap();
                let wire: serde_json::Value = serde_json::from_str(&bytes).unwrap();
                assert_eq!(wire["token"], token);
                assert_eq!(wire["data"]["text"], "你好");
                let response = serde_json::json!({"ok":true,"token":token,"state":{"generation":"g","revision":2},"conversation":{"receipt":"pending"}});
                stream.write_all(response.to_string().as_bytes()).unwrap();
            }
        });
        assert_eq!(
            conversation_request(&root, &record, "g", request.clone()).unwrap(),
            serde_json::json!({"receipt":"pending"})
        );
        for adapter in ["claude", "gemini", "opencode"] {
            let launch = record.summary.launch.as_mut().unwrap();
            launch.adapter = adapter.into();
            launch.extra_args = "--yam-chat".into();
            record.agent.phase = "working".into();
            assert_eq!(
                conversation_request(&root, &record, "g", request.clone()).unwrap(),
                serde_json::json!({"receipt":"pending"})
            );
        }
        worker.join().unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn pi_router_control_failure_distinguishes_pre_send_from_unknown_after_send() {
        use std::net::TcpListener;
        let root = std::env::temp_dir().join(format!(
            "yam-pi-failure-{}",
            crate::gemini_resume::new_id().unwrap()
        ));
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let path = control_file(&root, "s-pi-failure").unwrap();
        let token = "b".repeat(64);
        let descriptor = serde_json::json!({"v":1,"port":address.port(),"token":token,"state":{"generation":"g","revision":1}});
        crate::background::private_file(&path, true)
            .unwrap()
            .write_all(descriptor.to_string().as_bytes())
            .unwrap();
        let agent = crate::agent_events::AgentState {
            generation: "g".into(),
            ..Default::default()
        };
        let record: crate::SessionRecord = serde_json::from_value(serde_json::json!({"summary":{"session_id":"s-pi-failure","cwd":"/tmp","command":null,"status":"running","launch":{"adapter":"pi","mode":"interactive","extra_args":"","prompt":null}},"status":"running","exit_code":null,"reason":null,"started_at":0,"ended_at":null,"agent":agent})).unwrap();
        let replies = ["not json".to_string(), serde_json::json!({"ok":false,"error":"PRIVATE_TOKEN","token":token}).to_string(), serde_json::json!({"ok":true,"state":{"generation":"other","revision":2},"token":token}).to_string(), String::new()];
        let worker = std::thread::spawn(move || {
            for reply in replies {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(std::time::Duration::from_secs(2)))
                    .unwrap();
                let mut wire = String::new();
                stream.read_to_string(&mut wire).unwrap();
                stream.write_all(reply.as_bytes()).unwrap();
            }
        });
        for _ in 0..4 {
            let reply = control_request(
                &root,
                &record,
                "g",
                serde_json::json!({"action":"reset","revision":1}),
            )
            .unwrap();
            assert_eq!(reply["controlFailure"]["code"], "control-result-unknown");
            assert_eq!(reply["controlFailure"]["dispatch"], "unknown");
            assert_eq!(reply["controlFailure"]["nextAction"], "refresh-state");
            assert!(!reply.to_string().contains("PRIVATE_TOKEN"));
            assert!(!reply.to_string().contains("bbbbbbbb"));
            assert!(reply.get("state").is_none());
        }
        worker.join().unwrap();
        let reply = control_request(
            &root,
            &record,
            "g",
            serde_json::json!({"action":"reset","revision":1}),
        )
        .unwrap();
        assert_eq!(reply["controlFailure"]["code"], "control-unavailable");
        assert_eq!(reply["controlFailure"]["dispatch"], "not-started");
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn pi_structured_effort_does_not_inject_off_and_literal_values_are_not_options() {
        let launch = |extra_args: &str| {
            serde_json::from_value::<crate::AgentLaunch>(serde_json::json!({"adapter":"pi","mode":"interactive","extra_args":extra_args,"prompt":null})).unwrap()
        };
        let controlled = command(Path::new("pi"), &launch("--yam-effort auto"), false).unwrap();
        assert!(!controlled.get_argv().iter().any(|a| a == "--thinking"));
        let explicit = command(Path::new("pi"), &launch("--thinking off"), false).unwrap();
        assert_eq!(
            explicit.get_env("YAM_PI_EXPLICIT_THINKING"),
            Some(std::ffi::OsStr::new("1"))
        );
        let literal = command(
            Path::new("pi"),
            &launch("--append-system-prompt --model"),
            false,
        )
        .unwrap();
        assert!(literal.get_argv().iter().any(|a| a == "yam/auto"));
        assert_eq!(
            literal.get_env("YAM_PI_EXPLICIT_THINKING"),
            Some(std::ffi::OsStr::new("0"))
        );
    }
}
