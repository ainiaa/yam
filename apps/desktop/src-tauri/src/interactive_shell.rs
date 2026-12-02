// Author: Jeff.Liu. A terminal owns its Shell; each foreground Agent is a separate run.
use portable_pty::CommandBuilder;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    launch: super::AgentLaunch,
    argv: Vec<String>,
    env: BTreeMap<String, String>,
    root: PathBuf,
    cwd: PathBuf,
    terminal: String,
    prepared: super::agent_bridge::Prepared,
    #[serde(default)]
    run: Option<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct LaunchFile {
    terminal: String,
    initial: Option<Manifest>,
}
pub(super) struct Assets {
    directory: PathBuf,
    launch_template: Option<super::AgentLaunch>,
    _zsh: Option<super::zsh_directory_reporting::Assets>,
}
impl Drop for Assets {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.directory);
    }
}
fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn configured_launch(
    template: Option<&super::AgentLaunch>,
    adapter: &str,
    extra: &[String],
) -> Result<super::AgentLaunch, String> {
    if extra.len() > 250 || extra.iter().any(|s| s.len() > 65536 || s.contains('\0')) {
        return Err("Invalid interactive Agent options".into());
    }
    let mut launch = template
        .filter(|l| l.adapter == adapter && l.mode == "interactive")
        .cloned()
        .unwrap_or(super::AgentLaunch {
            omp: None,
            adapter: adapter.into(),
            mode: "interactive".into(),
            extra_args: String::new(),
            prompt: None,
            provider: None,
            codex: None,
            claude_context: None,
            env_refs: BTreeMap::new(),
        });
    launch.prompt = None;
    if adapter == "pi"
        && super::pi_router::launch_options(extra)
            .any(|(key, _)| key == "--yam-delegate-connection")
    {
        let saved = super::parse_agent_args(&launch.extra_args)?;
        launch.extra_args = super::pi_router::launch_options(&saved)
            .filter(|(key, _)| *key != "--yam-delegate-connection")
            .flat_map(|(_, words)| words.iter().map(|word| quote(word)))
            .collect::<Vec<_>>()
            .join(" ");
    }
    if !extra.is_empty() {
        launch.extra_args.push(' ');
        launch
            .extra_args
            .push_str(&extra.iter().map(|s| quote(s)).collect::<Vec<_>>().join(" "));
    }
    if launch.extra_args.len() > 65536 {
        return Err("Agent options are too large".into());
    }
    Ok(launch)
}

fn saved_resume_launch(
    saved: Option<&super::AgentLaunch>,
    adapter: &str,
    extra: &[String],
) -> Result<super::AgentLaunch, String> {
    let saved = saved
        .filter(|launch| launch.adapter == adapter && launch.mode == "interactive")
        .ok_or("No matching native conversation is available")?;
    let changes_connection = if adapter == "pi" {
        super::pi_router::launch_options(extra)
            .any(|(key, _)| matches!(key, "--model" | "--provider") || key.starts_with("--yam-"))
    } else {
        super::has_launch_model_override(adapter, extra)
    };
    if changes_connection
        || !extra.is_empty() && super::codex_context::uses_picked_subscription(saved)
    {
        return Err("Resume uses the model and connection selected for this conversation".into());
    }
    let launch = configured_launch(Some(saved), adapter, extra)?;
    if let Some(provider) = &launch.provider {
        provider.validate(adapter, &launch.extra_args)?;
    }
    Ok(launch)
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RecoveryEvidence {
    version: u8,
    terminal: String,
    generation: String,
    run: String,
    helper: u32,
    helper_identity: u64,
    members: BTreeMap<u32, u64>,
}
fn recovery_path(root: &Path, generation: &str, run: &str) -> Result<PathBuf, String> {
    if [generation, run]
        .iter()
        .any(|s| s.len() != 64 || !s.bytes().all(|c| c.is_ascii_hexdigit()))
    {
        return Err("Invalid recovery identity".into());
    }
    let base = root.join("interactive-shell-recovery");
    super::background::private_root(&base)?;
    Ok(base.join(format!("{generation}-{run}.json")))
}
fn write_recovery(root: &Path, proof: &RecoveryEvidence) -> Result<(), String> {
    use std::io::Write;
    let path = recovery_path(root, &proof.generation, &proof.run)?;
    let bytes = serde_json::to_vec(proof).map_err(|_| "Cannot encode recovery evidence")?;
    if bytes.len() > 512 * 1024 {
        return Err("Recovery evidence exceeds its budget; open a new terminal".into());
    }
    let mut file = super::background::private_file(&path, true)?;
    file.write_all(&bytes)
        .and_then(|_| file.sync_all())
        .map_err(|_| "Cannot save recovery evidence; open a new terminal".into())
}
#[cfg(unix)]
fn process_exists(pid: u32) -> bool {
    unsafe {
        libc::kill(pid as i32, 0) == 0
            || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }
}
#[cfg(unix)]
pub(super) fn recover(history: &super::HistoryStore, session: &str) -> Result<(), String> {
    use std::io::Read;
    let _guard = super::worktree_manager::start_guard()?;
    let record = history.get(session)?;
    if !matches!(record.status.as_str(), "starting" | "running") {
        return Err("Terminal is no longer running".into());
    }
    if record.agent.phase == "shell" {
        return Ok(());
    }
    let run = record
        .agent
        .process_run
        .as_deref()
        .ok_or("No verifiable Agent run; open a new terminal")?;
    let path = recovery_path(&history.root, &record.agent.generation, run)?;
    let mut bytes = vec![];
    super::background::private_file(&path, false)?
        .take(512 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Cannot read recovery evidence")?;
    if bytes.len() > 512 * 1024 {
        return Err("Recovery evidence exceeds its budget".into());
    }
    let proof: RecoveryEvidence = serde_json::from_slice(&bytes)
        .map_err(|_| "Invalid recovery evidence; open a new terminal")?;
    if proof.version != 1
        || proof.terminal != session
        || proof.generation != record.agent.generation
        || proof.run != run
        || proof.helper == 0
        || proof.helper > i32::MAX as u32
        || proof.helper_identity == 0
        || proof
            .members
            .iter()
            .any(|(pid, _)| *pid == 0 || *pid > i32::MAX as u32)
    {
        return Err("Recovery evidence does not match the current Agent run".into());
    }
    if super::memory::process_identity(proof.helper).is_some() || process_exists(proof.helper) {
        return Err(
            "Previous helper is still present or its PID was reused; recovery refused".into(),
        );
    }
    if process_rows()?
        .iter()
        .any(|(pid, _, group, zombie)| !zombie && (*pid == proof.helper || *group == proof.helper))
    {
        return Err("Previous Agent job is still present; stop it before recovery".into());
    }
    for (pid, stamp) in &proof.members {
        // Zero records an observed PID with no trusted identity: only its absence permits recovery.
        if *stamp == 0 {
            if process_exists(*pid) {
                return Err(
                    "An unidentified observed Agent PID is still present; recovery refused".into(),
                );
            }
            continue;
        }
        let identity = super::memory::process_identity(*pid);
        if identity == Some(*stamp) || (identity.is_none() && process_exists(*pid)) {
            return Err(
                "An observed Agent child is still present or cannot be verified; recovery refused"
                    .into(),
            );
        }
    }
    history.ingest_agent_run(
        session,
        &proof.generation,
        &super::agent_events::AgentEvent {
            kind: "ProcessExit".into(),
            agent_session_id: proof.generation.clone(),
            turn_id: Some(proof.run.clone()),
            permission_key: None,
            source: None,
        },
        Some(&proof.run),
    )?;
    let _ = std::fs::remove_file(path);
    Ok(())
}

#[cfg(unix)]
#[allow(clippy::too_many_arguments)]
fn shell(
    root: &Path,
    program: &Path,
    helper: &Path,
    manifest: &Path,
    adapter: &str,
    initial: bool,
    template: Option<&CommandBuilder>,
    reporting: (bool, bool),
) -> Result<
    (
        CommandBuilder,
        Option<super::zsh_directory_reporting::Assets>,
    ),
    String,
> {
    if !matches!(
        adapter,
        "pi" | "codex" | "claude" | "gemini" | "opencode" | "omp" | "dsh" | "agy"
    ) {
        return Err("Unsupported interactive Agent".into());
    }
    let helper = quote(helper.to_str().ok_or("Invalid helper path")?);
    let manifest = quote(manifest.to_str().ok_or("Invalid Agent launch path")?);
    let mut startup=format!("function yam-agent {{ local mode=${{1:-new}}; if (( $# )); then shift; fi; case \"$mode\" in new|resume|recover) ;; *) printf \"Usage: yam-agent new|resume|recover\\n\"; return 2;; esac; {helper} --yam-interactive-agent {manifest} \"$mode\" last -- \"$@\"; }}\n");
    for name in [
        "pi", "codex", "claude", "gemini", "opencode", "omp", "dsh", "agy",
    ] {
        startup.push_str(&format!("function {name} {{ case \"${{1-}}\" in --help|-h|--version|-v|-V) command {name} \"$@\";; *) {helper} --yam-interactive-agent {manifest} new {name} -- \"$@\";; esac; }}\n"));
    }
    startup.push_str(&format!(
        "function _yam_agent_initial {{ unset -f _yam_agent_initial; {}; return 0; }}\n",
        if initial {
            format!("{helper} --yam-interactive-agent {manifest} initial {adapter} --")
        } else {
            ":".into()
        }
    ));
    let mut builder = template
        .cloned()
        .unwrap_or_else(|| CommandBuilder::new(program));
    builder.env("PATH", super::agent_path());
    match program.file_name().and_then(|v| v.to_str()) {
        Some("zsh") => {
            if template.is_none() {
                builder.arg("-l");
            }
            builder.arg("-i");
            let assets = super::zsh_directory_reporting::prepare_agent(
                root,
                &mut builder,
                &startup,
                reporting.0,
                reporting.1,
            )
            .map_err(|_| "Cannot prepare interactive zsh")?;
            Ok((builder, Some(assets)))
        }
        Some("bash") => {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;
            let rc = root.join("agent.bashrc");
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&rc)
                .map_err(|e| e.to_string())?;
            let login =
                template.is_none_or(|b| b.get_argv().iter().any(|a| a == "-l" || a == "--login"));
            let configuration = if login {
                r#"[[ ! -r /etc/profile ]] || source /etc/profile
if [[ -r ~/.bash_profile ]]; then source ~/.bash_profile
elif [[ -r ~/.bash_login ]]; then source ~/.bash_login
elif [[ -r ~/.profile ]]; then source ~/.profile
fi"#
            } else {
                "[[ ! -r ~/.bashrc ]] || source ~/.bashrc"
            };
            // Bash establishes job control after rc processing; launch only at the first prompt.
            let first_prompt = if initial {
                r#"
_yam_saved_prompt=( "${PROMPT_COMMAND[@]-}" )
_yam_prompt_type=$(declare -p PROMPT_COMMAND 2>/dev/null || :)
_yam_prompt_array=0; case "$_yam_prompt_type" in 'declare -a'*) _yam_prompt_array=1;; esac
_yam_prompt_exported=0; case "${_yam_prompt_type%% PROMPT_COMMAND=*}" in *x*) _yam_prompt_exported=1;; esac
unset PROMPT_COMMAND
PROMPT_COMMAND=_yam_agent_first_prompt
function _yam_agent_first_prompt {
  unset PROMPT_COMMAND
  if (( _yam_prompt_array )); then PROMPT_COMMAND=( "${_yam_saved_prompt[@]}" ); else PROMPT_COMMAND=${_yam_saved_prompt[0]-}; fi
  if (( _yam_prompt_exported )); then export PROMPT_COMMAND; fi
  unset _yam_saved_prompt _yam_prompt_type _yam_prompt_array _yam_prompt_exported
  unset -f _yam_agent_first_prompt
  _yam_agent_initial
  local _yam_prompt
  for _yam_prompt in "${PROMPT_COMMAND[@]-}"; do if [[ -n $_yam_prompt ]]; then eval "$_yam_prompt"; fi; done
}
"#
            } else {
                "_yam_agent_initial\n"
            };
            write!(file, "{configuration}\n{startup}\n{first_prompt}\n")
                .map_err(|e| e.to_string())?;
            builder.get_argv_mut().truncate(1);
            builder.args(["--noprofile", "--rcfile"]);
            builder.arg(rc);
            builder.arg("-i");
            Ok((builder, None))
        }
        _ => Err("Interactive Agents require zsh or bash; choose a supported default Shell".into()),
    }
}

#[cfg(unix)]
pub(super) fn wrap(
    root: &Path,
    builder: CommandBuilder,
    launch: Option<&super::AgentLaunch>,
    prepared: Option<&super::agent_bridge::Prepared>,
    terminal: &str,
    reporting: (bool, bool),
) -> Result<(CommandBuilder, Assets), String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let base = root.join("interactive-shells");
    super::background::private_root(&base)?;
    let directory = base.join(super::agent_bridge::credential()?);
    super::background::private_root(&directory)?;
    let mut assets = Assets {
        directory,
        launch_template: launch.cloned(),
        _zsh: None,
    };
    let cwd: PathBuf = builder
        .get_cwd()
        .ok_or("Missing terminal directory")?
        .into();
    let initial = match (launch, prepared) {
        (Some(launch), Some(prepared)) => Some(Manifest {
            launch: launch.clone(),
            argv: builder
                .get_argv()
                .iter()
                .map(|a| {
                    a.to_str()
                        .map(str::to_string)
                        .ok_or("Agent arguments must be UTF-8")
                })
                .collect::<Result<_, _>>()?,
            env: builder
                .iter_extra_env_as_str()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            root: root.into(),
            cwd: cwd.clone(),
            terminal: terminal.into(),
            prepared: prepared.clone(),
            run: None,
        }),
        (None, None) => None,
        _ => return Err("Incomplete Agent launch".into()),
    };
    let default_adapter = launch.map_or("pi", |l| l.adapter.as_str());
    let mut manifest = LaunchFile {
        terminal: terminal.into(),
        initial,
    };
    if let Some(initial) = manifest.initial.as_mut() {
        omit_agy_credentials(initial);
    }
    let bytes = serde_json::to_vec(&manifest).map_err(|e| e.to_string())?;
    if bytes.len() > 2 * 1024 * 1024 {
        return Err("Interactive Agent configuration is too large".into());
    }
    let path = assets.directory.join("launch.json");
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .map_err(|e| e.to_string())?;
    file.write_all(&bytes).map_err(|e| e.to_string())?;
    let helper = std::env::current_exe().map_err(|e| e.to_string())?;
    let program = if launch.is_none() {
        builder.get_argv()[0].clone()
    } else {
        super::owner_default_shell()
    };
    let (mut shell, zsh) = shell(
        &assets.directory,
        Path::new(&program),
        &helper,
        &path,
        default_adapter,
        manifest.initial.is_some(),
        launch.is_none().then_some(&builder),
        reporting,
    )?;
    shell.cwd(&cwd);
    #[cfg(unix)]
    super::configure_terminal_environment(&mut shell);
    assets._zsh = zsh;
    Ok((shell, assets))
}
#[cfg(test)]
pub(super) fn initial_argv(builder: &CommandBuilder) -> Option<Vec<std::ffi::OsString>> {
    let path = builder
        .get_argv()
        .windows(2)
        .find(|a| a[0] == "--rcfile")
        .and_then(|a| Path::new(&a[1]).parent())
        .map(|p| p.join("launch.json"))
        .or_else(|| {
            builder
                .get_env("YAM_ZSH_INIT")
                .and_then(|p| Path::new(p).ancestors().nth(3))
                .map(|p| p.join("launch.json"))
        })?;
    Some(
        read_manifest(&path)
            .ok()?
            .initial?
            .argv
            .into_iter()
            .map(Into::into)
            .collect(),
    )
}
fn read_manifest(path: &Path) -> Result<LaunchFile, String> {
    use std::io::Read;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        for (p, directory) in [
            (path, false),
            (path.parent().ok_or("Invalid Agent path")?, true),
        ] {
            let m =
                std::fs::symlink_metadata(p).map_err(|_| "Agent launch is no longer available")?;
            if m.file_type().is_symlink()
                || m.is_dir() != directory
                || (!directory && !m.is_file())
                || m.permissions().mode() & 0o077 != 0
                || m.uid() != unsafe { libc::geteuid() }
            {
                return Err("Unsafe Agent launch file".into());
            }
        }
    }
    let mut bytes = vec![];
    std::fs::File::open(path)
        .map_err(|_| "Cannot open Agent launch")?
        .take(2 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Cannot read Agent launch")?;
    if bytes.len() > 2 * 1024 * 1024 {
        return Err("Agent launch is too large".into());
    }
    serde_json::from_slice(&bytes).map_err(|_| "Invalid Agent launch".into())
}
fn command(
    manifest: &Manifest,
    mode: &str,
    extra: &[String],
    native: Option<&str>,
    cwd: &Path,
) -> Result<CommandBuilder, String> {
    if mode == "initial" {
        if !extra.is_empty()
            || cwd.canonicalize().map_err(|e| e.to_string())?
                != manifest.cwd.canonicalize().map_err(|e| e.to_string())?
        {
            return Err("Invalid initial Agent launch".into());
        }
        let mut builder =
            CommandBuilder::new(manifest.argv.first().ok_or("Missing Agent executable")?);
        builder.args(&manifest.argv[1..]);
        if manifest.launch.adapter == "pi" {
            // An active background can outlive a binary update and pass its old extension path.
            let root = manifest.root.join("pi-router");
            let argv = builder.get_argv_mut();
            let index = argv
                .windows(2)
                .position(|pair| {
                    let path = Path::new(&pair[1]);
                    pair[0] == "--extension"
                        && path.file_name().is_some_and(|name| name == "entry.ts")
                        && path.parent().is_some_and(|directory| {
                            directory.parent() == Some(root.as_path())
                                && directory
                                    .file_name()
                                    .and_then(|name| name.to_str())
                                    .is_some_and(|hash| {
                                        hash.len() == 64
                                            && hash.bytes().all(|b| b.is_ascii_hexdigit())
                                    })
                        })
                })
                .ok_or("Missing managed Pi extension")?;
            argv[index + 1] = super::pi_router::stage(&manifest.root)?.into_os_string();
        } else if manifest.launch.adapter == "omp" {
            let entry = builder
                .get_argv_mut()
                .get_mut(1)
                .ok_or("Missing OMP runtime")?;
            let runtime = Path::new(entry)
                .strip_prefix(manifest.root.join("omp-runtime"))
                .map_err(|_| "Invalid managed OMP runtime")?;
            let hash = runtime
                .iter()
                .next()
                .and_then(|part| part.to_str())
                .filter(|hash| {
                    hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit())
                })
                .ok_or("Invalid managed OMP runtime")?;
            if runtime != Path::new(hash).join("extensions/omp-chatgpt/run.mjs") {
                return Err("Invalid managed OMP runtime".into());
            }
            *entry = super::omp_router::stage(&manifest.root)?.into_os_string();
        }
        for (k, v) in &manifest.env {
            builder.env(k, v);
        }
        builder.cwd(cwd);
        return Ok(builder);
    }
    if !matches!(mode, "new" | "resume") {
        return Err("Usage: yam-agent new|resume [CLI options]".into());
    }
    let mut launch = manifest.launch.clone();
    launch.prompt = None;
    if !extra.is_empty() {
        launch.extra_args.push(' ');
        launch
            .extra_args
            .push_str(&extra.iter().map(|s| quote(s)).collect::<Vec<_>>().join(" "));
    }
    let executable = Path::new(manifest.argv.first().ok_or("Missing Agent executable")?);
    super::provider_launch::validate_project(&launch, cwd)?;
    let mut builder = if launch.adapter == "omp" {
        super::omp_router::prepare_launch(&mut launch, true)?;
        let file = if mode == "resume" {
            Some(super::omp_router::validate_session(
                &manifest.root,
                &launch,
                native.ok_or("Missing OMP native conversation")?,
                cwd,
            )?)
        } else {
            None
        };
        let omp = super::find_executable("omp").ok_or("OMP is not available")?;
        super::omp_router::command(&omp, &launch, &manifest.root, file.as_deref())?
    } else if mode == "resume" {
        super::resume_command(
            executable,
            &launch,
            native
                .filter(|id| super::valid_resume_id(id))
                .ok_or("No trusted native conversation is available; use yam-agent new")?,
        )?
    } else {
        super::agent_command(executable, &launch)?
    };
    for (k, v) in &manifest.env {
        builder.env(k, v);
    }
    // Rebuild native hooks after native arguments, using only this terminal's private configuration.
    if launch.adapter == "pi" {
        let id = if mode == "resume" {
            let id = native.unwrap();
            super::pi_router::validate_session(&manifest.root, id, cwd)?;
            id.to_string()
        } else {
            super::gemini_resume::new_id()?
        };
        let file = super::pi_router::session_file(&manifest.root, &id)?;
        let entry = super::pi_router::stage(&manifest.root)?;
        builder.args([
            std::ffi::OsStr::new("--extension"),
            entry.as_os_str(),
            std::ffi::OsStr::new("--session"),
            file.as_os_str(),
        ]);
    } else if launch.adapter == "gemini" && mode == "new" {
        builder.args(["--session-id", &super::gemini_resume::new_id()?]);
    }
    builder.cwd(cwd);
    Ok(builder)
}
#[cfg(unix)]
fn parse_process_rows(text: &str) -> Result<Vec<(u32, u32, u32, bool)>, String> {
    let mut rows = Vec::new();
    for line in text.lines().filter(|line| !line.trim().is_empty()) {
        let fields = line.split_whitespace().collect::<Vec<_>>();
        if fields.len() != 4 {
            return Err("Incomplete process snapshot".into());
        }
        rows.push((
            fields[0].parse().map_err(|_| "Invalid process snapshot")?,
            fields[1].parse().map_err(|_| "Invalid process snapshot")?,
            fields[2].parse().map_err(|_| "Invalid process snapshot")?,
            fields[3].starts_with('Z'),
        ));
    }
    if rows.is_empty() {
        return Err("Empty process snapshot".into());
    }
    Ok(rows)
}
#[cfg(unix)]
fn ps_process_rows() -> Result<Vec<(u32, u32, u32, bool)>, String> {
    let mut budget = super::git_context::Budget {
        deadline: std::time::Instant::now() + std::time::Duration::from_secs(2),
        remaining: 1024 * 1024,
    };
    let output = budget
        .run_env(
            &super::system_ps_path(&[Path::new("/bin/ps"), Path::new("/usr/bin/ps")])?,
            &["-axo", "pid=,ppid=,pgid=,stat="],
            Path::new("/"),
            &[],
        )
        .map_err(|_| "Cannot inspect Agent children within the process snapshot budget")?;
    if !output.status.success() {
        return Err("Cannot inspect Agent children".into());
    }
    parse_process_rows(
        std::str::from_utf8(&output.stdout).map_err(|_| "Invalid process snapshot encoding")?,
    )
}
#[cfg(unix)]
fn process_rows() -> Result<Vec<(u32, u32, u32, bool)>, String> {
    #[cfg(target_os = "macos")]
    {
        super::memory::process_tree().or_else(|_| ps_process_rows())
    }
    #[cfg(not(target_os = "macos"))]
    {
        ps_process_rows()
    }
}
#[cfg(unix)]
fn can_claim_process_group_candidate(
    pid: u32,
    group: u32,
    root: u32,
    owns_group: bool,
    owned: &BTreeMap<u32, u64>,
    identity: Option<u64>,
) -> bool {
    owns_group
        && group == root
        && !owned
            .get(&pid)
            .is_some_and(|stamp| *stamp != 0 && identity != Some(*stamp))
}
#[cfg(unix)]
fn verified_candidate_identity(
    expected: Option<u64>,
    observed: Option<u64>,
    current: Option<u64>,
) -> Option<u64> {
    observed.filter(|identity| {
        current == Some(*identity) && expected.is_none_or(|stamp| stamp == *identity)
    })
}
#[cfg(unix)]
fn find_untrusted_descendants(
    rows: &[(u32, u32, u32, bool)],
    candidates: &[u32],
    unidentified: &std::collections::BTreeSet<u32>,
) -> std::collections::BTreeSet<u32> {
    let mut descendants = std::collections::BTreeSet::new();
    loop {
        let newly_untrusted = candidates
            .iter()
            .filter(|pid| !unidentified.contains(*pid) && !descendants.contains(*pid))
            .filter(|pid| {
                rows.iter().find(|row| row.0 == **pid).is_some_and(|row| {
                    unidentified.contains(&row.1) || descendants.contains(&row.1)
                })
            })
            .copied()
            .collect::<Vec<_>>();
        if newly_untrusted.is_empty() {
            break;
        }
        descendants.extend(newly_untrusted);
    }
    descendants
}
#[cfg(unix)]
fn candidate_parent_identity_matches(observed: Option<u64>, current: Option<u64>) -> bool {
    observed.is_some() && observed == current
}
#[cfg(unix)]
fn run_members(root: u32, owned: &mut BTreeMap<u32, u64>) -> Result<Vec<u32>, String> {
    run_members_with(
        root,
        owned,
        process_rows,
        super::memory::process_identity,
        super::memory::process_membership,
    )
}
#[cfg(unix)]
fn run_members_with(
    root: u32,
    owned: &mut BTreeMap<u32, u64>,
    mut read_rows: impl FnMut() -> Result<Vec<(u32, u32, u32, bool)>, String>,
    mut read_identity: impl FnMut(u32) -> Option<u64>,
    mut read_membership: impl FnMut(u32) -> Option<(u32, u32, u64)>,
) -> Result<Vec<u32>, String> {
    let rows = read_rows()?;
    owned.retain(|pid, stamp| *stamp != 0 || process_exists(*pid));
    let mut unidentified = owned
        .iter()
        .filter_map(|(pid, stamp)| (*stamp == 0).then_some(*pid))
        .collect::<std::collections::BTreeSet<_>>();
    let owns_group = unsafe { libc::getpgrp() } == root as i32;
    let mut selected = vec![root];
    let mut observed = BTreeMap::new();
    if let Some(identity) = read_identity(root) {
        observed.insert(root, identity);
    }
    for (pid, _, group, zombie) in &rows {
        if *zombie {
            continue;
        }
        let tracked = match owned.get(pid).copied() {
            Some(0) => false,
            Some(stamp) => match read_identity(*pid) {
                Some(current) => current == stamp,
                None => {
                    owned.insert(*pid, 0);
                    unidentified.insert(*pid);
                    false
                }
            },
            None => false,
        };
        // Identity and relationship must come from the same native process record.
        let membership = read_membership(*pid);
        let identity = membership.map(|(_, _, stamp)| stamp);
        if owned
            .get(pid)
            .is_some_and(|stamp| *stamp != 0 && identity != Some(*stamp))
        {
            owned.insert(*pid, 0);
            unidentified.insert(*pid);
            continue;
        }
        if !unidentified.contains(pid)
            && (can_claim_process_group_candidate(
                *pid,
                membership.map_or(*group, |(_, group, _)| group),
                root,
                owns_group,
                owned,
                identity,
            ) || tracked)
        {
            if let Some(identity) = identity {
                observed.insert(*pid, identity);
                if !selected.contains(pid) {
                    owned.entry(*pid).or_insert(identity);
                    selected.push(*pid);
                }
            } else {
                owned.insert(*pid, 0);
                unidentified.insert(*pid);
            }
        }
    }
    let mut lineage_rows = Vec::new();
    let mut index = 0;
    while index < selected.len() {
        // An unknown or reused PID cannot prove ownership of any descendants.
        if unidentified.contains(&selected[index]) {
            index += 1;
            continue;
        }
        let parent = selected[index];
        if !candidate_parent_identity_matches(observed.get(&parent).copied(), read_identity(parent))
        {
            owned.insert(parent, 0);
            unidentified.insert(parent);
            index += 1;
            continue;
        }
        let current_rows = read_rows()?;
        if !candidate_parent_identity_matches(observed.get(&parent).copied(), read_identity(parent))
        {
            owned.insert(parent, 0);
            unidentified.insert(parent);
            index += 1;
            continue;
        }
        if let Some(parent_row) = current_rows.iter().find(|row| row.0 == parent) {
            lineage_rows.push(*parent_row);
        }
        for (pid, parent, _, zombie) in &current_rows {
            if !*zombie && *parent == selected[index] && !selected.contains(pid) {
                if let Some((current_parent, group, identity)) = read_membership(*pid) {
                    if current_parent == selected[index] {
                        if !candidate_parent_identity_matches(
                            observed.get(parent).copied(),
                            read_identity(*parent),
                        ) {
                            owned.insert(*parent, 0);
                            unidentified.insert(*parent);
                            break;
                        }
                        observed.insert(*pid, identity);
                        lineage_rows.push((*pid, current_parent, group, false));
                        owned.entry(*pid).or_insert(identity);
                        selected.push(*pid);
                    }
                } else {
                    owned.insert(*pid, 0);
                    unidentified.insert(*pid);
                }
            }
        }
        index += 1;
    }
    let mut live = vec![];
    let candidates = selected
        .into_iter()
        .filter(|p| *p != root)
        .collect::<Vec<_>>();
    let untrusted = find_untrusted_descendants(&lineage_rows, &candidates, &unidentified);
    // Reserve every discovered PID before inspection can fail or a parent can disappear.
    for pid in &candidates {
        if untrusted.contains(pid) {
            owned.insert(*pid, 0);
            unidentified.insert(*pid);
        } else {
            owned.entry(*pid).or_insert(0);
        }
    }
    for pid in &candidates {
        let pid = *pid;
        if unidentified.contains(&pid) {
            if !process_exists(pid) {
                owned.remove(&pid);
            }
            continue;
        }
        let expected = owned.get(&pid).copied().filter(|stamp| *stamp != 0);
        if let Some(stamp) =
            verified_candidate_identity(expected, observed.get(&pid).copied(), read_identity(pid))
        {
            owned.insert(pid, stamp);
            live.push(pid);
        } else if process_exists(pid) {
            if expected.is_some() {
                owned.insert(pid, 0);
                continue;
            }
            if read_rows()?.iter().any(|row| row.0 == pid && !row.3) {
                // Permission-restricted or exiting children must not interrupt the Agent or be signalled.
                owned.insert(pid, 0);
            } else {
                owned.remove(&pid);
            }
        } else {
            owned.remove(&pid);
        }
    }
    unidentified.extend(
        owned
            .iter()
            .filter_map(|(pid, stamp)| (*stamp == 0).then_some(*pid)),
    );
    let untrusted = find_untrusted_descendants(&lineage_rows, &candidates, &unidentified);
    for pid in untrusted {
        owned.insert(pid, 0);
        live.retain(|member| *member != pid);
    }
    // Snapshot helpers or short-lived children may have exited during this scan.
    owned.retain(|pid, stamp| *stamp != 0 || process_exists(*pid));
    Ok(live)
}
#[cfg(unix)]
fn cleanup_run(root: u32, owned: &mut BTreeMap<u32, u64>) -> Result<(), String> {
    for signal in [libc::SIGTERM, libc::SIGKILL] {
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(500);
        loop {
            let members = run_members(root, owned)?;
            if members.is_empty() {
                break;
            }
            for pid in members {
                if owned
                    .get(&pid)
                    .is_some_and(|stamp| super::memory::process_identity(pid) == Some(*stamp))
                {
                    super::signal_process(pid, signal)?;
                }
            }
            if std::time::Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
    }
    let members = run_members(root, owned)?;
    if owned.values().any(|stamp| *stamp == 0) {
        Err("An unidentified observed Agent PID is still present".into())
    } else if members.is_empty() {
        Ok(())
    } else {
        Err("Agent children did not stop".into())
    }
}
fn native_argument_identity(adapter: &str, builder: &CommandBuilder) -> Option<String> {
    builder.get_argv().windows(2).find_map(|args| {
        if adapter == "pi" && args[0] == "--session" {
            Path::new(&args[1])
                .file_stem()?
                .to_str()
                .map(str::to_string)
        } else if adapter == "gemini" && args[0] == "--session-id" {
            args[1].to_str().map(str::to_string)
        } else {
            None
        }
    })
}
#[cfg(unix)]
fn omit_agy_credentials(manifest: &mut Manifest) {
    if manifest.launch.adapter == "agy" {
        if let Some(provider) = &manifest.launch.provider {
            manifest.env.remove("GEMINI_API_KEY");
            if let Some(name) = &provider.api_key_env {
                manifest.env.remove(name);
            }
            for name in manifest.launch.env_refs.keys() {
                manifest.env.remove(name);
            }
        }
    }
}
#[cfg(unix)]
fn run(manifest: Manifest, mode: &str, extra: &[String]) -> Result<i32, String> {
    use std::os::unix::process::CommandExt;
    let cwd = std::env::current_dir().map_err(|e| e.to_string())?;
    let builder = command(&manifest, mode, extra, None, &cwd)?;
    let run = manifest
        .run
        .clone()
        .map(Ok)
        .unwrap_or_else(super::agent_bridge::credential)?;
    let address = manifest
        .env
        .get("YAM_AGENT_ADDRESS")
        .ok_or("Missing Agent connection")?
        .parse()
        .map_err(|_| "Invalid Agent connection")?;
    let known = native_argument_identity(&manifest.launch.adapter, &builder);
    let event = |kind: &str| super::agent_events::AgentEvent {
        kind: kind.into(),
        agent_session_id: known
            .clone()
            .unwrap_or_else(|| manifest.prepared.generation.clone()),
        turn_id: Some(run.clone()),
        permission_key: None,
        source: None,
    };
    if manifest.run.is_none() {
        super::agent_bridge::submit_run(
            address,
            &manifest.prepared.token,
            event("ProcessStart"),
            Some(run.clone()),
        )?;
    }
    let mut child = std::process::Command::new(&builder.get_argv()[0]);
    child
        .args(&builder.get_argv()[1..])
        .current_dir(&cwd)
        .envs(builder.iter_extra_env_as_str())
        .env("YAM_AGENT_RUN", &run);
    if super::codex_context::uses_picked_subscription(&manifest.launch) {
        for key in super::codex_context::SUBSCRIPTION_ENV_OVERRIDES {
            child.env_remove(key);
        }
    }
    if manifest.launch.adapter == "agy" {
        for key in super::AGY_API_ENV {
            child.env_remove(key);
        }
        if manifest.launch.provider.is_some() {
            let refs =
                super::project_config::resolve_env_refs(&manifest.launch.env_refs, &|key| {
                    std::env::var(key).ok()
                })?;
            let environment =
                super::provider_launch::prepare(&manifest.root, &manifest.launch, &|key| {
                    refs.get(key).cloned().or_else(|| std::env::var(key).ok())
                })?
                .with_project_env(&refs);
            environment.validate_before_spawn()?;
            environment.apply_command(&mut child);
        }
    }
    if manifest.launch.adapter == "omp" {
        super::omp_router::sanitize_process(&mut child);
    }
    // The Shell owns job control. Only the waiting helper ignores interactive signals.
    unsafe {
        libc::signal(libc::SIGINT, libc::SIG_IGN);
        libc::signal(libc::SIGQUIT, libc::SIG_IGN);
        child.pre_exec(|| {
            libc::signal(libc::SIGINT, libc::SIG_DFL);
            libc::signal(libc::SIGQUIT, libc::SIG_DFL);
            Ok(())
        });
    }
    let root = std::process::id();
    let helper_identity =
        super::memory::process_identity(root).ok_or("Cannot verify the Agent helper identity")?;
    let mut owned = BTreeMap::new();
    let tty = unsafe {
        let mut mode = std::mem::zeroed();
        (libc::tcgetattr(libc::STDIN_FILENO, &mut mode) == 0).then_some(mode)
    };
    let result = if unsafe { libc::getpgrp() } != root as i32 {
        Err("The interactive Agent must own its foreground job; no CLI was started".into())
    } else {
        child
            .spawn()
            .map_err(|_| "Agent failed to start".to_string())
            .and_then(|mut process| loop {
                if let Err(error) = run_members(root, &mut owned) {
                    let _ = process.kill();
                    let _ = process.wait();
                    break Err(error);
                }
                match process.try_wait() {
                    Ok(Some(status)) => break Ok(status),
                    Ok(None) => std::thread::sleep(std::time::Duration::from_millis(200)),
                    Err(error) => {
                        let _ = process.kill();
                        let _ = process.wait();
                        break Err(error.to_string());
                    }
                }
            })
    };
    let cleanup = cleanup_run(root, &mut owned);
    if let Some(mode) = tty {
        unsafe {
            libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &mode);
        }
    }
    if unsafe { libc::isatty(libc::STDOUT_FILENO) } == 1 {
        use std::io::Write;
        let mut stdout = std::io::stdout().lock();
        let _ = stdout
            .write_all(b"\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?1016l\x1b[?1049l\x1b[?2004l\x1b[?25h\x1b[!p\x1b[0m");
        let _ = stdout.flush();
    }
    let save_recovery = || {
        write_recovery(
            &manifest.root,
            &RecoveryEvidence {
                version: 1,
                terminal: manifest.terminal.clone(),
                generation: manifest.prepared.generation.clone(),
                run: run.clone(),
                helper: root,
                helper_identity,
                members: owned.clone(),
            },
        )
    };
    if let Err(error) = cleanup {
        save_recovery()?;
        return Err(format!("{error}; cleanup is unconfirmed. After stopping remaining Agent processes, run yam-agent recover. No task will be replayed."));
    }
    if let Err(error) = super::agent_bridge::submit_run(
        address,
        &manifest.prepared.token,
        event("ProcessExit"),
        Some(run.clone()),
    ) {
        save_recovery()?;
        return Err(format!(
            "{error}; exit could not be confirmed. Run yam-agent recover after this helper exits."
        ));
    }
    match result {
        Ok(status) => {
            use std::os::unix::process::ExitStatusExt;
            let code = status
                .code()
                .or_else(|| status.signal().map(|signal| 128 + signal))
                .unwrap_or(1);
            eprintln!("\n[YAM] Agent exited ({code}). Shell ready. {}: new conversation; yam-agent resume: continue.",manifest.launch.adapter);
            Ok(code)
        }
        Err(error) => Err(error),
    }
}
pub(super) fn entry(argv: &[std::ffi::OsString]) -> Option<Result<i32, String>> {
    if argv.first().and_then(|s| s.to_str()) != Some("--yam-interactive-agent") {
        return None;
    }
    Some((|| {
        #[cfg(not(unix))]
        {
            let _ = argv;
            return Err("Interactive Shell integration is unavailable on this platform".into());
        }
        #[cfg(unix)]
        {
            if argv.len() < 5 || argv.len() > 256 || argv[4] != "--" {
                return Err("Invalid Agent launch arguments".into());
            }
            let mode = argv[2].to_str().ok_or("Invalid Agent operation")?;
            let adapter = argv[3]
                .to_str()
                .filter(|s| {
                    matches!(
                        *s,
                        "pi" | "codex"
                            | "claude"
                            | "gemini"
                            | "opencode"
                            | "omp"
                            | "dsh"
                            | "agy"
                            | "last"
                    )
                })
                .ok_or("Invalid Agent adapter")?;
            let extra = argv[5..]
                .iter()
                .map(|a| a.to_str().map(str::to_string).ok_or("Invalid Agent option"))
                .collect::<Result<Vec<_>, _>>()?;
            let file = read_manifest(Path::new(&argv[1]))?;
            if mode == "recover" {
                if adapter != "last" || !extra.is_empty() {
                    return Err("Usage: yam-agent recover (no options)".into());
                }
                let descriptor = super::background::Descriptor::read(
                    &super::cli::owner_root().map_err(|_| "Background owner unavailable")?,
                )?;
                super::background::Client::new(descriptor)?.call(
                    "recover_terminal_agent",
                    serde_json::json!({"session_id":file.terminal}),
                )?;
                eprintln!("[YAM] Recovery confirmed. Shell ready; no task was replayed.");
                return Ok(0);
            }
            let manifest = if mode == "initial" {
                file.initial.ok_or("This terminal has no initial Agent")?
            } else {
                if !matches!(mode, "new" | "resume") {
                    return Err("Usage: yam-agent new|resume [CLI options]".into());
                }
                let descriptor = super::background::Descriptor::read(
                    &super::cli::owner_root().map_err(|_| "Background owner unavailable")?,
                )?;
                let value=super::background::Client::new(descriptor)?.call("start_terminal_agent",serde_json::json!({"session_id":file.terminal,"adapter":adapter,"mode":mode,"extra":extra,"cwd":std::env::current_dir().map_err(|e|e.to_string())?}))?;
                serde_json::from_value(value).map_err(|_| "Invalid prepared Agent response")?
            };
            run(manifest, "initial", &[])
        }
    })())
}
#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::os::unix::fs::PermissionsExt;
    use std::time::{Duration, Instant};

    #[test]
    fn codex_route_directory_is_not_a_native_conversation_identity() {
        let mut builder = CommandBuilder::new("node");
        builder.args(["route.mjs", "--session", "/tmp/routes/route-id"]);
        assert_eq!(native_argument_identity("codex", &builder), None);
        assert_eq!(
            native_argument_identity("pi", &builder).as_deref(),
            Some("route-id")
        );
        let mut gemini = CommandBuilder::new("gemini");
        gemini.args(["--session-id", "native-id"]);
        assert_eq!(
            native_argument_identity("gemini", &gemini).as_deref(),
            Some("native-id")
        );
        assert_eq!(native_argument_identity("claude", &builder), None);
    }
    #[test]
    fn interactive_shell_survives_cli_failure_and_restarts_in_same_shell() {
        for (program, login) in [
            ("/bin/zsh", true),
            ("/bin/bash", true),
            ("/bin/bash", false),
        ] {
            let root =
                std::env::temp_dir().join(format!("yam-shell-test-{}", crate::next_session_id()));
            std::fs::create_dir(&root).unwrap();
            std::fs::write(
                root.join(".zshrc"),
                "PROMPT='READY>'; export FIXTURE_VALUE=preserved; export PATH=\"$HOME:$PATH\"\n",
            )
            .unwrap();
            std::fs::write(root.join(".zprofile"), "export FIXTURE_PROFILE=loaded\n").unwrap();
            std::fs::write(
                root.join(".bash_profile"),
                "export FIXTURE_PROFILE=loaded\nsource ~/.bashrc\n",
            )
            .unwrap();
            std::fs::write(
                root.join(".bashrc"),
                "PS1='READY>'; export FIXTURE_VALUE=preserved; export PATH=\"$HOME:$PATH\"; PROMPT_COMMAND='printf \"USER-PROMPT\\n\"'\n",
            )
            .unwrap();
            let info = root.join("pi");
            std::fs::write(&info, "#!/bin/sh\nprintf 'NATIVE-META:%s\\n' \"$1\"\n").unwrap();
            std::fs::set_permissions(&info, std::fs::Permissions::from_mode(0o700)).unwrap();
            let helper = root.join("fake-cli");
            std::fs::write(
                &helper,
                "#!/bin/sh\nprintf 'CLI-RAN:%s:%s\\n' \"$FIXTURE_VALUE\" \"$3\"\nprintf 'CLI-PROFILE:%s\\n' \"$FIXTURE_PROFILE\"\nexit 17\n",
            )
            .unwrap();
            std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o700)).unwrap();
            let template = (!login).then(|| CommandBuilder::new(program));
            let (mut b, _assets) = shell(
                &root,
                Path::new(program),
                &helper,
                &root.join("manifest.json"),
                "pi",
                true,
                template.as_ref(),
                (false, false),
            )
            .unwrap();
            b.env("HOME", &root);
            b.env("YAM_ZSH_ENV_PRESENT", "0");
            b.cwd(&root);
            // prepare owns ZDOTDIR; use an isolated original startup location without replacing it.
            if let Some(value) = b.get_env("YAM_ZSH_INIT").map(|v| v.to_owned()) {
                b.env("YAM_ZSH_INIT", value);
            }
            let pair = portable_pty::native_pty_system()
                .openpty(portable_pty::PtySize {
                    rows: 24,
                    cols: 100,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .unwrap();
            let mut child = pair.slave.spawn_command(b).unwrap();
            let mut writer = pair.master.take_writer().unwrap();
            let mut reader = pair.master.try_clone_reader().unwrap();
            drop(pair.slave);
            let (tx, rx) = std::sync::mpsc::channel();
            let reading = std::thread::spawn(move || {
                let mut buf = [0; 4096];
                while let Ok(n) = reader.read(&mut buf) {
                    if n == 0 || tx.send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
            });
            let mut output = String::new();
            let deadline = Instant::now() + Duration::from_secs(5);
            while !output.contains("READY>") && Instant::now() < deadline {
                if let Ok(bytes) = rx.recv_timeout(Duration::from_millis(20)) {
                    output.push_str(&String::from_utf8_lossy(&bytes));
                }
            }
            writer.write_all(b"printf 'SHELL-PID:%s\\n' $$; pi --version; pi --help; pi; yam-agent resume; yam-agent recover; printf 'AFTER:%s\\n' $$; exit\n").unwrap();
            while child.try_wait().unwrap().is_none() && Instant::now() < deadline {
                if let Ok(bytes) = rx.recv_timeout(Duration::from_millis(20)) {
                    output.push_str(&String::from_utf8_lossy(&bytes));
                }
            }
            if child.try_wait().unwrap().is_none() {
                child.kill().unwrap();
            }
            child.wait().unwrap();
            drop(writer);
            drop(pair.master);
            reading.join().unwrap();
            while let Ok(bytes) = rx.try_recv() {
                output.push_str(&String::from_utf8_lossy(&bytes));
            }
            std::fs::remove_dir_all(&root).unwrap();
            assert!(
                output.contains("CLI-RAN:preserved:initial"),
                "initial CLI missing: {output}"
            );
            assert!(
                output.contains("CLI-RAN:preserved:new"),
                "managed CLI restart missing: {output}"
            );
            assert!(
                output.contains("CLI-RAN:preserved:resume"),
                "managed resume missing: {output}"
            );
            assert!(
                output.contains("CLI-RAN:preserved:recover"),
                "local recovery command missing: {output}"
            );
            assert!(
                output.contains("CLI-PROFILE:loaded") == login,
                "login profile was lost for {program}: {output}"
            );
            assert!(
                output.contains("NATIVE-META:--version") && output.contains("NATIVE-META:--help"),
                "metadata must bypass Agent creation: {output}"
            );
            assert_eq!(
                output.matches("CLI-RAN:preserved:").count(),
                4,
                "metadata mutated managed run: {output}"
            );
            if program.ends_with("bash") {
                assert_eq!(
                    output.matches("USER-PROMPT").count(),
                    1,
                    "original PROMPT_COMMAND was lost or duplicated: {output}"
                );
            }
            let pid = output
                .lines()
                .find_map(|s| s.trim().strip_prefix("SHELL-PID:"))
                .unwrap();
            assert!(
                output.contains(&format!("AFTER:{pid}")),
                "Shell was replaced: {output}"
            );
        }
    }
}

#[cfg(all(test, unix))]
mod lifecycle_tests {
    use super::*;
    use crate::agent_events::{AgentEvent, AgentState};
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "explicit macOS permission-boundary check; does not terminate any process"]
    fn interactive_shell_tracked_unreadable_pid_cannot_disappear_from_ownership() {
        assert!(
            crate::memory::process_identity(1).is_none(),
            "Run this check as the normal desktop user"
        );
        let mut owned = BTreeMap::from([(1, 123)]);
        assert!(!run_members(std::process::id(), &mut owned)
            .unwrap()
            .contains(&1));
        assert_eq!(owned.get(&1), Some(&0));
    }
    #[test]
    fn interactive_shell_unidentified_child_does_not_interrupt_tracking_or_verified_cleanup() {
        use std::os::unix::process::CommandExt;
        let mut sibling = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .unwrap();
        // The shared libtest process also owns other tests' children.
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--ignored",
                "--exact",
                "interactive_shell::lifecycle_tests::interactive_shell_cleanup_fixture_worker",
                "--nocapture",
            ])
            .process_group(0)
            .output()
            .unwrap();
        let sibling_alive = sibling.try_wait().unwrap().is_none();
        let _ = sibling.kill();
        sibling.wait().unwrap();
        assert!(
            sibling_alive,
            "The cleanup fixture must not signal sibling test jobs"
        );
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    #[test]
    #[ignore = "isolated cleanup worker; called only by its parent regression test"]
    fn interactive_shell_cleanup_fixture_worker() {
        let mut first = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let mut second = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let mut owned = BTreeMap::from([(first.id(), 0)]);
        let result = run_members(std::process::id(), &mut owned);
        let cleanup = cleanup_run(std::process::id(), &mut owned);
        let first_alive = first.try_wait().unwrap().is_none();
        let second_stopped = second.try_wait().unwrap().is_some();
        first.kill().unwrap();
        first.wait().unwrap();
        if !second_stopped {
            second.kill().unwrap();
        }
        second.wait().unwrap();
        let members = result.expect("An unidentified child must not interrupt the Agent");
        assert!(!members.contains(&first.id()));
        assert!(members.contains(&second.id()));
        assert!(
            cleanup.is_err(),
            "A live unidentified child must block clean exit"
        );
        assert!(
            first_alive,
            "Never signal a child whose identity is unknown"
        );
        assert!(
            second_stopped,
            "Still clean up verified children in the same run"
        );
    }
    #[test]
    fn interactive_shell_unidentified_observed_child_is_never_reclaimed_as_a_new_pid() {
        let mut root = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let mut child = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let pid = child.id();
        let mut owned = BTreeMap::from([(pid, 0)]);
        let result = run_members(root.id(), &mut owned);
        let stamp = owned[&pid];
        child.kill().unwrap();
        child.wait().unwrap();
        let after = run_members(root.id(), &mut owned);
        root.kill().unwrap();
        root.wait().unwrap();
        assert!(!result.unwrap().contains(&pid));
        assert_eq!(
            stamp, 0,
            "Never adopt a new identity for an unidentified observed PID"
        );
        assert!(!after.unwrap().contains(&pid));
    }
    #[test]
    fn interactive_shell_retains_unknown_zombie_until_reaped() {
        let mut child = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let pid = child.id();
        unsafe { libc::kill(pid as i32, libc::SIGKILL) };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        let zombie = loop {
            let zombie = process_rows()
                .unwrap()
                .iter()
                .any(|row| row.0 == pid && row.3);
            if zombie || std::time::Instant::now() >= deadline {
                break zombie;
            }
            std::thread::yield_now();
        };
        let mut owned = BTreeMap::from([(pid, 0)]);
        let members = run_members(std::process::id(), &mut owned).unwrap();
        let reserved = owned.get(&pid).copied();
        child.wait().unwrap();
        run_members(std::process::id(), &mut owned).unwrap();
        assert_eq!(reserved, Some(0));
        assert!(
            zombie,
            "Fixture must be observed as a zombie before reaping"
        );
        assert!(!members.contains(&pid));
        assert!(
            !owned.contains_key(&pid),
            "An absent, reaped PID releases its reservation"
        );
    }
    #[test]
    fn interactive_shell_cleanup_does_not_signal_a_reused_pid() {
        let mut root = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let mut unrelated = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let identity = crate::memory::process_identity(unrelated.id()).unwrap();
        let mut owned = BTreeMap::from([(unrelated.id(), identity + 1)]);
        let cleanup = cleanup_run(root.id(), &mut owned);
        let untouched = unrelated.try_wait().unwrap().is_none();
        unrelated.kill().unwrap();
        unrelated.wait().unwrap();
        root.kill().unwrap();
        root.wait().unwrap();
        assert!(
            cleanup.is_err(),
            "An unidentified live PID blocks confirmation"
        );
        assert!(
            untouched,
            "A reused PID is not a member of the previous run"
        );
    }
    #[test]
    fn interactive_shell_parent_recheck_failure_persists_unknown_ownership() {
        let root = u32::MAX;
        let parent = std::process::id();
        let child = u32::MAX - 1;
        for failed_read in [2, 3, 4] {
            for failure in [None, Some(21)] {
                let mut reads = 0;
                let mut owned = BTreeMap::from([(parent, 20)]);
                let members = run_members_with(
                    root,
                    &mut owned,
                    || Ok(vec![(parent, root, 1, false), (child, parent, 1, false)]),
                    |pid| {
                        if pid == parent {
                            reads += 1;
                            if reads == failed_read {
                                return failure;
                            }
                        }
                        Some(20)
                    },
                    |pid| {
                        if pid == parent {
                            Some((root, 1, 20))
                        } else {
                            Some((parent, 1, 30))
                        }
                    },
                )
                .unwrap();
                assert!(members.is_empty());
                assert_eq!(
                    owned.get(&parent),
                    Some(&0),
                    "parent check {failed_read}: {failure:?}"
                );
            }
        }
    }
    #[test]
    fn interactive_shell_stale_zombie_cannot_release_a_live_unknown_pid() {
        let pid = std::process::id();
        let mut owned = BTreeMap::from([(pid, 0)]);
        let members = run_members_with(
            u32::MAX,
            &mut owned,
            || Ok(vec![(pid, 1, 1, true)]),
            |_| Some(20),
            |_| None,
        )
        .unwrap();
        assert!(members.is_empty());
        assert_eq!(owned.get(&pid), Some(&0));
    }
    #[test]
    fn interactive_shell_exited_snapshot_candidate_does_not_block_clean_exit() {
        let root = unsafe { libc::getpgrp() } as u32;
        let exited = i32::MAX as u32;
        for group in [root, 1] {
            let mut owned = BTreeMap::new();
            let members = run_members_with(
                root,
                &mut owned,
                || Ok(vec![(exited, root, group, false)]),
                |pid| (pid == root).then_some(20),
                |_| None,
            )
            .unwrap();
            assert!(members.is_empty());
            assert!(
                owned.is_empty(),
                "An already absent snapshot child must not leave unknown ownership: {owned:?}"
            );
        }
    }
    #[test]
    fn interactive_shell_scan_failure_keeps_every_previously_discovered_pid() {
        let root = unsafe { libc::getpgrp() } as u32;
        let candidate = u32::MAX - 1;
        for group in [1, root] {
            let mut owned = BTreeMap::new();
            let mut scans = 0;
            let result = run_members_with(
                root,
                &mut owned,
                || {
                    scans += 1;
                    if scans == if group == root { 2 } else { 3 } {
                        return Err("fixture scan failed".into());
                    }
                    Ok(vec![(candidate, root, group, false)])
                },
                |_| Some(20),
                |pid| (pid == candidate).then_some((root, group, 20)),
            );
            assert!(result.is_err());
            assert_eq!(owned.get(&candidate), Some(&20));
        }
    }
    #[test]
    fn interactive_shell_membership_snapshot_cannot_claim_reused_candidates() {
        let root = unsafe { libc::getpgrp() } as u32;
        let candidate = u32::MAX - 1;
        for group_candidate in [true, false] {
            let mut owned = BTreeMap::new();
            let members = run_members_with(
                root,
                &mut owned,
                || {
                    Ok(vec![(
                        candidate,
                        root,
                        if group_candidate { root } else { 1 },
                        false,
                    )])
                },
                |_| Some(20),
                |pid| (pid == candidate).then_some((1, 1, 20)),
            )
            .unwrap();
            assert!(
                !members.contains(&candidate),
                "A reused PID outside the live group/lineage must never be claimed"
            );
        }
    }
    #[test]
    fn interactive_shell_membership_snapshot_preserves_live_and_unreadable_children() {
        let root = unsafe { libc::getpgrp() } as u32;
        let mut child = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let candidate = child.id();
        let mut results = Vec::new();
        for (group, stamp) in [(1, Some(20)), (1, None), (root, Some(20)), (root, None)] {
            let parent = if group == root { 1 } else { root };
            let mut owned = BTreeMap::new();
            let members = run_members_with(
                root,
                &mut owned,
                || Ok(vec![(candidate, parent, group, false)]),
                |_| Some(20),
                |pid| {
                    if pid == candidate {
                        stamp.map(|stamp| (parent, group, stamp))
                    } else {
                        None
                    }
                },
            )
            .unwrap();
            results.push((
                members.contains(&candidate),
                owned.get(&candidate).copied(),
                stamp,
            ));
        }
        child.kill().unwrap();
        child.wait().unwrap();
        for (selected, owned, stamp) in results {
            assert_eq!(selected, stamp.is_some());
            assert_eq!(owned, Some(stamp.unwrap_or(0)));
        }
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn interactive_shell_membership_identity_matches_native_process() {
        assert_eq!(
            crate::memory::process_membership(std::process::id()),
            Some((
                unsafe { libc::getppid() } as u32,
                unsafe { libc::getpgrp() } as u32,
                crate::memory::process_identity(std::process::id()).unwrap(),
            ))
        );
        assert_eq!(crate::memory::process_membership(u32::MAX), None);
    }
    #[test]
    fn interactive_shell_identity_mismatch_disqualifies_group_candidate() {
        let identity = crate::memory::process_identity(std::process::id()).unwrap();
        let owned = BTreeMap::from([(std::process::id(), identity.wrapping_add(1))]);
        assert!(!can_claim_process_group_candidate(
            std::process::id(),
            std::process::id(),
            std::process::id(),
            true,
            &owned,
            Some(identity - 1)
        ));
    }
    #[test]
    fn interactive_shell_candidate_identity_must_match_both_observations() {
        assert_eq!(
            verified_candidate_identity(Some(10), Some(10), Some(10)),
            Some(10)
        );
        assert_eq!(
            verified_candidate_identity(Some(10), Some(10), Some(11)),
            None
        );
        assert_eq!(verified_candidate_identity(None, Some(10), Some(11)), None);
        assert_eq!(
            verified_candidate_identity(None, Some(11), Some(11)),
            Some(11)
        );
    }
    #[test]
    fn interactive_shell_final_identity_failure_invalidates_snapshot_descendants() {
        let rows = [(10, 1, 10, false), (11, 10, 10, false), (12, 11, 10, false)];
        let candidates = [10, 11, 12];
        let unidentified = std::collections::BTreeSet::from([10]);
        assert_eq!(
            find_untrusted_descendants(&rows, &candidates, &unidentified),
            std::collections::BTreeSet::from([11, 12])
        );
    }
    #[test]
    fn interactive_shell_candidate_requires_current_parent_identity() {
        assert!(!candidate_parent_identity_matches(Some(20), Some(21)));
        assert!(candidate_parent_identity_matches(Some(20), Some(20)));
    }
    #[test]
    fn interactive_shell_unknown_pid_cannot_claim_unrelated_descendants() {
        use std::io::BufRead;
        let mut root = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let mut unrelated = std::process::Command::new("/bin/sh")
            .args(["-c", "sleep 30 & echo $!; wait"])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        std::io::BufReader::new(unrelated.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let descendant: u32 = line.trim().parse().unwrap();
        let identity = crate::memory::process_identity(descendant).unwrap();
        let mut owned = BTreeMap::from([(unrelated.id(), 0)]);
        let members = run_members(root.id(), &mut owned);
        let cleanup = cleanup_run(root.id(), &mut owned);
        let untouched = crate::memory::process_identity(descendant) == Some(identity);
        if untouched {
            crate::signal_process(descendant, libc::SIGTERM).unwrap();
        }
        unrelated.wait().unwrap();
        root.kill().unwrap();
        root.wait().unwrap();
        assert!(
            !members.unwrap().contains(&descendant),
            "Unknown PIDs cannot establish ownership of descendants"
        );
        assert!(cleanup.is_err());
        assert!(
            untouched,
            "Never signal descendants attributed only through an unknown PID"
        );
    }
    #[test]
    fn interactive_shell_fallback_snapshot_refuses_partial_or_empty_rows() {
        assert_eq!(
            parse_process_rows("11 1 11 S+\n12 11 11 Z\n").unwrap(),
            vec![(11, 1, 11, false), (12, 11, 11, true)]
        );
        for bad in [
            "",
            " \n",
            "11 1 S",
            "11 1 11 S\nbad row\n",
            "11 1 nope S",
            "11 1 11 S extra",
        ] {
            assert!(parse_process_rows(bad).is_err());
        }
        let pid = std::process::id();
        assert!(ps_process_rows().unwrap().iter().any(|row| row.0 == pid));
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn interactive_shell_native_snapshot_matches_job_control_without_ps() {
        let source = include_str!("interactive_shell.rs");
        let rows_source = source
            .split("\nfn process_rows(")
            .nth(1)
            .unwrap()
            .split("\n#[cfg(unix)]\nfn run_members(")
            .next()
            .unwrap();
        assert!(
            rows_source.contains("super::memory::process_tree()"),
            "macOS scans must use native process enumeration"
        );
        let rows = process_rows().unwrap();
        let current = rows.iter().find(|r| r.0 == std::process::id()).unwrap();
        assert_eq!(current.1, unsafe { libc::getppid() } as u32);
        assert_eq!(current.2, unsafe { libc::getpgrp() } as u32);
        assert!(!current.3);
    }
    #[test]
    fn interactive_shell_recovery_requires_private_current_evidence_and_dead_processes() {
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::process::CommandExt;
        let root = std::env::temp_dir().join(format!("yam-recovery-{}", crate::next_session_id()));
        let history = crate::HistoryStore::open(root.clone()).unwrap();
        let generation = "a".repeat(64);
        let run = "b".repeat(64);
        let session = "s-1-1";
        history
            .start(&crate::SessionSummary {
                session_id: session.into(),
                cwd: root.to_string_lossy().into_owned(),
                command: None,
                status: "running".into(),
                launch: None,
                ssh: None,
            })
            .unwrap();
        history.configure_agent(session, &generation).unwrap();
        history
            .ingest_agent_run(
                session,
                &generation,
                &event("ProcessStart", "native-one", &run),
                Some(&run),
            )
            .unwrap();
        let before = history.get(session).unwrap().agent;
        assert!(recover(&history, session).is_err());
        assert_eq!(history.get(session).unwrap().agent, before);
        let mut helper = std::process::Command::new("/bin/sleep")
            .arg("30")
            .process_group(0)
            .spawn()
            .unwrap();
        let mut group_child = std::process::Command::new("/bin/sleep")
            .arg("30")
            .process_group(helper.id() as i32)
            .spawn()
            .unwrap();
        let mut child = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let mut proof = RecoveryEvidence {
            version: 1,
            terminal: session.into(),
            generation: generation.clone(),
            run: run.clone(),
            helper: helper.id(),
            helper_identity: crate::memory::process_identity(helper.id()).unwrap(),
            members: BTreeMap::from([(
                child.id(),
                crate::memory::process_identity(child.id()).unwrap(),
            )]),
        };
        let path = recovery_path(&root, &generation, &run).unwrap();
        write_recovery(&root, &proof).unwrap();
        assert!(recover(&history, session).is_err());
        helper.kill().unwrap();
        helper.wait().unwrap();
        assert!(
            recover(&history, session).unwrap_err().contains("job"),
            "Unobserved members of the previous job must prevent recovery"
        );
        group_child.kill().unwrap();
        group_child.wait().unwrap();
        assert!(
            recover(&history, session).is_err(),
            "A surviving observed descendant must prevent recovery"
        );
        proof.members.insert(child.id(), 0);
        std::fs::write(&path, serde_json::to_vec(&proof).unwrap()).unwrap();
        assert!(
            recover(&history, session).is_err(),
            "An unidentified observed PID must also block recovery"
        );
        child.kill().unwrap();
        child.wait().unwrap();
        let helper_pid = proof.helper;
        proof.helper = std::process::id();
        proof.helper_identity = 1;
        std::fs::write(&path, serde_json::to_vec(&proof).unwrap()).unwrap();
        assert!(
            recover(&history, session).is_err(),
            "Reused or ambiguous helper PID must prevent recovery"
        );
        proof.helper = helper_pid;
        proof.run = "c".repeat(64);
        std::fs::write(&path, serde_json::to_vec(&proof).unwrap()).unwrap();
        assert!(
            recover(&history, session).is_err(),
            "Late evidence cannot unlock another run"
        );
        proof.run = run.clone();
        std::fs::write(&path, serde_json::to_vec(&proof).unwrap()).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(recover(&history, session).is_err());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        recover(&history, session).unwrap();
        assert_eq!(history.get(session).unwrap().agent.phase, "shell");
        assert_eq!(
            history
                .get(session)
                .unwrap()
                .agent
                .agent_session_id
                .as_deref(),
            Some("native-one")
        );
        assert!(!path.exists());
        recover(&history, session).unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn interactive_shell_resume_keeps_last_connection_and_rejects_source_overrides() {
        let picked: crate::AgentLaunch = serde_json::from_str(include_str!(
            "../../tests/fixtures/picked-codex-launch.json"
        ))
        .unwrap();
        let resume = saved_resume_launch(Some(&picked), "codex", &[]).unwrap();
        assert_eq!(resume, picked);
        assert!(saved_resume_launch(
            Some(&picked),
            "codex",
            &["--profile".into(), "other".into()]
        )
        .is_err());
        assert!(saved_resume_launch(None, "codex", &[]).is_err());
        assert!(saved_resume_launch(Some(&picked), "agy", &[]).is_err());
        let mut api = picked.clone();
        api.extra_args.clear();
        api.provider = Some(
            serde_json::from_value(serde_json::json!({
                "id":"deepseek","model":"fixture-model","base_url":"https://fixture.invalid",
                "api_key_env":"FIXTURE_KEY"
            }))
            .unwrap(),
        );
        let resumed =
            saved_resume_launch(Some(&api), "codex", &["--no-alt-screen".into()]).unwrap();
        assert_eq!(resumed.provider, api.provider);
        for extra in [
            vec!["--model", "other"],
            vec!["-mother"],
            vec!["--profile=other"],
            vec!["--config", r#"model="other""#],
        ] {
            let extra: Vec<_> = extra.into_iter().map(str::to_owned).collect();
            assert!(
                saved_resume_launch(Some(&api), "codex", &extra).is_err(),
                "{extra:?}"
            );
        }

        assert!(saved_resume_launch(
            Some(&api),
            "codex",
            &["-c".into(), r#"model_provider="openai""#.into()]
        )
        .is_err());
    }

    #[test]
    fn pi_resume_keeps_saved_connection_and_billing_flags() {
        let saved: crate::AgentLaunch = serde_json::from_value(serde_json::json!({
            "adapter":"pi","mode":"interactive","extra_args":"--yam-billing subscription","prompt":null
        })).unwrap();
        for extra in [
            vec!["--yam-billing", "configured"],
            vec!["--provider=api"],
            vec!["--yam-gateway", "http://127.0.0.1:9000"],
            vec!["--yam-delegate-connection", "{}"],
            vec!["--yam-routing-off"],
        ] {
            let args: Vec<_> = extra.into_iter().map(str::to_owned).collect();
            assert!(
                saved_resume_launch(Some(&saved), "pi", &args).is_err(),
                "{args:?}"
            );
        }
        let safe =
            saved_resume_launch(Some(&saved), "pi", &["--thinking".into(), "low".into()]).unwrap();
        assert!(safe.extra_args.contains("subscription"));
        assert!(saved_resume_launch(
            Some(&saved),
            "pi",
            &["--append-system-prompt".into(), "--yam-example".into()]
        )
        .is_ok());

        let delegate = |model: &str| {
            serde_json::json!({"adapter":"agy","model":model,"provider":null}).to_string()
        };
        let mut template = saved;
        template.extra_args.push_str(&format!(
            " --yam-delegate-connection={}",
            quote(&delegate("previous"))
        ));
        let updated = configured_launch(
            Some(&template),
            "pi",
            &["--yam-delegate-connection".into(), delegate("next")],
        )
        .unwrap();
        assert!(crate::pi_router::command(std::path::Path::new("pi"), &updated, false).is_ok());
        assert!(!updated.extra_args.contains("previous"));
    }

    #[test]
    fn interactive_shell_invocations_keep_configuration_without_accumulating_arguments() {
        let template = crate::AgentLaunch {
            omp: None,
            adapter: "pi".into(),
            mode: "interactive".into(),
            extra_args: "--yam-small p/small".into(),
            prompt: Some("initial only".into()),
            provider: None,
            codex: None,
            claude_context: None,
            env_refs: BTreeMap::from([("CONFIG_VALUE".into(), "config_ref".into())]),
        };
        let first = configured_launch(
            Some(&template),
            "pi",
            &["--skill".into(), "one's skill".into()],
        )
        .unwrap();
        let second =
            configured_launch(Some(&template), "pi", &["--skill".into(), "two".into()]).unwrap();
        let plain = configured_launch(Some(&template), "pi", &[]).unwrap();
        assert_eq!(
            crate::parse_agent_args(&first.extra_args).unwrap(),
            ["--yam-small", "p/small", "--skill", "one's skill"]
        );
        assert_eq!(
            crate::parse_agent_args(&second.extra_args).unwrap(),
            ["--yam-small", "p/small", "--skill", "two"]
        );
        assert_eq!(plain.extra_args, template.extra_args);
        assert_eq!(plain.env_refs, template.env_refs);
        assert!(plain.prompt.is_none());
        assert_eq!(template.prompt.as_deref(), Some("initial only"));
        assert!(configured_launch(Some(&template), "codex", &[])
            .unwrap()
            .extra_args
            .is_empty());
        assert!(configured_launch(None, "pi", &["bad\0arg".into()]).is_err());
        assert!(configured_launch(None, "pi", &vec!["--offline".into(); 251]).is_err());
        assert!(configured_launch(None, "pi", &["x".repeat(65537)]).is_err());
    }
    #[test]
    fn interactive_shell_owner_uses_terminal_template_for_each_invocation() {
        let source = include_str!("interactive_shell.rs");
        let start = source.split("\npub(super) fn start(").nth(1).unwrap();
        assert!(
            start.contains("configured_launch("),
            "Owner must build each invocation from the immutable terminal template"
        );
        assert!(
            start
                .split_whitespace()
                .collect::<String>()
                .contains("launch_template.as_ref()"),
            "Saved run arguments must not become terminal defaults"
        );
    }
    #[test]
    #[ignore = "explicit process-scan microbenchmark; no desktop or model execution"]
    fn interactive_shell_scan_benchmark() {
        let mut micros = Vec::new();
        for _ in 0..25 {
            let now = std::time::Instant::now();
            run_members(std::process::id(), &mut BTreeMap::new()).unwrap();
            micros.push(now.elapsed().as_micros());
        }
        micros.sort_unstable();
        println!(
            "SCAN_BENCH median_us={} min_us={} max_us={} samples={}",
            micros[12],
            micros[0],
            micros[24],
            micros.len()
        );
    }
    fn event(kind: &str, id: &str, run: &str) -> AgentEvent {
        AgentEvent {
            kind: kind.into(),
            agent_session_id: id.into(),
            turn_id: Some(run.into()),
            permission_key: None,
            source: None,
        }
    }
    #[test]
    fn interactive_shell_process_exit_keeps_history_and_blocks_duplicate_start() {
        let mut state = AgentState {
            generation: "generation".into(),
            ..Default::default()
        };
        state
            .apply(&event("ProcessStart", "native-one", "run-one"))
            .unwrap();
        assert_eq!(state.agent_session_id.as_deref(), Some("native-one"));
        let active = state.clone();
        assert!(state
            .apply(&event("ProcessStart", "native-two", "run-two"))
            .is_err());
        assert_eq!(state, active);
        state
            .apply(&event("ProcessExit", "generation", "old-run"))
            .unwrap();
        assert_eq!(state, active);
        state
            .apply(&event("ProcessExit", "generation", "run-one"))
            .unwrap();
        assert_eq!(state.phase, "shell");
        assert_eq!(state.agent_session_id.as_deref(), Some("native-one"));
        state
            .apply(&event("ProcessStart", "generation", "run-two"))
            .unwrap();
        assert_eq!(state.agent_session_id, None);
    }
    #[test]
    fn interactive_shell_private_manifest_rejects_symlinks_and_public_files() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let root =
            std::env::temp_dir().join(format!("yam-shell-private-{}", crate::next_session_id()));
        std::fs::create_dir(&root).unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        let path = root.join("launch.json");
        std::fs::write(&path, "{}").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(read_manifest(&path).unwrap_err_string().contains("Unsafe"));
        let link = root.join("linked.json");
        symlink(&path, &link).unwrap();
        assert!(read_manifest(&link).is_err());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(read_manifest(&path).unwrap_err_string().contains("Invalid"));
        std::fs::remove_dir_all(&root).unwrap();
    }
    trait ErrorString {
        fn unwrap_err_string(self) -> String;
    }
    impl<T> ErrorString for Result<T, String> {
        fn unwrap_err_string(self) -> String {
            match self {
                Err(e) => e,
                Ok(_) => panic!("expected error"),
            }
        }
    }
    #[test]
    fn interactive_shell_command_reuses_routing_without_replaying_initial_prompt() {
        let root =
            std::env::temp_dir().join(format!("yam-shell-command-{}", crate::next_session_id()));
        std::fs::create_dir(&root).unwrap();
        let prepared = crate::agent_bridge::Prepared::lifecycle().unwrap();
        let mut manifest = Manifest {
            launch: crate::AgentLaunch {
                omp: None,
                adapter: "pi".into(),
                mode: "interactive".into(),
                extra_args: "--yam-small p/small --yam-strong p/strong".into(),
                prompt: Some("do not replay".into()),
                provider: None,
                codex: None,
                claude_context: None,
                env_refs: BTreeMap::new(),
            },
            argv: vec!["/bin/echo".into(), "--".into(), "do not replay".into()],
            env: BTreeMap::from([
                ("YAM_AGENT_ADDRESS".into(), "127.0.0.1:1".into()),
                ("YAM_PI_GENERATION".into(), prepared.generation.clone()),
            ]),
            root: root.clone(),
            cwd: root.clone(),
            terminal: "s-1-1".into(),
            prepared,
            run: None,
        };
        let a = command(&manifest, "new", &[], None, &root).unwrap();
        let args = a.get_argv();
        assert!(!args.iter().any(|s| s == "do not replay"));
        assert!(args.iter().any(|s| s == "--yam-small"));
        assert!(args.iter().any(|s| s == "--extension"));
        assert!(args.iter().any(|s| s == "--session"));
        let id = args.windows(2).find(|a| a[0] == "--session").unwrap()[1].clone();
        let old_entry = root.join("pi-router").join("a".repeat(64)).join("entry.ts");
        let current_entry = args.windows(2).find(|a| a[0] == "--extension").unwrap()[1].clone();
        assert_ne!(old_entry.as_os_str(), current_entry);
        manifest.argv = vec![
            "/bin/echo".into(),
            "--extension".into(),
            old_entry.to_str().unwrap().into(),
            "--session".into(),
            id.to_str().unwrap().into(),
            "--".into(),
            "do not replay".into(),
        ];
        let initial = command(&manifest, "initial", &[], None, &root).unwrap();
        assert_eq!(initial.get_argv()[2], current_entry);
        assert_eq!(initial.get_argv()[4], id);
        assert_eq!(initial.get_argv()[6], "do not replay");
        manifest.argv[2] = root.join("entry.ts").to_str().unwrap().into();
        assert!(command(&manifest, "initial", &[], None, &root).is_err());
        let b = command(&manifest, "new", &[], None, &root).unwrap();
        assert!(!b.get_argv().contains(&id));
        assert!(command(&manifest, "resume", &[], None, &root).is_err());
        let native = crate::gemini_resume::new_id().unwrap();
        std::fs::create_dir_all(root.join("pi-sessions")).unwrap();
        std::fs::write(
            crate::pi_router::session_file(&root, &native).unwrap(),
            format!(
                "{}\n",
                serde_json::json!({"type":"session","id":native,"cwd":root})
            ),
        )
        .unwrap();
        let resumed = command(&manifest, "resume", &[], Some(&native), &root).unwrap();
        assert!(resumed
            .get_argv()
            .iter()
            .any(|v| v.to_string_lossy().contains(&native)));
        assert!(command(&manifest, "resume", &[], Some("invalid"), &root).is_err());
        assert!(command(&manifest, "unknown", &[], None, &root).is_err());

        let old_omp = root
            .join("omp-runtime")
            .join("a".repeat(64))
            .join("extensions/omp-chatgpt/run.mjs");
        manifest.launch.adapter = "omp".into();
        manifest.argv = vec![
            "/bin/echo".into(),
            old_omp.to_str().unwrap().into(),
            "--no-tools".into(),
        ];
        let initial = command(&manifest, "initial", &[], None, &root).unwrap();
        let entry = Path::new(&initial.get_argv()[1]);
        assert_ne!(entry, old_omp);
        assert!(entry.is_file());
        assert!(entry.ends_with("extensions/omp-chatgpt/run.mjs"));
        assert_eq!(initial.get_argv()[2], "--no-tools");
        manifest.argv[1] = root.join("run.mjs").to_str().unwrap().into();
        assert!(command(&manifest, "initial", &[], None, &root).is_err());
        std::fs::remove_dir_all(&root).unwrap();
    }
}

#[cfg(unix)]
pub(super) fn start(
    app: &tauri::AppHandle,
    manager: &super::SessionManager,
    session: &str,
    adapter: &str,
    mode: &str,
    extra: Vec<String>,
    cwd: PathBuf,
) -> Result<serde_json::Value, String> {
    // The existing owner start guard serializes generation changes and native resume validation.
    let _guard = super::worktree_manager::start_guard()?;
    if !matches!(
        adapter,
        "pi" | "codex" | "claude" | "gemini" | "opencode" | "omp" | "dsh" | "agy" | "last"
    ) || !matches!(mode, "new" | "resume")
        || extra.len() > 250
        || extra.iter().any(|s| s.len() > 65536 || s.contains('\0'))
    {
        return Err("Invalid interactive Agent request".into());
    }
    let active = manager
        .sessions
        .lock()
        .map_err(|_| "Session manager unavailable")?
        .get(session)
        .cloned()
        .ok_or("Terminal is no longer running")?;
    if active._interactive_assets.is_none()
        || !matches!(
            active
                .status
                .lock()
                .map_err(|_| "Terminal status unavailable")?
                .as_str(),
            "starting" | "running"
        )
    {
        return Err("This terminal does not support managed interactive Agents".into());
    }
    let history = active.history.clone();
    let record = history.get(session)?;
    let adapter = if adapter == "last" {
        record
            .summary
            .launch
            .as_ref()
            .map_or("pi", |l| l.adapter.as_str())
    } else {
        adapter
    };
    if record.agent.process_run.is_some() && record.agent.phase != "shell" {
        return Err("An Agent is already running or its exit is unconfirmed".into());
    }
    super::validate_working_directory(cwd.to_str().ok_or("Invalid Agent directory")?)?;
    super::worktree_manager::prepare_start(&history.root, &cwd, None)?;
    let mut launch = if mode == "resume" {
        saved_resume_launch(record.summary.launch.as_ref(), adapter, &extra)?
    } else {
        configured_launch(
            active
                ._interactive_assets
                .as_ref()
                .unwrap()
                .launch_template
                .as_ref(),
            adapter,
            &extra,
        )?
    };
    let native = if mode == "resume" {
        if cwd.canonicalize().map_err(|e| e.to_string())?
            != Path::new(&record.summary.cwd)
                .canonicalize()
                .map_err(|e| e.to_string())?
        {
            return Err("Return to the previous Agent directory before resuming".into());
        }
        Some(
            record
                .agent
                .agent_session_id
                .as_deref()
                .filter(|id| super::valid_resume_id(id))
                .ok_or("No trusted native conversation is available")?,
        )
    } else {
        None
    };
    if adapter == "omp" {
        if mode == "resume" {
            launch.omp = record.summary.launch.as_ref().and_then(|l| l.omp.clone());
        } else if let Some(options) = launch.omp.as_mut() {
            options.session = None;
        }
        super::omp_router::prepare_launch(&mut launch, mode == "resume")?;
    }
    super::provider_launch::validate_project(&launch, &cwd)?;
    let executable = super::find_executable(adapter).ok_or("Agent executable is unavailable")?;
    let env =
        super::project_config::resolve_env_refs(&launch.env_refs, &|key| std::env::var(key).ok())?;
    let environment = super::provider_launch::prepare(&history.root, &launch, &|key| {
        env.get(key).cloned().or_else(|| std::env::var(key).ok())
    })?
    .with_project_env(&env);
    if let Some(id) = native {
        if record
            .agent
            .cli_path
            .as_deref()
            .is_some_and(|p| Path::new(p) != executable)
        {
            return Err("The native executable changed; resume was not started".into());
        }
        if matches!(adapter, "claude" | "gemini") {
            use tauri::Manager;
            let config = environment.config_root(
                adapter,
                &cwd,
                &app.path().home_dir().map_err(|e| e.to_string())?,
            );
            if adapter == "claude" {
                super::claude_resume::validate(&config, &cwd, id)?;
            } else {
                super::gemini_resume::validate(&config, &cwd, id)?;
            }
        } else if adapter == "codex" {
            super::agent_bridge::validate_resume(
                &executable,
                &cwd,
                id,
                &launch,
                Some(&environment),
            )?;
        }
    }
    let prepared = match super::agent_bridge::prepare(
        &executable,
        &launch,
        &cwd,
        &history.root,
        Some(&environment),
    ) {
        Ok(p) => p,
        Err(e) if adapter == "pi" => return Err(e),
        Err(_) => super::agent_bridge::Prepared::lifecycle()?,
    };
    let mut base = CommandBuilder::new(&executable);
    base.cwd(&cwd);
    for (k, v) in env {
        base.env(k, v);
    }
    environment.apply_pty(&mut base);
    if adapter == "pi" {
        super::pi_router::set_display_locale(&mut base, app);
    }
    base.env(
        "YAM_PI_CONTROL_FILE",
        super::pi_router::control_file(&history.root, session)?,
    );
    base.env("YAM_PI_GENERATION", &prepared.generation);
    super::background::private_root(&history.root.join("pi-sessions"))?;
    let mut manifest = Manifest {
        launch,
        argv: vec![executable
            .to_str()
            .ok_or("Invalid Agent executable")?
            .into()],
        env: base
            .iter_extra_env_as_str()
            .map(|(k, v)| (k.into(), v.into()))
            .collect(),
        root: history.root.clone(),
        cwd: cwd.clone(),
        terminal: session.into(),
        prepared,
        run: Some(super::agent_bridge::credential()?),
    };
    let mut builder = command(&manifest, mode, &[], native, &cwd)?;
    environment.validate_before_spawn()?;
    // No fallible native probe is allowed after registering this run.
    manager.connect_agent(
        app,
        history.clone(),
        session,
        &manifest.prepared,
        &mut builder,
    )?;
    history.record_interactive_launch(session, &cwd, &manifest.launch, mode == "new")?;
    manifest.argv = builder
        .get_argv()
        .iter()
        .map(|s| {
            s.to_str()
                .map(str::to_string)
                .ok_or("Invalid Agent argument")
        })
        .collect::<Result<_, _>>()?;
    manifest.env = builder
        .iter_extra_env_as_str()
        .map(|(k, v)| (k.into(), v.into()))
        .collect();
    let known = native_argument_identity(&manifest.launch.adapter, &builder)
        .or_else(|| native.map(str::to_string));
    history.ingest_agent_run(
        session,
        &manifest.prepared.generation,
        &super::agent_events::AgentEvent {
            kind: "ProcessStart".into(),
            agent_session_id: known.unwrap_or_else(|| manifest.prepared.generation.clone()),
            turn_id: manifest.run.clone(),
            permission_key: None,
            source: None,
        },
        manifest.run.as_deref(),
    )?;
    use tauri::Emitter;
    let _ = app.emit(
        "agent-state",
        super::SessionMessage {
            session_id: session.into(),
            data: "updated".into(),
        },
    );
    omit_agy_credentials(&mut manifest);
    serde_json::to_value(manifest).map_err(|e| e.to_string())
}

#[cfg(all(test, unix))]
mod wire_tests {
    use super::*;
    use crate::agent_events::AgentEvent;
    use std::sync::Arc;
    fn event(kind: &str, run: &str) -> AgentEvent {
        AgentEvent {
            kind: kind.into(),
            agent_session_id: "generation".into(),
            turn_id: Some(run.into()),
            permission_key: None,
            source: None,
        }
    }
    #[test]
    fn interactive_shell_real_bridge_rejects_duplicate_and_late_events_without_corrupting_active_run(
    ) {
        let root =
            std::env::temp_dir().join(format!("yam-shell-wire-{}", crate::next_session_id()));
        let history = Arc::new(crate::HistoryStore::open(root.clone()).unwrap());
        history
            .start(&crate::SessionSummary {
                session_id: "s-1-1".into(),
                cwd: root.to_string_lossy().into_owned(),
                command: None,
                status: "running".into(),
                launch: None,
                ssh: None,
            })
            .unwrap();
        history.configure_agent("s-1-1", "generation").unwrap();
        let bridge = crate::agent_bridge::Bridge::start(history.clone(), |_, _| {}).unwrap();
        let token = crate::agent_bridge::credential().unwrap();
        bridge.register("s-1-1", &token, "generation").unwrap();
        crate::agent_bridge::submit_run(
            bridge.address,
            &token,
            event("ProcessStart", "one"),
            Some("one".into()),
        )
        .unwrap();
        let before = history.get("s-1-1").unwrap().agent;
        assert!(crate::agent_bridge::submit_run(
            bridge.address,
            &token,
            event("ProcessStart", "two"),
            Some("two".into())
        )
        .is_err());
        assert_eq!(history.get("s-1-1").unwrap().agent, before);
        crate::agent_bridge::submit_run(
            bridge.address,
            &token,
            event("SessionStart", "old"),
            Some("old".into()),
        )
        .unwrap();
        assert_eq!(history.get("s-1-1").unwrap().agent, before);
        crate::agent_bridge::submit_run(
            bridge.address,
            &token,
            event("ProcessExit", "one"),
            Some("one".into()),
        )
        .unwrap();
        let record = history.get("s-1-1").unwrap();
        assert_eq!(record.status, "running");
        assert_eq!(record.agent.phase, "shell");
        assert!(record.ended_at.is_none());
        crate::agent_bridge::submit_run(
            bridge.address,
            &token,
            event("UserPromptSubmit", "one"),
            Some("one".into()),
        )
        .unwrap();
        assert_eq!(history.get("s-1-1").unwrap().agent.phase, "shell");
        bridge.stop();
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    #[ignore = "isolated helper subprocess; called only by the wire integration test"]
    fn interactive_shell_helper_worker() {
        let path = std::env::var_os("YAM_SHELL_TEST_MANIFEST").expect("owned helper fixture only");
        let manifest = read_manifest(Path::new(&path)).unwrap().initial.unwrap();
        let expected = std::env::var("YAM_SHELL_TEST_EXIT")
            .map(|value| value.parse::<i32>().unwrap())
            .unwrap_or(17);
        let result = run(manifest, "initial", &[]);
        if std::env::var_os("YAM_SHELL_TEST_RECOVERY").is_some() {
            assert!(result.unwrap_err().contains("yam-agent recover"));
        } else {
            assert_eq!(result.unwrap(), expected);
        }
    }
    #[test]
    fn interactive_shell_exit_delivery_failure_is_recoverable_without_replaying_cli() {
        use std::os::unix::{fs::PermissionsExt, process::CommandExt};
        let root =
            std::env::temp_dir().join(format!("yam-recovery-wire-{}", crate::next_session_id()));
        let history = Arc::new(crate::HistoryStore::open(root.clone()).unwrap());
        let session = "s-1-1";
        history
            .start(&crate::SessionSummary {
                session_id: session.into(),
                cwd: root.to_string_lossy().into_owned(),
                command: None,
                status: "running".into(),
                launch: None,
                ssh: None,
            })
            .unwrap();
        let prepared = crate::agent_bridge::Prepared::lifecycle().unwrap();
        history
            .configure_agent(session, &prepared.generation)
            .unwrap();
        let bridge = crate::agent_bridge::Bridge::start(history.clone(), |_, _| {}).unwrap();
        bridge
            .register(session, &prepared.token, &prepared.generation)
            .unwrap();
        let dir = root.join("private");
        std::fs::create_dir(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let release = root.join("release");
        let ran = root.join("ran");
        let manifest = Manifest {
            launch: crate::AgentLaunch {
                omp: None,
                adapter: "pi".into(),
                mode: "interactive".into(),
                extra_args: String::new(),
                prompt: None,
                provider: None,
                codex: None,
                claude_context: None,
                env_refs: BTreeMap::new(),
            },
            argv: vec![
                "/bin/sh".into(),
                "-c".into(),
                format!(
                    "printf x >> {}; while [ ! -f {} ]; do sleep 0.02; done; exit 17",
                    quote(ran.to_str().unwrap()),
                    quote(release.to_str().unwrap())
                ),
                "--extension".into(),
                crate::pi_router::stage(&root)
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .into(),
            ],
            env: BTreeMap::from([("YAM_AGENT_ADDRESS".into(), bridge.address.to_string())]),
            root: root.clone(),
            cwd: root.clone(),
            terminal: session.into(),
            prepared,
            run: None,
        };
        let path = dir.join("launch.json");
        std::fs::write(
            &path,
            serde_json::to_vec(&LaunchFile {
                terminal: session.into(),
                initial: Some(manifest),
            })
            .unwrap(),
        )
        .unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let mut helper = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--ignored",
                "--exact",
                "interactive_shell::wire_tests::interactive_shell_helper_worker",
                "--nocapture",
            ])
            .env("YAM_SHELL_TEST_MANIFEST", path)
            .env("YAM_SHELL_TEST_RECOVERY", "1")
            .current_dir(&root)
            .process_group(0)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(8);
        while !ran.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(ran.exists());
        bridge.stop();
        std::fs::write(release, "").unwrap();
        while helper.try_wait().unwrap().is_none() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        if helper.try_wait().unwrap().is_none() {
            helper.kill().unwrap();
        }
        assert!(helper.wait().unwrap().success());
        assert_ne!(history.get(session).unwrap().agent.phase, "shell");
        recover(&history, session).unwrap();
        assert_eq!(history.get(session).unwrap().agent.phase, "shell");
        assert_eq!(
            std::fs::read_to_string(ran).unwrap(),
            "x",
            "Recovery must not run the CLI a second time"
        );
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn interactive_shell_real_helper_reports_cli_failure_but_keeps_terminal_running() {
        use std::os::unix::fs::PermissionsExt;
        let root =
            std::env::temp_dir().join(format!("yam-shell-helper-{}", crate::next_session_id()));
        let history = Arc::new(crate::HistoryStore::open(root.clone()).unwrap());
        history
            .start(&crate::SessionSummary {
                session_id: "s-1-1".into(),
                cwd: root.to_string_lossy().into_owned(),
                command: None,
                status: "running".into(),
                launch: None,
                ssh: None,
            })
            .unwrap();
        let prepared = crate::agent_bridge::Prepared::lifecycle().unwrap();
        history
            .configure_agent("s-1-1", &prepared.generation)
            .unwrap();
        let bridge = crate::agent_bridge::Bridge::start(history.clone(), |_, _| {}).unwrap();
        bridge
            .register("s-1-1", &prepared.token, &prepared.generation)
            .unwrap();
        let dir = root.join("private");
        std::fs::create_dir(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let path = dir.join("launch.json");
        let manifest = Manifest {
            launch: crate::AgentLaunch {
                omp: None,
                adapter: "pi".into(),
                mode: "interactive".into(),
                extra_args: String::new(),
                prompt: None,
                provider: None,
                codex: None,
                claude_context: None,
                env_refs: BTreeMap::new(),
            },
            argv: vec![
                "/bin/sh".into(),
                "-c".into(),
                "test \"$ONLY_AGENT_VALUE\" = scoped || exit 91; printf '\\033[?9h\\033[?1000h\\033[?1002h\\033[?1003h\\033[?1004h\\033[?1005h\\033[?1006h\\033[?1015h\\033[?1016h\\033[?1049h\\033[?2004h'; if test -n \"$YAM_SHELL_TEST_PS\"; then i=0; while test $i -lt 200; do /bin/ps -p $$ -o pid= | head -1 >/dev/null; i=$((i+1)); done; fi; sleep 30 </dev/null >/dev/null 2>&1 & echo $! > \"$CHILD_PID_FILE\"; if test -n \"$YAM_SHELL_TEST_SIGNAL\"; then kill -\"$YAM_SHELL_TEST_SIGNAL\" $$; fi; exit \"$YAM_SHELL_TEST_EXIT\"".into(),
                "--extension".into(),
                crate::pi_router::stage(&root).unwrap().to_str().unwrap().into(),
            ],
            env: BTreeMap::from([
                ("YAM_AGENT_ADDRESS".into(), bridge.address.to_string()),
                ("ONLY_AGENT_VALUE".into(), "scoped".into()),
                ("CHILD_PID_FILE".into(),root.join("child.pid").to_string_lossy().into_owned()),
            ]),
            root: root.clone(),
            cwd: root.clone(),
            terminal: "s-1-1".into(),
            prepared,
            run: None,
        };
        std::fs::write(
            &path,
            serde_json::to_vec(&LaunchFile {
                terminal: "s-1-1".into(),
                initial: Some(manifest),
            })
            .unwrap(),
        )
        .unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let helper = root.join("real-helper");
        std::fs::write(&helper,format!("#!/bin/sh\nexec {} --ignored --exact interactive_shell::wire_tests::interactive_shell_helper_worker --nocapture\n",quote(std::env::current_exe().unwrap().to_str().unwrap()))).unwrap();
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::write(root.join(".zshrc"), "PROMPT='REAL_READY>'\n").unwrap();
        std::fs::write(root.join(".bashrc"), "PS1='REAL_READY>'\n").unwrap();
        std::fs::write(root.join(".bash_profile"), "source ~/.bashrc\n").unwrap();
        for (program, signal, expected) in [
            ("/bin/zsh", "", 0),
            ("/bin/bash", "", 0),
            ("/bin/zsh", "", 17),
            ("/bin/bash", "", 17),
            ("/bin/zsh", "INT", 130),
            ("/bin/bash", "INT", 130),
            ("/bin/zsh", "TERM", 143),
            ("/bin/bash", "TERM", 143),
        ] {
            let assets_root = root.join(format!(
                "{}-{signal}-{expected}-assets",
                Path::new(program).file_name().unwrap().to_str().unwrap()
            ));
            std::fs::create_dir(&assets_root).unwrap();
            let (mut builder, _assets) = shell(
                &assets_root,
                Path::new(program),
                &helper,
                &path,
                "pi",
                true,
                None,
                (false, false),
            )
            .unwrap();
            builder.env("HOME", &root);
            builder.env("YAM_ZSH_ENV_PRESENT", "0");
            builder.env("YAM_SHELL_TEST_MANIFEST", &path);
            builder.env("YAM_SHELL_TEST_SIGNAL", signal);
            builder.env("YAM_SHELL_TEST_EXIT", expected.to_string());
            builder.env(
                "YAM_SHELL_TEST_PS",
                if program.ends_with("zsh") && expected == 0 {
                    "1"
                } else {
                    ""
                },
            );
            builder.cwd(&root);
            let pair = portable_pty::native_pty_system()
                .openpty(portable_pty::PtySize {
                    rows: 24,
                    cols: 100,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .unwrap();
            let mut child = pair.slave.spawn_command(builder).unwrap();
            let mut writer = pair.master.take_writer().unwrap();
            let mut reader = pair.master.try_clone_reader().unwrap();
            drop(pair.slave);
            use std::io::{Read, Write};
            let (tx, rx) = std::sync::mpsc::channel();
            let reading = std::thread::spawn(move || {
                let mut b = [0; 4096];
                while let Ok(n) = reader.read(&mut b) {
                    if n == 0 || tx.send(b[..n].to_vec()).is_err() {
                        break;
                    }
                }
            });
            let mut output = String::new();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            while !output.contains("REAL_READY>") && std::time::Instant::now() < deadline {
                if let Ok(b) = rx.recv_timeout(std::time::Duration::from_millis(20)) {
                    output.push_str(&String::from_utf8_lossy(&b));
                }
            }
            let _ = writer.write_all(b"printf 'AFTER_REAL_HELPER\\n'; exit\n");
            while child.try_wait().unwrap().is_none() && std::time::Instant::now() < deadline {
                if let Ok(b) = rx.recv_timeout(std::time::Duration::from_millis(20)) {
                    output.push_str(&String::from_utf8_lossy(&b));
                }
            }
            if child.try_wait().unwrap().is_none() {
                child.kill().unwrap();
            }
            child.wait().unwrap();
            drop(writer);
            drop(pair.master);
            reading.join().unwrap();
            while let Ok(b) = rx.try_recv() {
                output.push_str(&String::from_utf8_lossy(&b));
            }
            assert!(
                output.contains(&format!("Agent exited ({expected}). Shell ready")),
                "real initial helper failed for {program}: {output}"
            );
            assert!(output.contains("AFTER_REAL_HELPER"));
            let returned = output.find("Agent exited (").unwrap();
            for mode in [
                9, 1000, 1002, 1003, 1004, 1005, 1006, 1015, 1016, 1049, 2004,
            ] {
                let enabled = output.find(&format!("\x1b[?{mode}h")).unwrap();
                assert!(
                    output[enabled..returned].contains(&format!("\x1b[?{mode}l")),
                    "Mouse mode {mode} must be disabled before returning to {program}: {output}"
                );
            }
        }
        let record = history.get("s-1-1").unwrap();
        assert_eq!(record.status, "running");
        assert_eq!(record.agent.phase, "shell");
        assert!(record.ended_at.is_none());
        let pid: i32 = std::fs::read_to_string(root.join("child.pid"))
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let status = std::process::Command::new("/bin/ps")
            .args(["-p", &pid.to_string(), "-o", "stat="])
            .output()
            .unwrap();
        let alive = status.status.success()
            && !String::from_utf8_lossy(&status.stdout)
                .trim_start()
                .starts_with('Z');
        if alive {
            unsafe {
                libc::kill(pid, libc::SIGKILL);
            }
        }
        assert!(!alive, "CLI child survived a reported ProcessExit");
        assert!(std::env::var_os("ONLY_AGENT_VALUE").is_none());
        bridge.stop();
        std::fs::remove_dir_all(root).unwrap();
    }
}
