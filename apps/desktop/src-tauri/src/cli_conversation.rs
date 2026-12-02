// Author: Jeff.Liu. Stage the local CLI conversation bridges in the owner's private directory.
use portable_pty::CommandBuilder;
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    path::Path,
};

pub(super) fn enabled(launch: &super::AgentLaunch) -> bool {
    matches!(
        launch.adapter.as_str(),
        "claude" | "gemini" | "opencode" | "dsh" | "agy"
    ) && launch.mode == "interactive"
        && super::parse_agent_args(&launch.extra_args)
            .is_ok_and(|args| args.iter().any(|arg| arg == "--yam-chat"))
}

pub(super) fn validate_args(adapter: &str, args: &[String]) -> Result<(), String> {
    if adapter == "agy"
        && matches!(args, [flag, model, settings, value]
        if flag == "--model" && settings == "--settings" && value == r#"{"modelProvider":""}"#
        && model.len() <= 200 && model.starts_with(|ch: char| ch.is_ascii_alphanumeric())
        && model.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)))
    {
        return Ok(());
    }
    if matches!(adapter, "opencode" | "dsh" | "agy") && !args.is_empty() {
        return Err(
            "This conversation uses the CLI configuration; remove additional launch arguments"
                .into(),
        );
    }
    for arg in args.chunks(2) {
        match arg {
            [name, value]
                if (name == "--model" || adapter == "claude" && name == "--effort")
                    && !value.starts_with('-') => {}
            [name, value]
                if adapter == "claude"
                    && name == "--permission-mode"
                    && matches!(value.as_str(), "default" | "plan" | "acceptEdits") => {}
            _ => return Err("Unsupported argument for the native conversation view".into()),
        }
    }
    Ok(())
}

pub(super) fn valid_opencode_id(id: &str) -> bool {
    id.strip_prefix("ses_").is_some_and(|suffix| {
        !suffix.is_empty()
            && suffix.len() <= 100
            && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())
    })
}

pub(super) fn wrap(
    builder: &mut CommandBuilder,
    node: &Path,
    root: &Path,
    session_id: &str,
    adapter: &str,
    native_id: Option<&str>,
    generation: &str,
) -> Result<(), String> {
    static STAGE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = STAGE
        .lock()
        .map_err(|_| "CLI conversation staging unavailable")?;
    let scripts = [
        (
            "claude-conversation.mjs",
            include_str!("../pi/claude-conversation.mjs"),
        ),
        (
            "acp-conversation.mjs",
            include_str!("../pi/acp-conversation.mjs"),
        ),
        ("conversation.mjs", include_str!("../pi/conversation.mjs")),
        ("control.mjs", include_str!("../pi/control.mjs")),
    ];
    let hash = Sha256::digest(
        scripts
            .iter()
            .map(|(_, code)| *code)
            .collect::<String>()
            .as_bytes(),
    );
    let parent = root.join("cli-conversation");
    super::background::private_root(&parent)?;
    let directory = parent.join(format!("{hash:x}"));
    super::background::private_root(&directory)?;
    for (name, code) in scripts {
        let path = directory.join(name);
        if path.exists() {
            let mut bytes = Vec::new();
            super::background::private_file(&path, false)?
                .take(code.len() as u64 + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| "Cannot read CLI conversation bridge")?;
            if bytes != code.as_bytes() {
                return Err("CLI conversation bridge changed".into());
            }
        } else {
            super::background::private_file(&path, true)?
                .write_all(code.as_bytes())
                .map_err(|_| "Cannot save CLI conversation bridge")?;
        }
    }
    let program = if adapter == "claude" {
        "claude-conversation.mjs"
    } else {
        "acp-conversation.mjs"
    };
    let mut prefix = vec![
        node.as_os_str().to_owned(),
        directory.join(program).into_os_string(),
    ];
    if adapter != "claude" {
        prefix.push(adapter.into());
        match adapter {
            "gemini" => builder.arg("--acp"),
            "dsh" => builder.args(["--profile", "acp"]),
            _ => builder.arg("acp"),
        }
    }
    builder.get_argv_mut().splice(0..0, prefix);
    builder.env_remove("NODE_OPTIONS");
    builder.env_remove("NODE_PATH");
    builder.env("YAM_CONVERSATION_NATIVE_ID", native_id.unwrap_or_default());
    builder.env("YAM_CONVERSATION_GENERATION", generation);
    builder.env(
        "YAM_CONVERSATION_FILE",
        super::pi_router::control_file(root, session_id)?,
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agy_acp_accepts_only_exact_picked_subscription_arguments() {
        let settings = r#"{"modelProvider":""}"#;
        for (model, config, accepted) in [
            ("gemini-3.5-flash", settings, true),
            ("--account", settings, false),
            ("model/foreign", settings, false),
            ("good-model", r#"{"modelProvider":"gemini"}"#, false),
        ] {
            let args = ["--model", model, "--settings", config].map(String::from);
            assert_eq!(super::validate_args("agy", &args).is_ok(), accepted);
            let mut extra = args.to_vec();
            extra.push("--conversation".into());
            assert!(super::validate_args("agy", &extra).is_err());
        }
    }

    #[test]
    fn staged_native_conversations_load_from_the_private_runtime_directory() {
        let root =
            std::env::temp_dir().join(format!("yam-chat-stage-{}", crate::next_session_id()));
        let run = || {
            let node = super::super::find_executable("node")
                .unwrap()
                .canonicalize()
                .unwrap();
            std::fs::create_dir_all(&root).unwrap();
            #[cfg(unix)]
            let private_node = {
                let path = root.join("private-node");
                std::os::unix::fs::symlink(&node, &path).unwrap();
                path
            };
            #[cfg(not(unix))]
            let private_node = node;
            for adapter in ["claude", "gemini", "opencode", "dsh", "agy"] {
                let mut builder = CommandBuilder::new("unused-fixture-cli");
                wrap(
                    &mut builder,
                    &private_node,
                    &root,
                    "s-fixture",
                    adapter,
                    None,
                    "fixture-generation",
                )
                .unwrap();
                let argv = builder.get_argv();
                if adapter == "agy" {
                    assert_eq!(&argv[2..], &["agy", "unused-fixture-cli", "acp"]);
                }
                assert_eq!(Path::new(&argv[0]), private_node);
                let entry = Path::new(&argv[1]);
                let output = std::process::Command::new(&argv[0])
                    .current_dir(entry.parent().unwrap())
                    .env_remove("NODE_OPTIONS")
                    .env("PATH", "")
                    .args([
                        "--input-type=module",
                        "-e",
                        "await import('./' + process.argv[2])",
                        "fixture-loader",
                    ])
                    .arg(entry.file_name().unwrap())
                    .output()
                    .unwrap();
                assert!(
                    output.status.success(),
                    "{adapter}: {}",
                    String::from_utf8_lossy(&output.stderr)
                );
            }
            let mut builder = CommandBuilder::new("unused-fixture-cli");
            wrap(
                &mut builder,
                &private_node,
                &root,
                "s-fixture",
                "claude",
                None,
                "fixture-generation",
            )
            .unwrap();
            let staged = Path::new(&builder.get_argv()[1]).with_file_name("conversation.mjs");
            std::fs::write(staged, "changed").unwrap();
            assert!(wrap(
                &mut builder,
                &private_node,
                &root,
                "s-fixture",
                "claude",
                None,
                "fixture-generation"
            )
            .is_err());
        };
        let result = std::panic::catch_unwind(run);
        std::fs::remove_dir_all(root).unwrap();
        if let Err(reason) = result {
            std::panic::resume_unwind(reason);
        }
    }

    #[test]
    fn native_chat_options_are_opt_in_and_fence_protocol_flags() {
        for adapter in ["claude", "gemini", "opencode", "dsh", "agy"] {
            let launch: super::super::AgentLaunch = serde_json::from_value(serde_json::json!({
                "adapter": adapter, "mode": "interactive", "extra_args": "--yam-chat"
            }))
            .unwrap();
            assert!(enabled(&launch), "{adapter}");
            assert!(validate_args(adapter, &[]).is_ok());
            assert!(validate_args(adapter, &["--prompt".into(), "fixture".into()]).is_err());
        }
        assert!(valid_opencode_id("ses_123Aa"));
        assert!(!valid_opencode_id("ses_../../file"));
        assert!(validate_args("dsh", &["--model".into(), "fixture".into()]).is_err());
    }
}
