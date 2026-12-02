use crate::agent_events::AgentEvent;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const MAX_WIRE_BYTES: u64 = 4096;
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Wire {
    version: u8,
    token: String,
    event: AgentEvent,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    capture_until_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    run: Option<String>,
}
fn epoch_millis() -> Option<u64> {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis()
        .try_into()
        .ok()
}

fn hook_capture_until(mode: Option<&str>, kind: &str, capability: Option<&str>) -> Option<u64> {
    if capability == Some("1")
        && mode == Some("--yam-agent-hook")
        && matches!(kind, "UserPromptSubmit" | "Stop")
    {
        epoch_millis()?.checked_add(280)
    } else {
        None
    }
}

fn capture_deadline(until: Option<u64>) -> Option<std::time::Instant> {
    let remaining = until?.saturating_sub(epoch_millis()?);
    // Rust hook senders wait 350 ms. Pi's acknowledged lifecycle callbacks wait one second.
    (remaining <= 1000).then(|| std::time::Instant::now() + Duration::from_millis(remaining))
}
fn read_wire(reader: impl Read) -> Result<Wire, String> {
    let mut bytes = Vec::new();
    reader
        .take(MAX_WIRE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_WIRE_BYTES {
        return Err("Agent event too large".into());
    }
    let wire: Wire = serde_json::from_slice(&bytes).map_err(|_| "Invalid agent event schema")?;
    if wire.version != 1
        || wire.token.len() != 64
        || !wire.token.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err("Invalid agent protocol or credential".into());
    }
    Ok(wire)
}
fn read_connection(stream: &mut TcpStream, stopping: &AtomicBool) -> Result<Wire, String> {
    // Accepted sockets inherit nonblocking mode on some platforms. A per-read timeout
    // alone also lets a slow sender hold the only receiver indefinitely.
    stream.set_nonblocking(false).map_err(|e| e.to_string())?;
    let deadline = std::time::Instant::now() + Duration::from_millis(350);
    let mut bytes = Vec::new();
    let mut buffer = [0u8; 1024];
    loop {
        if stopping.load(Ordering::Acquire) {
            return Err("Agent bridge stopping".into());
        }
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() {
            return Err("Agent event deadline exceeded".into());
        }
        stream
            .set_read_timeout(Some(remaining.min(Duration::from_millis(50))))
            .map_err(|e| e.to_string())?;
        match stream.read(&mut buffer) {
            Ok(0) => return read_wire(bytes.as_slice()),
            Ok(size) => {
                bytes.extend_from_slice(&buffer[..size]);
                if bytes.len() as u64 > MAX_WIRE_BYTES {
                    return Err("Agent event too large".into());
                }
                // Explicit framing avoids relying on runtimes' differing TCP half-close behavior.
                if bytes.ends_with(b"\n") {
                    return read_wire(bytes.as_slice());
                }
            }
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock
                        | std::io::ErrorKind::TimedOut
                        | std::io::ErrorKind::Interrupted
                ) => {}
            Err(e) => return Err(e.to_string()),
        }
    }
}
fn local_address(value: &str) -> Result<SocketAddr, String> {
    let address: SocketAddr = value.parse().map_err(|_| "Invalid agent address")?;
    if address.ip() != std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST) || address.port() == 0 {
        return Err("Agent address must be IPv4 loopback".into());
    }
    Ok(address)
}
#[cfg(any(test, not(target_os = "macos")))]
fn previous_notify(response: &serde_json::Value) -> Result<Vec<String>, String> {
    let config = response
        .get("result")
        .and_then(|v| v.get("config"))
        .filter(|v| v.is_object())
        .ok_or("Cannot read effective agent configuration")?;
    if let Some(hooks) = config.get("hooks").filter(|v| !v.is_null()) {
        let hooks = hooks.as_object().ok_or("Invalid existing agent hooks")?;
        // CLI overrides replace config.toml arrays, unlike independent hook files.
        for kind in [
            "SessionStart",
            "UserPromptSubmit",
            "Stop",
            "Interrupt",
            "PermissionRequest",
            "PostToolUse",
        ] {
            if let Some(groups) = hooks.get(kind) {
                let groups = groups.as_array().ok_or("Invalid existing agent hooks")?;
                if !groups.is_empty() {
                    return Err(format!("Existing {kind} config hooks require manual hook integration; existing CLI behavior is preserved"));
                }
            }
        }
    }
    match config.get("notify") {
        None | Some(serde_json::Value::Null) => Ok(vec![]),
        Some(serde_json::Value::Array(values)) => values
            .iter()
            .map(|v| {
                v.as_str()
                    .filter(|s| !s.contains(char::from(0)))
                    .map(str::to_string)
                    .ok_or_else(|| "Invalid existing notify callback".into())
            })
            .collect(),
        _ => Err("Invalid existing notify callback".into()),
    }
}
fn normalize(value: &serde_json::Value, notify: bool) -> Result<AgentEvent, String> {
    if !notify && value.get("agent_id").is_some_and(|id| !id.is_null()) {
        return Err("Subagent hook is not a root session event".into());
    }
    let kind = if notify {
        if value.get("type").and_then(|v| v.as_str()) != Some("agent-turn-complete") {
            return Err("Unsupported notify event".into());
        }
        "TurnComplete"
    } else {
        value
            .get("hook_event_name")
            .and_then(|v| v.as_str())
            .ok_or("Missing hook event")?
    };
    let kind = match kind {
        "PostToolUse" | "PostToolUseFailure" => "ToolProgress",
        other => other,
    };
    if ![
        "SessionStart",
        "UserPromptSubmit",
        "Stop",
        "Interrupt",
        "PermissionRequest",
        "TurnComplete",
        "ToolProgress",
        "TurnFailed",
        "ResponseReady",
    ]
    .contains(&kind)
    {
        return Err("Unsupported hook event".into());
    }
    let identity = |key: &str| {
        value
            .get(key)
            .and_then(|v| v.as_str())
            .filter(|s| {
                !s.is_empty()
                    && s.len() <= 128
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            })
            .map(str::to_string)
    };
    let agent_session_id = identity(if notify { "thread-id" } else { "session_id" })
        .ok_or("Missing agent session identity")?;
    let turn_id = identity(if notify { "turn-id" } else { "turn_id" });
    if kind != "SessionStart" && turn_id.is_none() {
        return Err("Missing agent turn identity".into());
    }
    Ok(AgentEvent {
        kind: kind.into(),
        agent_session_id,
        turn_id,
        source: None,
        permission_key: if ["PermissionRequest", "ToolProgress"].contains(&kind) {
            permission_key(value)
        } else {
            None
        },
    })
}
fn permission_key(value: &serde_json::Value) -> Option<String> {
    let name = value["tool_name"].as_str()?;
    if !value["tool_input"].is_object() {
        return None;
    }
    // ponytail: identical concurrent tool inputs share a key; use native call IDs
    // when the CLI supplies them. Correlation only, not a security identity. Keep commands and arguments
    // out of persisted receipts and diagnostics.
    let input = serde_json::to_vec(&serde_json::json!([name, value["tool_input"]])).ok()?;
    let hash = input.iter().fold(0xcbf29ce484222325_u64, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3)
    });
    Some(format!("tool-{hash:016x}"))
}
fn normalize_claude(value: &serde_json::Value) -> Result<AgentEvent, String> {
    let kind = match value["hook_event_name"].as_str() {
        Some("SessionStart") => "SessionStart",
        Some("UserPromptSubmit") => "UserPromptSubmit",
        Some("PermissionRequest") => "PermissionRequest",
        Some("PostToolUse" | "PostToolUseFailure") => "ToolProgress",
        Some("StopFailure") => "TurnFailed",
        Some("Stop")
            if value["last_assistant_message"]
                .as_str()
                .is_some_and(|message| !message.trim().is_empty()) =>
        {
            "ResponseReady"
        }
        _ => return Err("Unsupported Claude hook event".into()),
    };
    // Claude prompt_id is the native per-prompt UUID. Never invent a counter or
    // read a potentially delayed transcript to correlate a turn.
    let mut event = normalize(
        &serde_json::json!({
            "hook_event_name":kind,
            "session_id":value["session_id"],
            "turn_id":value["prompt_id"],
        }),
        false,
    )?;
    event.source = Some("claude".into());
    if ["PermissionRequest", "ToolProgress"].contains(&event.kind.as_str()) {
        event.permission_key = permission_key(value);
    }
    Ok(event)
}
fn claude_args(exe: &str) -> Result<Vec<String>, String> {
    if exe.is_empty() || exe.contains(['\0', '\n', '\r']) {
        return Err("Invalid helper executable path".into());
    }
    let mut hooks = serde_json::Map::new();
    for kind in [
        "SessionStart",
        "UserPromptSubmit",
        "PermissionRequest",
        "PostToolUse",
        "PostToolUseFailure",
        "StopFailure",
        "Stop",
    ] {
        // PermissionRequest carries tool identity; Notification(permission_prompt)
        // repeats the same request without that identity and cannot be cleared safely.
        let group = serde_json::json!({"hooks":[{"type":"command","command":exe,"args":["--yam-claude-hook"],"timeout":2}]});
        hooks.insert(kind.into(), serde_json::json!([group]));
    }
    Ok(vec![
        "--settings".into(),
        serde_json::json!({"hooks":hooks}).to_string(),
    ])
}
pub(super) fn claude_hook_plugin(
    exe: &str,
    assets: &std::path::Path,
) -> Result<Vec<String>, String> {
    use std::hash::{Hash, Hasher};
    let hooks: serde_json::Value =
        serde_json::from_str(&claude_args(exe)?[1]).map_err(|_| "Invalid YAM hooks")?;
    let manifest = serde_json::json!({"name":"yam-session-hooks", "version":"1.0.0", "description":"YAM session lifecycle callbacks", "author":{"name":"Jeff.Liu"}, "hooks": hooks["hooks"]}).to_string();
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    manifest.hash(&mut hash);
    let helpers = assets.join("helpers");
    let plugin = helpers.join(format!("claude-hooks-{:016x}", hash.finish()));
    let directory = plugin.join(".claude-plugin");
    for path in [&helpers, &plugin, &directory] {
        super::background::private_root(path)?;
    }
    let path = directory.join("plugin.json");
    if std::fs::symlink_metadata(&path).is_err() {
        let mut file = super::background::private_file(&path, true)?;
        file.write_all(manifest.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|_| "Cannot store YAM Claude plugin")?;
    }
    let mut bytes = Vec::new();
    super::background::private_file(&path, false)?
        .take(manifest.len() as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Cannot inspect YAM Claude plugin")?;
    if bytes != manifest.as_bytes() {
        return Err("Existing YAM Claude plugin differs; integration was not injected".into());
    }
    Ok(vec![
        "--plugin-dir".into(),
        plugin.to_str().ok_or("Invalid YAM plugin path")?.into(),
    ])
}

fn claude_settings_args(
    exe: &str,
    args: &[String],
    assets: &std::path::Path,
) -> Result<Vec<String>, String> {
    let mut injected = claude_args(exe)?;
    let last = args
        .iter()
        .enumerate()
        .filter_map(|(index, arg)| {
            if arg == "--settings" {
                args.get(index + 1).map(String::as_str)
            } else {
                arg.strip_prefix("--settings=")
            }
        })
        .next_back();
    let Some(settings) = last else {
        return Ok(injected);
    };
    // File settings anchor permissions/sandbox to their directory; keep the native file untouched.
    if !settings.starts_with('{') {
        return claude_hook_plugin(exe, assets);
    }
    let mut settings: serde_json::Value =
        serde_json::from_str(settings).map_err(|_| "Invalid Claude settings")?;
    let settings = settings.as_object_mut().ok_or("Invalid Claude settings")?;
    let hooks = settings
        .entry("hooks")
        .or_insert_with(|| serde_json::json!({}))
        .as_object_mut()
        .ok_or("Invalid Claude hooks")?;
    let native: serde_json::Value =
        serde_json::from_str(&injected[1]).map_err(|_| "Invalid YAM hooks")?;
    for (event, groups) in native["hooks"].as_object().ok_or("Invalid YAM hooks")? {
        hooks
            .entry(event.clone())
            .or_insert_with(|| serde_json::json!([]))
            .as_array_mut()
            .ok_or("Invalid Claude hook group")?
            .extend(
                groups
                    .as_array()
                    .ok_or("Invalid YAM hook group")?
                    .iter()
                    .cloned(),
            );
    }
    injected[1] = serde_json::to_string(settings).map_err(|_| "Invalid Claude settings")?;
    Ok(injected)
}
pub(super) fn credential() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    #[cfg(unix)]
    std::fs::File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut bytes))
        .map_err(|_| "Secure random source unavailable")?;
    #[cfg(windows)]
    {
        #[link(name = "bcrypt")]
        extern "system" {
            fn BCryptGenRandom(
                provider: *mut std::ffi::c_void,
                buffer: *mut u8,
                length: u32,
                flags: u32,
            ) -> i32;
        }
        // BCRYPT_USE_SYSTEM_PREFERRED_RNG with a null provider uses the OS CSPRNG.
        if unsafe { BCryptGenRandom(std::ptr::null_mut(), bytes.as_mut_ptr(), 32, 2) } < 0 {
            return Err("Secure random source unavailable".into());
        }
    }
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}
fn delivery_foreground<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    gui: impl FnOnce() -> bool,
) -> bool {
    use tauri::Manager;
    let manager = app.state::<super::SessionManager>();
    if manager.background_owner {
        manager
            .desktop_focus
            .lock()
            .is_ok_and(|focus| focus.1 && focus.0.elapsed() < Duration::from_secs(3))
    } else {
        gui()
    }
}

pub(super) struct Bridge {
    pub(super) address: SocketAddr,
    bindings: Arc<Mutex<HashMap<String, (String, String)>>>,
    history: Arc<super::HistoryStore>,
    stopping: Arc<AtomicBool>,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
    delivery_worker: Mutex<Option<std::thread::JoinHandle<()>>>,
    pub(super) context: Arc<Mutex<(bool, Option<String>, bool)>>,
    pub(super) retry: Arc<std::sync::atomic::AtomicU64>,
}
impl Bridge {
    pub(super) fn retire_stopped(runtime: &mut Option<Self>) -> Result<(), String> {
        if let Some(bridge) = runtime.as_ref() {
            if bridge.stopping.load(Ordering::Acquire) {
                bridge.stop_until(std::time::Instant::now())?;
                *runtime = None;
            }
        }
        Ok(())
    }
    pub(super) fn start(
        history: Arc<super::HistoryStore>,
        changed: impl Fn(&str, Option<String>) + Send + 'static,
    ) -> Result<Self, String> {
        let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
        let address = listener.local_addr().map_err(|e| e.to_string())?;
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let bindings = Arc::new(Mutex::new(HashMap::<String, (String, String)>::new()));
        let stopping = Arc::new(AtomicBool::new(false));
        let routes = bindings.clone();
        let stop = stopping.clone();
        let store = history.clone();
        let worker = std::thread::spawn(move || {
            // ponytail: serialize bounded local events; use a bounded worker pool only if measured hook latency requires it.
            while !stop.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((mut stream, peer)) => {
                        let result = (|| {
                            if peer.ip() != address.ip() {
                                return Err("Non-local agent event".into());
                            }
                            stream
                                .set_write_timeout(Some(Duration::from_millis(350)))
                                .map_err(|e| e.to_string())?;
                            let wire = read_connection(&mut stream, &stop)?;
                            let (id, generation) = routes
                                .lock()
                                .map_err(|_| "Agent routing lock poisoned")?
                                .get(&wire.token)
                                .cloned()
                                .ok_or("Unknown agent credential")?;
                            if let Err(error) = store.ingest_agent_run_before(
                                &id,
                                &generation,
                                &wire.event,
                                wire.run.as_deref(),
                                capture_deadline(wire.capture_until_ms),
                            ) {
                                if wire.event.kind != "ProcessStart" {
                                    let _ = store.agent_failure(&id, &generation, &error);
                                }
                                changed(
                                    &id,
                                    Some(format!("Agent event could not be saved: {error}")),
                                );
                                return Err(error);
                            }
                            changed(&id, None);
                            Ok::<(), String>(())
                        })();
                        let _ = stream.write_all(if result.is_ok() {
                            b"{\"accepted\":true}"
                        } else {
                            b"{\"accepted\":false}"
                        });
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10))
                    }
                    Err(_) => break,
                }
            }
        });
        Ok(Self {
            address,
            bindings,
            history,
            stopping,
            worker: Mutex::new(Some(worker)),
            delivery_worker: Mutex::new(None),
            context: Arc::new(Mutex::new((false, None, false))),
            retry: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        })
    }
    pub(super) fn start_delivery(&self, app: tauri::AppHandle) -> Result<(), String> {
        use tauri::Manager;
        self.start_delivery_with(
            app,
            |app| {
                delivery_foreground(app, || {
                    app.get_window("main")
                        .is_some_and(|window| window.is_focused().unwrap_or(false))
                })
            },
            |app, id, project, title, body, kind| {
                super::send_native_notification(app.clone(), id.into(), project, title, body, kind)
            },
        )
    }

    fn start_delivery_with<R: tauri::Runtime>(
        &self,
        app: tauri::AppHandle<R>,
        foreground: impl Fn(&tauri::AppHandle<R>) -> bool + Send + 'static,
        send_native: impl Fn(&tauri::AppHandle<R>, &str, &str, String, String, &str) -> Result<(), String>
            + Send
            + 'static,
    ) -> Result<(), String> {
        use tauri::Emitter;
        let mut worker = self
            .delivery_worker
            .lock()
            .map_err(|_| "Agent delivery lock poisoned")?;
        if worker.is_some() {
            return Ok(());
        }
        let history = self.history.clone();
        let context = self.context.clone();
        let stop = self.stopping.clone();
        let retry = self.retry.clone();
        *worker = Some(std::thread::spawn(move || {
            let mut queue = super::agent_events::DeliveryQueue::default();
            let started = std::time::Instant::now();
            let mut epoch = retry.load(Ordering::Acquire);
            while !stop.load(Ordering::Acquire) {
                if let Ok(context) = context.lock().map(|c| c.clone()) {
                    if epoch != retry.load(Ordering::Acquire) {
                        epoch = retry.load(Ordering::Acquire);
                        queue.retry();
                    }
                    let foreground = foreground(&app);
                    let result = queue.tick(
                        &history,
                        started.elapsed().as_millis().min(u64::MAX as u128) as u64,
                        if foreground {
                            context.1.as_deref()
                        } else {
                            None
                        },
                        !context.0 || context.2,
                        |id, entry| {
                            let (title, body) = super::system_entry::notification_round(
                                &entry.kind,
                                super::system_entry::notification_chinese(&app),
                            );
                            history.native_delivery(
                                id,
                                super::agent_events::NativeSource::Round(entry),
                                |record| {
                                    send_native(
                                        &app,
                                        id,
                                        &record.summary.cwd,
                                        title,
                                        body,
                                        &entry.kind,
                                    )
                                },
                            )
                        },
                    );
                    match result {
                        Ok(ids) => {
                            for id in ids {
                                let _ = app.emit(
                                    "agent-state",
                                    super::SessionMessage {
                                        session_id: id,
                                        data: "updated".into(),
                                    },
                                );
                            }
                        }
                        Err(error) => {
                            let _ = app.emit(
                                "session-error",
                                super::SessionMessage {
                                    session_id: String::new(),
                                    data: error,
                                },
                            );
                        }
                    }
                }
                std::thread::sleep(Duration::from_millis(200));
            }
        }));
        Ok(())
    }

    pub(super) fn register(
        &self,
        session: &str,
        token: &str,
        generation: &str,
    ) -> Result<(), String> {
        let records = self.history.list()?;
        let mut routes = self
            .bindings
            .lock()
            .map_err(|_| "Agent routing lock poisoned")?;
        routes.retain(|_, (id, generation)| {
            records.iter().any(|r| {
                r.summary.session_id == *id
                    && r.agent.generation == *generation
                    && ["starting", "running"].contains(&r.status.as_str())
            })
        });
        if self.stopping.load(Ordering::Acquire) || routes.len() >= 256 {
            return Err("Agent bridge capacity reached or closing".into());
        }
        if !records
            .iter()
            .any(|r| r.summary.session_id == session && r.agent.generation == generation)
        {
            return Err("Unknown agent launch".into());
        }
        if token.len() != 64
            || !token.bytes().all(|b| b.is_ascii_hexdigit())
            || routes.contains_key(token)
        {
            return Err("Invalid or duplicate agent credential".into());
        }
        routes.insert(token.into(), (session.into(), generation.into()));
        Ok(())
    }
    pub(super) fn stop(&self) {
        let _ = self.stop_until(std::time::Instant::now() + Duration::from_millis(500));
    }
    pub(super) fn stop_until(&self, deadline: std::time::Instant) -> Result<(), String> {
        self.stopping.store(true, Ordering::Release);
        for worker in [&self.worker, &self.delivery_worker] {
            let mut worker = worker.lock().map_err(|_| "Agent cleanup lock poisoned")?;
            while worker.as_ref().is_some_and(|worker| !worker.is_finished()) {
                if std::time::Instant::now() >= deadline {
                    return Err("Agent notification cleanup timed out; the application remains open and unread receipts are preserved".into());
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            if let Some(worker) = worker.take() {
                worker.join().map_err(|_| "Agent worker panicked")?;
            }
        }
        Ok(())
    }
}
impl Drop for Bridge {
    fn drop(&mut self) {
        self.stop();
    }
}
pub(super) fn submit(address: SocketAddr, token: &str, event: AgentEvent) -> Result<(), String> {
    submit_run(address, token, event, std::env::var("YAM_AGENT_RUN").ok())
}
pub(super) fn submit_run(
    address: SocketAddr,
    token: &str,
    event: AgentEvent,
    run: Option<String>,
) -> Result<(), String> {
    send_event(address, token, event, run, None)
}

fn send_event(
    address: SocketAddr,
    token: &str,
    event: AgentEvent,
    run: Option<String>,
    capture_until_ms: Option<u64>,
) -> Result<(), String> {
    let address = local_address(&address.to_string())?;
    let bytes = serde_json::to_vec(&Wire {
        version: 1,
        token: token.into(),
        capture_until_ms,
        run,
        event,
    })
    .map_err(|e| e.to_string())?;
    read_wire(bytes.as_slice())?;
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_millis(350))
        .map_err(|e| e.to_string())?;
    stream
        .set_read_timeout(Some(Duration::from_millis(350)))
        .map_err(|e| e.to_string())?;
    stream
        .set_write_timeout(Some(Duration::from_millis(350)))
        .map_err(|e| e.to_string())?;
    stream.write_all(&bytes).map_err(|e| e.to_string())?;
    stream
        .shutdown(Shutdown::Write)
        .map_err(|e| e.to_string())?;
    let mut reply = Vec::new();
    stream
        .take(128)
        .read_to_end(&mut reply)
        .map_err(|e| e.to_string())?;
    let accepted = serde_json::from_slice::<serde_json::Value>(&reply)
        .map_err(|_| "Invalid agent acknowledgement")?;
    if accepted.get("accepted").and_then(|v| v.as_bool()) != Some(true) {
        return Err("Agent event was not committed".into());
    }
    Ok(())
}
fn forward_previous(args: &[String], raw: &str) -> Result<(), String> {
    let Some(program) = args.first() else {
        return Ok(());
    };
    let mut child = std::process::Command::new(program)
        .args(&args[1..])
        .arg(raw)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|_| "Existing notify callback could not start")?;
    // The existing callback remains asynchronous; reap it without delaying the agent turn.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}
pub(crate) fn helper_entry() -> bool {
    let mut args = std::env::args();
    args.next();
    let mode = args.next();
    let notify = match mode.as_deref() {
        Some("--yam-agent-hook") => false,
        Some("--yam-agent-notify") => true,
        Some("--yam-claude-hook") => false,
        #[cfg(target_os = "macos")]
        Some("--yam-codex-outcome") => false,
        _ => return false,
    };
    let raw = (|| {
        if notify {
            let raw = args.next().ok_or("Missing notify payload")?;
            if raw.len() > 512 * 1024 {
                return Err("Agent payload too large");
            }
            Ok(raw)
        } else {
            let mut bytes = Vec::new();
            std::io::stdin()
                .take(512 * 1024 + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| "Cannot read hook payload")?;
            if bytes.len() > 512 * 1024 {
                return Err("Agent payload too large");
            }
            String::from_utf8(bytes).map_err(|_| "Invalid hook encoding")
        }
    })();
    let result = (|| {
        let raw = raw.map_err(str::to_string)?;
        let original = (|| {
            if notify {
                let callback = std::env::var("YAM_PREVIOUS_NOTIFY")
                    .map_err(|_| "Missing preserved notify callback")?;
                let callback: Vec<String> = serde_json::from_str(&callback)
                    .map_err(|_| "Invalid preserved notify callback")?;
                forward_previous(&callback, &raw)
            } else {
                Ok(())
            }
        })();
        // Forwarding failure must not prevent YAM from receiving its own event.
        let own = (|| {
            let value: serde_json::Value =
                serde_json::from_str(&raw).map_err(|_| "Invalid native agent payload")?;
            #[cfg(target_os = "macos")]
            if mode.as_deref() == Some("--yam-codex-outcome") {
                if let Some(event) = crate::codex_outcome::run(&raw)? {
                    let address = local_address(
                        &std::env::var("YAM_AGENT_ADDRESS").map_err(|_| "Missing agent address")?,
                    )?;
                    let token =
                        std::env::var("YAM_AGENT_TOKEN").map_err(|_| "Missing agent credential")?;
                    submit(address, &token, event)?;
                }
                return Ok(());
            }
            if mode.as_deref() == Some("--yam-agent-hook")
                && value.get("agent_id").is_some_and(|id| !id.is_null())
            {
                return Ok(());
            }
            let event = if mode.as_deref() == Some("--yam-claude-hook") {
                normalize_claude(&value)?
            } else {
                normalize(&value, notify)?
            };
            let address = local_address(
                &std::env::var("YAM_AGENT_ADDRESS").map_err(|_| "Missing agent address")?,
            )?;
            let token = std::env::var("YAM_AGENT_TOKEN").map_err(|_| "Missing agent credential")?;
            let capture_until_ms = hook_capture_until(
                mode.as_deref(),
                &event.kind,
                std::env::var("YAM_AGENT_CAPTURE_PROTOCOL").ok().as_deref(),
            );
            send_event(
                address,
                &token,
                event.clone(),
                std::env::var("YAM_AGENT_RUN").ok(),
                capture_until_ms,
            )?;
            #[cfg(target_os = "macos")]
            if mode.as_deref() == Some("--yam-agent-hook") {
                crate::codex_outcome::start(&value, &event)?;
            }
            Ok(())
        })();
        original.and(own)
    })();
    if result.is_err() {
        eprintln!("[YAM] Agent event integration degraded; open YAM for diagnostics");
    }
    if !notify {
        println!("{{}}");
    }
    true
}
#[cfg(any(test, not(target_os = "macos")))]
fn effective_notify(
    program: &std::ffi::OsStr,
    prefix: &[std::ffi::OsString],
    cwd: &std::path::Path,
    environment: Option<&super::provider_launch::Environment>,
) -> Result<Vec<String>, String> {
    previous_notify(&agent_query(
        program,
        prefix,
        cwd,
        "config/read",
        serde_json::json!({"cwd":cwd.to_string_lossy(),"includeLayers":true}),
        environment,
    )?)
}
fn agent_query(
    program: &std::ffi::OsStr,
    prefix: &[std::ffi::OsString],
    cwd: &std::path::Path,
    method: &str,
    params: serde_json::Value,
    environment: Option<&super::provider_launch::Environment>,
) -> Result<serde_json::Value, String> {
    agent_query_with_version(program, prefix, cwd, method, params, environment).map(|reply| reply.0)
}

fn agent_query_with_version(
    program: &std::ffi::OsStr,
    prefix: &[std::ffi::OsString],
    cwd: &std::path::Path,
    method: &str,
    params: serde_json::Value,
    environment: Option<&super::provider_launch::Environment>,
) -> Result<(serde_json::Value, Option<String>), String> {
    use std::io::BufRead;
    let mut command = std::process::Command::new(program);
    command
        .args(prefix)
        .args(["app-server", "--listen", "stdio://"])
        .env("PATH", super::agent_path())
        .current_dir(cwd)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    if let Some(environment) = environment {
        environment.apply_command(&mut command);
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
    if let Some(environment) = environment {
        environment.validate_before_spawn()?;
    }
    let mut child = command
        .spawn()
        .map_err(|_| "Cannot start agent config query")?;
    #[cfg(windows)]
    let job = attach_query_job(&mut child)?;
    let stdout = child.stdout.take().ok_or("Missing config query output")?;
    let (send, receive) = std::sync::mpsc::sync_channel(4);
    let reader = std::thread::spawn(move || {
        for line in std::io::BufReader::new(stdout.take(1024 * 1024)).split(b'\n') {
            let Ok(line) = line else { break };
            let Ok(value) = serde_json::from_slice::<serde_json::Value>(&line) else {
                break;
            };
            if value.get("id").is_some() && send.try_send(value).is_err() {
                break;
            }
        }
    });
    let result = (|| {
        let mut input = child.stdin.take().ok_or("Missing config query input")?;
        let write = |input: &mut std::process::ChildStdin,
                     value: serde_json::Value|
         -> Result<(), String> {
            serde_json::to_writer(&mut *input, &value).map_err(|e| e.to_string())?;
            input.write_all(b"\n").map_err(|e| e.to_string())
        };
        write(
            &mut input,
            serde_json::json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"yam","version":"0.1.0"},"capabilities":{"experimentalApi":false}}}),
        )?;
        let initialized = receive
            .recv_timeout(Duration::from_secs(3))
            .map_err(|_| "Config query initialization timed out")?;
        if initialized.get("id").and_then(|v| v.as_u64()) != Some(1)
            || initialized.get("result").is_none()
        {
            return Err("Config query initialization failed".into());
        }
        write(&mut input, serde_json::json!({"method":"initialized"}))?;
        write(
            &mut input,
            serde_json::json!({"id":2,"method":method,"params":params}),
        )?;
        let response = receive
            .recv_timeout(Duration::from_secs(3))
            .map_err(|_| "Effective configuration query timed out")?;
        if response.get("id").and_then(|v| v.as_u64()) != Some(2) {
            return Err("Invalid config response identity".into());
        }
        if response.get("error").is_some() {
            return Err(
                "Agent query rejected; conversation or provider configuration is unavailable"
                    .into(),
            );
        }
        let version = initialized["result"]["userAgent"]
            .as_str()
            .and_then(|agent| {
                let version = agent
                    .strip_prefix("codex_cli_rs/")?
                    .split_whitespace()
                    .next()?;
                let parts: Vec<_> = version.split('.').collect();
                (parts.len() == 3
                    && parts
                        .iter()
                        .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit())))
                .then(|| format!("codex-cli {version}"))
            });
        Ok((response, version))
    })();
    #[cfg(unix)]
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    let _ = child.kill();
    #[cfg(windows)]
    drop(job);
    let _ = child.wait();
    let _ = reader.join();
    result
}
#[cfg(windows)]
pub(super) fn attach_query_job(
    child: &mut std::process::Child,
) -> Result<super::WindowsJob, String> {
    use std::os::windows::io::AsRawHandle;
    match super::WindowsJob::attach(child.as_raw_handle()) {
        Ok(job) => Ok(job),
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            Err(error)
        }
    }
}
fn injected_args(exe: &str) -> Result<Vec<String>, String> {
    if exe.is_empty() || exe.contains(char::from(0)) || exe.contains(['\n', '\r']) {
        return Err("Invalid helper executable path".into());
    }
    #[cfg(unix)]
    let command = format!("'{}' --yam-agent-hook", exe.replace('\'', "'\\''"));
    #[cfg(windows)]
    let command = {
        if exe.contains(['\"', '%', '!']) {
            return Err("Helper path cannot be safely quoted on Windows".into());
        }
        format!("\"{exe}\" --yam-agent-hook")
    };
    let mut args = vec![];
    for kind in [
        "SessionStart",
        "UserPromptSubmit",
        "Stop",
        "Interrupt",
        "PermissionRequest",
        "PostToolUse",
    ] {
        args.push("-c".into());
        args.push(format!(
            "hooks.{kind}=[{{hooks=[{{type=\"command\",command={},timeout=2}}]}}]",
            serde_json::to_string(&command).map_err(|e| e.to_string())?
        ));
    }
    #[cfg(not(target_os = "macos"))]
    {
        args.push("-c".into());
        args.push(format!(
            "notify={}",
            serde_json::to_string(&vec![exe, "--yam-agent-notify"]).map_err(|e| e.to_string())?
        ));
    }
    Ok(args)
}
#[cfg(any(test, not(target_os = "macos")))]
fn validate_hook_capabilities(
    response: &serde_json::Value,
    cwd: &std::path::Path,
) -> Result<(), String> {
    let entry = response["result"]["data"]
        .as_array()
        .and_then(|entries| {
            entries
                .iter()
                .find(|entry| entry["cwd"].as_str() == cwd.to_str())
        })
        .ok_or("Agent did not report hook capabilities for this directory")?;
    if !entry["errors"].as_array().is_some_and(Vec::is_empty) {
        return Err("Agent hook configuration is invalid".into());
    }
    let hooks = entry["hooks"]
        .as_array()
        .ok_or("Missing agent hook capabilities")?;
    for event in [
        "sessionStart",
        "userPromptSubmit",
        "stop",
        "interrupt",
        "permissionRequest",
        "postToolUse",
    ] {
        if !hooks.iter().any(|hook| {
            hook["eventName"].as_str() == Some(event)
                && hook["source"].as_str() == Some("sessionFlags")
                && hook["enabled"] == true
        }) {
            return Err("Agent does not support all required YAM session hooks".into());
        }
    }
    Ok(())
}
fn compatible_claude_version(output: &str) -> bool {
    let Some(version) = output.strip_suffix(" (Claude Code)") else {
        return false;
    };
    let parts: Vec<_> = version.split('.').collect();
    if parts.len() != 3
        || parts
            .iter()
            .any(|part| part.is_empty() || !part.bytes().all(|c| c.is_ascii_digit()))
    {
        return false;
    }
    let numbers: Option<Vec<u64>> = parts.iter().map(|part| part.parse().ok()).collect();
    // ponytail: Claude exposes no hook-capability RPC; accept stable 2.x updates
    // from the measured exec-form baseline, and confirm connection via SessionStart.
    numbers.is_some_and(|v| v[0] == 2 && (v[1], v[2]) >= (1, 286))
}
fn compatible_opencode_version(output: &str) -> bool {
    let parts: Vec<_> = output.split('.').collect();
    if parts.len() != 3
        || parts
            .iter()
            .any(|p| p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()))
    {
        return false;
    }
    let values: Option<Vec<u64>> = parts.iter().map(|p| p.parse().ok()).collect();
    // ponytail: OpenCode has no plugin capability query; confirm native message/event binding at launch.
    values.is_some_and(|v| v[0] == 1 && (v[1], v[2]) >= (18, 34))
}

pub(super) fn opencode_v2_version(executable: &std::path::Path) -> Option<String> {
    measured_version_checked(executable.as_os_str(), &[], |output| {
        let version = output.strip_prefix("opencode ").unwrap_or(output);
        let version = version.strip_prefix('v').unwrap_or(version);
        let mut parts = version.split('.');
        parts.next() == Some("2")
            && parts.next().is_some_and(|part| part.parse::<u32>().is_ok())
            && parts.next().is_some_and(|part| part.parse::<u32>().is_ok())
            && parts.next().is_none()
    })
    .ok()
}
fn opencode_config(original: Option<&str>, plugin: &str) -> Result<String, String> {
    let mut value: serde_json::Value =
        serde_json::from_str(original.filter(|s| !s.is_empty()).unwrap_or("{}"))
            .map_err(|_| "Existing OpenCode inline configuration cannot be safely merged")?;
    let object = value
        .as_object_mut()
        .ok_or("OpenCode inline configuration must be an object")?;
    let plugins = object
        .entry("plugin")
        .or_insert_with(|| serde_json::json!([]))
        .as_array_mut()
        .ok_or("Existing OpenCode plugin list is invalid")?;
    plugins.push(serde_json::json!(plugin));
    serde_json::to_string(&value).map_err(|e| e.to_string())
}
fn opencode_plugin(assets: &std::path::Path) -> Result<std::path::PathBuf, String> {
    let directory = assets.join("helpers");
    std::fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    use std::hash::{Hash, Hasher};
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    include_bytes!("opencode-plugin.mjs").hash(&mut hash);
    let path = directory.join(format!("opencode-{:016x}.mjs", hash.finish()));
    let source = include_bytes!("opencode-plugin.mjs");
    if !path.try_exists().map_err(|e| e.to_string())? {
        if let Err(error) = super::session_logs::write_export(&path, source) {
            if !path.try_exists().map_err(|e| e.to_string())? {
                return Err(format!("Cannot store YAM plugin: {error}"));
            }
        }
    }
    let mut bytes = vec![];
    std::fs::File::open(&path)
        .map_err(|e| e.to_string())?
        .take(source.len() as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes != source {
        return Err("Existing YAM OpenCode plugin differs; integration was not injected".into());
    }
    Ok(path)
}

pub(super) fn validate_interactive_args(adapter: &str, args: &[String]) -> Result<(), String> {
    if matches!(adapter, "claude" | "gemini") {
        if adapter == "claude"
            && args
                .iter()
                .any(|arg| matches!(arg.split('=').next(), Some("--bare" | "--safe-mode")))
        {
            return Err("Custom CLI configuration requires manual hook integration; existing CLI behavior is preserved".into());
        }
        return super::provider_launch::validate_launch_args(adapter, args, false);
    }
    let (values, flags): (&[&str], &[&str]) = if adapter == "opencode" {
        (&["--model", "-m", "--agent"], &[])
    } else {
        (
            &[
                "--model",
                "-m",
                "--sandbox",
                "-s",
                "--ask-for-approval",
                "-a",
                "--image",
                "-i",
                "--add-dir",
                "--local-provider",
                "--profile",
                "-p",
                "--enable",
                "--disable",
                "--config",
                "-c",
            ],
            &[
                "--search",
                "--no-alt-screen",
                "--oss",
                "--approve-for-me",
                "--strict-config",
                "--no-daemon",
            ],
        )
    };
    let error = || {
        "Custom CLI configuration requires manual hook integration; existing CLI behavior is preserved".to_string()
    };
    let mut i = 0;
    while i < args.len() {
        let argument = &args[i];
        if adapter == "codex" {
            let config = if matches!(argument.as_str(), "-c" | "--config") {
                Some(args.get(i + 1).ok_or_else(error)?.as_str())
            } else {
                argument
                    .strip_prefix("--config=")
                    .or_else(|| argument.strip_prefix("-c="))
                    .or_else(|| {
                        argument
                            .strip_prefix("-c")
                            .filter(|_| !argument.starts_with("--"))
                    })
            };
            if let Some(config) = config {
                let path = super::provider_launch::config_override_path(config)?;
                if matches!(path[0].as_str(), "hooks" | "notify") {
                    return Err(error());
                }
                i += if matches!(argument.as_str(), "-c" | "--config") {
                    2
                } else {
                    1
                };
                continue;
            }
            if (argument.starts_with("-p") || argument.starts_with("-m"))
                && !argument.starts_with("--")
                && argument.len() > 2
            {
                i += 1;
                continue;
            }
        }
        if flags.contains(&argument.as_str()) {
            i += 1;
            continue;
        }
        if let Some((name, value)) = argument.split_once('=') {
            if !values.contains(&name) || value.is_empty() {
                return Err(error());
            }
            i += 1;
        } else {
            if !values.contains(&argument.as_str())
                || args
                    .get(i + 1)
                    .is_none_or(|value| value.is_empty() || value.starts_with('-'))
            {
                return Err(error());
            }
            i += 2;
        }
    }
    Ok(())
}
fn measured_version(
    program: &std::ffi::OsStr,
    prefix: &[std::ffi::OsString],
) -> Result<String, String> {
    measured_version_checked(program, prefix, compatible_claude_version)
}
fn measured_version_checked(
    program: &std::ffi::OsStr,
    prefix: &[std::ffi::OsString],
    compatible: fn(&str) -> bool,
) -> Result<String, String> {
    let mut command = std::process::Command::new(program);
    command
        .args(prefix)
        .arg("--version")
        .env("PATH", super::agent_path())
        .env("DISABLE_AUTOUPDATER", "1")
        .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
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
    let mut child = command.spawn().map_err(|_| "Cannot query agent version")?;
    #[cfg(windows)]
    let mut job = Some(attach_query_job(&mut child)?);
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    let result = loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    break Err("Agent version query failed".into());
                }
                // Reap descendants before reading EOF: an exited CLI wrapper may
                // leave a child holding its stdout pipe open.
                #[cfg(unix)]
                unsafe {
                    libc::kill(-(child.id() as i32), libc::SIGKILL);
                }
                #[cfg(windows)]
                drop(job.take());
                let mut bytes = Vec::new();
                if child
                    .stdout
                    .take()
                    .ok_or("Missing agent version output")?
                    .take(4097)
                    .read_to_end(&mut bytes)
                    .is_err()
                {
                    break Err("Cannot read agent version".into());
                }
                break if bytes.len() <= 4096 && compatible(String::from_utf8_lossy(&bytes).trim()) {
                    Ok(String::from_utf8_lossy(&bytes).trim().to_string())
                } else {
                    Err("This CLI version has not passed YAM hook compatibility checks".into())
                };
            }
            Err(_) => break Err("Agent version query failed".into()),
            Ok(None) if std::time::Instant::now() >= deadline => {
                break Err("Agent version query timed out".into())
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(10)),
        }
    };
    #[cfg(unix)]
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    let _ = child.kill();
    #[cfg(windows)]
    drop(job);
    let _ = child.wait();
    result
}
fn validate_resume_metadata(
    response: &serde_json::Value,
    id: &str,
    cwd: &std::path::Path,
    provider: &str,
) -> Result<(), String> {
    let thread = &response["result"]["thread"];
    if thread["id"].as_str() != Some(id) {
        return Err(
            "The original conversation no longer exists; no new conversation was started".into(),
        );
    }
    let original = thread["cwd"]
        .as_str()
        .ok_or("Original conversation directory is unavailable")?;
    if std::path::Path::new(original)
        .canonicalize()
        .map_err(|_| "Original conversation directory is missing")?
        != cwd
            .canonicalize()
            .map_err(|_| "Resume directory is missing")?
    {
        return Err("Original conversation directory differs; resume was not started".into());
    }
    if thread["modelProvider"].as_str() != Some(provider) {
        return Err(
            "Original provider differs from the current configuration; resume was not started"
                .into(),
        );
    }
    Ok(())
}
pub(super) fn validate_resume(
    executable: &std::path::Path,
    cwd: &std::path::Path,
    id: &str,
    launch: &super::AgentLaunch,
    environment: Option<&super::provider_launch::Environment>,
) -> Result<(), String> {
    let command = super::agent_command(executable, launch)?;
    let argv = command.get_argv();
    let config = agent_query(
        &argv[0],
        &argv[1..],
        cwd,
        "config/read",
        serde_json::json!({"cwd":cwd.to_string_lossy(),"includeLayers":true}),
        environment,
    )?;
    let provider = match &config["result"]["config"]["model_provider"] {
        serde_json::Value::Null => "openai",
        serde_json::Value::String(value) if !value.is_empty() => value,
        _ => return Err("Invalid provider configuration".into()),
    };
    let thread = agent_query(
        &argv[0],
        &argv[1..],
        cwd,
        "thread/read",
        serde_json::json!({"threadId":id,"includeTurns":false}),
        environment,
    )?;
    // Native CLI owns profile/account selection; app-server does not apply all TUI options.
    let picked_subscription = launch.provider.is_none()
        && crate::codex_context::picked_subscription(&crate::parse_agent_args(&launch.extra_args)?);
    let provider = if picked_subscription {
        if provider != "openai" {
            return Err("Codex subscription provider changed; resume was not started".into());
        }
        "openai"
    } else if launch.provider.is_none() {
        thread["result"]["thread"]["modelProvider"]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or("Invalid native thread provider")?
    } else {
        provider
    };
    validate_resume_metadata(&thread, id, cwd, provider)
}
#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Prepared {
    pub(super) token: String,
    pub(super) generation: String,
    pub(super) cli_version: Option<String>,
    args: Vec<String>,
    original: Vec<String>,
    opencode: Option<String>,
}
pub(super) fn pi_version(executable: &std::path::Path) -> Option<String> {
    measured_version_checked(executable.as_os_str(), &[], |value| {
        !value.is_empty() && value.len() <= 256 && !value.chars().any(char::is_control)
    })
    .ok()
}

pub(super) fn prepare(
    executable: &std::path::Path,
    launch: &super::AgentLaunch,
    _cwd: &std::path::Path,
    assets: &std::path::Path,
    _environment: Option<&super::provider_launch::Environment>,
) -> Result<Prepared, String> {
    if launch.adapter == "omp" && launch.mode == "interactive" {
        let mut prepared = Prepared::lifecycle()?;
        prepared.cli_version = pi_version(executable);
        return Ok(prepared);
    }
    if launch.adapter == "pi" && launch.mode == "interactive" {
        super::pi_router::validate_runtime(executable, assets, _cwd)?;
        return Ok(Prepared {
            token: credential()?,
            generation: credential()?,
            cli_version: pi_version(executable),
            args: vec![],
            original: vec![],
            opencode: None,
        });
    }
    if launch.adapter == "opencode" && launch.mode == "interactive" {
        validate_interactive_args("opencode", &super::parse_agent_args(&launch.extra_args)?)?;
        let plain = super::AgentLaunch {
            omp: None,
            codex: None,
            prompt: None,
            extra_args: String::new(),
            ..launch.clone()
        };
        let command = super::agent_command(executable, &plain)?;
        let argv = command.get_argv();
        let cli_version =
            measured_version_checked(&argv[0], &argv[1..], compatible_opencode_version)?;
        let path = opencode_plugin(assets)?;
        let url = tauri::Url::from_file_path(&path).map_err(|_| "Invalid YAM plugin path")?;
        let original = std::env::var("OPENCODE_CONFIG_CONTENT")
            .map_err(|_| "OpenCode configuration is not UTF-8")
            .or_else(|e| {
                if std::env::var_os("OPENCODE_CONFIG_CONTENT").is_none() {
                    Ok(String::new())
                } else {
                    Err(e)
                }
            })?;
        return Ok(Prepared {
            token: credential()?,
            generation: credential()?,
            cli_version: Some(cli_version),
            args: vec![],
            original: vec![],
            opencode: Some(opencode_config(Some(&original), url.as_str())?),
        });
    }
    if launch.adapter == "claude" && launch.mode == "interactive" {
        validate_interactive_args("claude", &super::parse_agent_args(&launch.extra_args)?)?;
        let plain = super::AgentLaunch {
            omp: None,
            codex: None,
            prompt: None,
            extra_args: String::new(),
            ..launch.clone()
        };
        let command = super::agent_command(executable, &plain)?;
        let argv = command.get_argv();
        let cli_version = measured_version(&argv[0], &argv[1..])?;
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        return Ok(Prepared {
            token: credential()?,
            generation: credential()?,
            cli_version: Some(cli_version),
            args: claude_settings_args(
                exe.to_str().ok_or("Helper executable path is not UTF-8")?,
                &super::parse_agent_args(&launch.extra_args)?,
                assets,
            )?,
            original: vec![],
            opencode: None,
        });
    }
    if launch.adapter != "codex" || launch.mode != "interactive" {
        return Err("Reliable interactive hooks are currently validated for Codex only".into());
    }
    let extra = super::parse_agent_args(&launch.extra_args)?;
    validate_interactive_args("codex", &extra)?;
    #[cfg(target_os = "macos")]
    {
        // Native hooks compose with inherited hooks; the actual CLI confirms delivery at SessionStart.
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let args = injected_args(exe.to_str().ok_or("Helper executable path is not UTF-8")?)?;
        Ok(Prepared {
            token: credential()?,
            generation: credential()?,
            cli_version: None,
            args,
            original: vec![],
            opencode: None,
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let plain = super::AgentLaunch {
            omp: None,
            claude_context: None,
            codex: launch.codex.clone(),
            provider: launch.provider.clone(),
            env_refs: launch.env_refs.clone(),
            adapter: "codex".into(),
            mode: "interactive".into(),
            extra_args: String::new(),
            prompt: None,
        };
        let command = super::agent_command(executable, &plain)?;
        let argv = command.get_argv();
        let original = effective_notify(&argv[0], &argv[1..], _cwd, _environment)?;
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let exe = exe.to_str().ok_or("Helper executable path is not UTF-8")?;
        if original.first().is_some_and(|program| program == exe) {
            return Err("Recursive notify callback rejected".into());
        }
        let args = injected_args(exe)?;
        let mut probe = argv[1..].to_vec();
        probe.extend(args.iter().map(std::ffi::OsString::from));
        let (capabilities, cli_version) = agent_query_with_version(
            &argv[0],
            &probe,
            _cwd,
            "hooks/list",
            serde_json::json!({"cwds":[_cwd.to_string_lossy()]}),
            _environment,
        )?;
        validate_hook_capabilities(&capabilities, _cwd)?;
        Ok(Prepared {
            token: credential()?,
            generation: credential()?,
            cli_version,
            args,
            original,
            opencode: None,
        })
    }
}
impl Prepared {
    pub(super) fn lifecycle() -> Result<Self, String> {
        Ok(Self {
            token: credential()?,
            generation: credential()?,
            cli_version: None,
            args: vec![],
            original: vec![],
            opencode: None,
        })
    }
    pub(super) fn install(
        &self,
        builder: &mut portable_pty::CommandBuilder,
        address: SocketAddr,
    ) -> Result<(), String> {
        if let Some(config) = &self.opencode {
            builder.env("OPENCODE_CONFIG_CONTENT", config);
        }
        let index = builder
            .get_argv()
            .iter()
            .position(|a| a == "--")
            .unwrap_or(builder.get_argv().len());
        builder
            .get_argv_mut()
            .splice(index..index, self.args.iter().map(std::ffi::OsString::from));
        builder.env("YAM_AGENT_CAPTURE_PROTOCOL", "1");
        builder.env("YAM_AGENT_ADDRESS", address.to_string());
        builder.env("YAM_AGENT_TOKEN", &self.token);
        builder.env(
            "YAM_PREVIOUS_NOTIFY",
            serde_json::to_string(&self.original).map_err(|e| e.to_string())?,
        );
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    #[test]
    fn pi_prepare_uses_runtime_capabilities_instead_of_version_allowlists() {
        use std::os::unix::fs::PermissionsExt;
        let root =
            std::env::temp_dir().join(format!("yam-pi-runtime-{}", crate::next_session_id()));
        std::fs::create_dir(&root).unwrap();
        let executable = root.join("pi");
        let launch = crate::AgentLaunch {
            omp: None,
            adapter: "pi".into(),
            mode: "interactive".into(),
            claude_context: None,
            codex: None,
            provider: None,
            env_refs: Default::default(),
            extra_args: String::new(),
            prompt: None,
        };
        for (version, version_code, runtime, allowed) in [
            ("1.4.0", 0, serde_json::json!({"runtime":1}), true),
            ("1.5.0", 0, serde_json::json!({"runtime":1}), true),
            ("1.5.1", 0, serde_json::json!({"runtime":1}), true),
            ("2.0.0", 0, serde_json::json!({"runtime":1}), true),
            ("preview-build", 0, serde_json::json!({"runtime":1}), true),
            ("", 0, serde_json::json!({"runtime":1}), true),
            ("1.5.0", 1, serde_json::json!({"runtime":1}), true),
            ("1.4.0", 0, serde_json::json!({}), false),
            (
                "1.5.0",
                0,
                serde_json::json!({"error":"Pi routing requires API streamSimple"}),
                false,
            ),
        ] {
            let mut receipt = serde_json::json!({"type":"yam_catalog","models":[]});
            for (key, value) in runtime.as_object().unwrap() {
                receipt[key] = value.clone();
            }
            std::fs::write(&executable, format!("#!/bin/sh\nif [ \"$1\" = --version ]; then printf '%s\\n' '{version}'; exit {version_code}; fi\nprintf '%s\\n' '{receipt}'\n")).unwrap();
            std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
            let expected = (version_code == 0 && !version.is_empty()).then_some(version);
            assert_eq!(pi_version(&executable).as_deref(), expected);
            let result = prepare(&executable, &launch, &root, &root, None);
            assert_eq!(
                result.is_ok(),
                allowed,
                "{version}: {version_code}, {receipt}"
            );
            if allowed {
                assert_eq!(result.unwrap().cli_version.as_deref(), expected);
            }
        }
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn routing_review_claude_last_settings_preserves_native_precedence_and_errors() {
        let root =
            std::env::temp_dir().join(format!("yam-settings-order-{}", crate::next_session_id()));
        let args = vec![
            "--settings".into(),
            "invalid-earlier-value".into(),
            "--settings={\"model\":\"chosen\",\"effortLevel\":\"max\"}".into(),
        ];
        let injected = claude_settings_args("/fixture/yam", &args, &root).unwrap();
        let data: serde_json::Value = serde_json::from_str(&injected[1]).unwrap();
        assert_eq!(data["model"], "chosen");
        assert_eq!(data["effortLevel"], "max");
        assert!(data["hooks"]["SessionStart"].is_array());
        assert!(!root.exists());
        let bad = vec!["--settings={}".into(), "--settings={bad}".into()];
        assert!(claude_settings_args("/fixture/yam", &bad, &root).is_err());
    }
    #[test]
    fn closure_t05_real_delivery_loop_applies_context_focus_ttl_and_bounded_stop() {
        use tauri::Manager;
        let root =
            std::env::temp_dir().join(format!("yam-closure-delivery-{}", crate::next_session_id()));
        let history = Arc::new(crate::HistoryStore::open(root.clone()).unwrap());
        let bridge = Bridge::start(history.clone(), |_, _| {}).unwrap();
        let add = |id: &str| {
            history
                .start(&crate::SessionSummary {
                    ssh: None,
                    session_id: id.into(),
                    cwd: root.to_string_lossy().into_owned(),
                    command: None,
                    status: "running".into(),
                    launch: None,
                })
                .unwrap();
            history.configure_agent(id, id).unwrap();
            let token = credential().unwrap();
            bridge.register(id, &token, id).unwrap();
            for kind in ["SessionStart", "UserPromptSubmit", "TurnComplete"] {
                submit(bridge.address,&token,normalize(&serde_json::json!({"hook_event_name":kind,"session_id":id,"turn_id":"owned-turn"}),false).unwrap()).unwrap();
            }
        };
        add("s-selected");
        let app = tauri::test::mock_app();
        let manager = crate::SessionManager {
            background_owner: true,
            ..Default::default()
        };
        app.manage(manager);
        *app.state::<crate::SessionManager>()
            .desktop_focus
            .lock()
            .unwrap() = (std::time::Instant::now(), true);
        *bridge.context.lock().unwrap() = (true, Some("s-selected".into()), false);
        let (tick_tx, tick_rx) = std::sync::mpsc::channel();
        let ticks = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let observed_ticks = ticks.clone();
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let sends = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let observed_sends = sends.clone();
        bridge
            .start_delivery_with(
                app.handle().clone(),
                move |app| {
                    let foreground = delivery_foreground(app, || {
                        panic!("background owner must use its real focus TTL")
                    });
                    let tick = observed_ticks.fetch_add(1, Ordering::AcqRel) + 1;
                    tick_tx.send(tick).unwrap();
                    foreground
                },
                move |_, id, project, title, body, kind| {
                    assert!(std::path::Path::new(project).is_dir());
                    assert!(project.contains("yam-closure-delivery-"));
                    assert_eq!(kind, "response_finished");
                    assert_eq!(id, "s-deliver");
                    assert!(title.contains("Response finished") && body.contains("review"));
                    observed_sends.fetch_add(1, Ordering::AcqRel);
                    entered_tx.send(()).unwrap();
                    release_rx.recv_timeout(Duration::from_secs(3)).unwrap();
                    Ok(())
                },
            )
            .unwrap();
        bridge
            .start_delivery_with(
                app.handle().clone(),
                |_| panic!("duplicate delivery worker"),
                |_, _, _, _, _, _| panic!("duplicate sender"),
            )
            .unwrap();
        let wait_cycles = || {
            let target = ticks.load(Ordering::Acquire) + 3;
            loop {
                if tick_rx.recv_timeout(Duration::from_secs(2)).unwrap() >= target {
                    break;
                }
            }
        };
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while history.get("s-selected").unwrap().agent.inbox[0].delivery != "suppressed" {
            assert!(
                std::time::Instant::now() < deadline,
                "foreground selection did not suppress its receipt"
            );
            std::thread::sleep(Duration::from_millis(1));
        }
        *bridge.context.lock().unwrap() = (false, Some("s-deliver".into()), false);
        wait_cycles();
        add("s-deliver");
        wait_cycles();
        assert_eq!(
            history.get("s-deliver").unwrap().agent.inbox[0].delivery,
            "pending"
        );
        assert_eq!(sends.load(Ordering::Acquire), 0);
        *bridge.context.lock().unwrap() = (true, Some("s-deliver".into()), true);
        wait_cycles();
        assert_eq!(
            history.get("s-deliver").unwrap().agent.inbox[0].delivery,
            "pending"
        );
        assert_eq!(sends.load(Ordering::Acquire), 0);
        *app.state::<crate::SessionManager>()
            .desktop_focus
            .lock()
            .unwrap() = (std::time::Instant::now() - Duration::from_secs(4), true);
        *bridge.context.lock().unwrap() = (true, Some("s-deliver".into()), false);
        entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(
            history.get("s-deliver").unwrap().agent.inbox[0].delivery,
            "pending"
        );
        add("s-late");
        let stopped = std::time::Instant::now();
        let result = bridge.stop_until(stopped + Duration::from_millis(50));
        let retained = bridge.delivery_worker.lock().unwrap().is_some();
        release_tx.send(()).unwrap();
        bridge
            .stop_until(std::time::Instant::now() + Duration::from_secs(1))
            .unwrap();
        assert!(result.unwrap_err().contains("timed out") && retained);
        assert!(
            bridge.worker.lock().unwrap().is_none()
                && bridge.delivery_worker.lock().unwrap().is_none()
        );
        assert_eq!(sends.load(Ordering::Acquire), 1);
        assert_eq!(
            history.get("s-deliver").unwrap().agent.inbox[0].delivery,
            "accepted"
        );
        assert_eq!(
            history.get("s-late").unwrap().agent.inbox[0].delivery,
            "pending"
        );
        assert!(history
            .list()
            .unwrap()
            .iter()
            .all(|record| !record.agent.inbox[0].read));
        let gui = tauri::test::mock_app();
        gui.manage(crate::SessionManager::default());
        assert!(delivery_foreground(gui.handle(), || true));
        assert!(!delivery_foreground(gui.handle(), || false));
        drop(bridge);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn closure_t05_normalized_hooks_commit_authenticated_receipts_reopen_and_deliver_once() {
        use crate::{HistoryStore, SessionSummary};
        let root =
            std::env::temp_dir().join(format!("yam-closure-agent-{}", crate::next_session_id()));
        let history = Arc::new(HistoryStore::open(root.clone()).unwrap());
        let bridge = Bridge::start(history.clone(), |_, _| {}).unwrap();
        let mut expected = Vec::new();
        for (name, outcome, phase) in [
            ("complete", "TurnComplete", "response_finished"),
            ("failure", "TurnFailed", "failed"),
            ("cancel", "Interrupt", "interrupted"),
        ] {
            let id = format!("s-{name}");
            let native = format!("native-{name}");
            let generation = format!("generation-{name}");
            let token = credential().unwrap();
            history
                .start(&SessionSummary {
                    ssh: None,
                    session_id: id.clone(),
                    cwd: root.to_string_lossy().into_owned(),
                    command: None,
                    status: "running".into(),
                    launch: None,
                })
                .unwrap();
            history.configure_agent(&id, &generation).unwrap();
            bridge.register(&id, &token, &generation).unwrap();
            let hook = |kind: &str| {
                normalize(
                    &serde_json::json!({
                        "hook_event_name": kind, "session_id": native, "turn_id": "owned-turn",
                    }),
                    false,
                )
                .unwrap()
            };
            for kind in ["SessionStart", "UserPromptSubmit", outcome, outcome] {
                submit(bridge.address, &token, hook(kind)).unwrap();
            }
            let before = history.get(&id).unwrap();
            assert_eq!(
                before.status, "running",
                "a turn result cannot invent process exit"
            );
            assert_eq!(before.agent.phase, phase);
            assert_eq!(before.agent.inbox.len(), 1);
            assert_eq!(before.agent.inbox[0].kind, phase);
            assert_eq!(before.agent.inbox[0].delivery, "pending");
            let mut foreign = hook("TurnComplete");
            foreign.agent_session_id = "other-native".into();
            submit(bridge.address, &token, foreign).unwrap();
            assert!(submit(bridge.address, &credential().unwrap(), hook("TurnComplete")).is_err());
            assert_eq!(history.get(&id).unwrap(), before);
            if name == "cancel" {
                history
                    .update(
                        &id,
                        "stopped",
                        None,
                        Some("owned session cancellation".into()),
                        None,
                    )
                    .unwrap();
                assert!(submit(bridge.address, &token, hook("UserPromptSubmit")).is_err());
            }
            expected.push((id, generation, phase));
        }
        let stopped = std::time::Instant::now();
        bridge
            .stop_until(stopped + Duration::from_millis(500))
            .unwrap();
        assert!(stopped.elapsed() < Duration::from_secs(1));
        drop(bridge);
        drop(history);
        let history = HistoryStore::open(root.clone()).unwrap();
        let mut queue = crate::agent_events::DeliveryQueue::default();
        assert!(queue
            .tick(&history, 0, None, true, |_, _| panic!(
                "paused delivery cannot send"
            ))
            .unwrap()
            .is_empty());
        let mut sent = Vec::new();
        let changed = queue
            .tick(&history, 0, None, false, |id, receipt| {
                sent.push((id.to_string(), receipt.id.clone()));
                if receipt.kind == "failed" {
                    Err("owned transient notifier refusal".into())
                } else {
                    Ok(true)
                }
            })
            .unwrap();
        assert_eq!(changed.len(), 3);
        assert_eq!(sent.len(), 3);
        drop(history);
        let history = HistoryStore::open(root.clone()).unwrap();
        for (id, generation, phase) in &expected {
            let record = history.get(id).unwrap();
            assert_eq!(record.agent.generation, *generation);
            assert_eq!(record.agent.phase, *phase);
            assert_eq!(record.agent.inbox.len(), 1);
            let receipt = &record.agent.inbox[0];
            assert_eq!(
                receipt.delivery,
                if *phase == "failed" {
                    "failed"
                } else {
                    "accepted"
                }
            );
            assert!(
                !receipt.read,
                "delivery never means the user read the receipt"
            );
            assert!(history
                .read_agent_receipt(id, &receipt.id, receipt.revision + 1)
                .is_err());
            assert!(!history.get(id).unwrap().agent.inbox[0].read);
        }
        assert!(queue
            .tick(&history, 1, None, false, |_, _| panic!(
                "transient refusal must honor backoff"
            ))
            .unwrap()
            .is_empty());
        queue.retry();
        let changed = queue
            .tick(&history, 1, None, false, |id, receipt| {
                sent.push((id.to_string(), receipt.id.clone()));
                Ok(true)
            })
            .unwrap();
        assert_eq!(changed, ["s-failure"]);
        assert_eq!(sent.len(), 4);
        assert!(queue
            .tick(&history, 100_000, None, false, |_, _| panic!(
                "accepted receipts must not notify again"
            ))
            .unwrap()
            .is_empty());
        drop(history);
        let reopened = HistoryStore::open(root.clone()).unwrap();
        assert!(reopened
            .list()
            .unwrap()
            .iter()
            .all(|record| record.agent.inbox.len() == 1
                && record.agent.inbox[0].delivery == "accepted"
                && !record.agent.inbox[0].read));
        assert_eq!(reopened.get("s-cancel").unwrap().status, "stopped");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn three_agent_receipts_and_logs_remain_isolated_across_connections_and_history_reopen() {
        use super::super::{session_logs, AgentLaunch, HistoryStore, SessionSummary};
        let root = std::env::temp_dir().join(format!(
            "yam-joint-flow-{}",
            super::super::next_session_id()
        ));
        let history = Arc::new(HistoryStore::open(root.clone()).unwrap());
        let bridge = Bridge::start(history.clone(), |_, _| {}).unwrap();
        let sessions = Mutex::new(std::collections::HashMap::new());
        let mut bindings = vec![];
        for adapter in ["codex", "claude", "opencode"] {
            let id = format!("s-{adapter}");
            let native = format!("main-{adapter}");
            let token = credential().unwrap();
            history
                .start(&SessionSummary {
                    ssh: None,
                    session_id: id.clone(),
                    cwd: root.to_string_lossy().into_owned(),
                    command: None,
                    status: "running".into(),
                    launch: Some(AgentLaunch {
                        omp: None,
                        claude_context: None,
                        codex: None,
                        provider: None,
                        env_refs: Default::default(),
                        adapter: adapter.into(),
                        mode: "interactive".into(),
                        extra_args: String::new(),
                        prompt: None,
                    }),
                })
                .unwrap();
            history.configure_agent(&id, adapter).unwrap();
            bridge.register(&id, &token, adapter).unwrap();
            bindings.push((adapter, id, native, token));
        }
        let address = bridge.address;
        std::thread::scope(|scope| {
            for (adapter, id, native, token) in bindings {
                let history = history.clone();
                scope.spawn(move || {
                    let event = |kind: &str, turn: Option<&str>| AgentEvent {
                        kind: kind.into(),
                        agent_session_id: native.clone(),
                        turn_id: turn.map(str::to_owned),
                        permission_key: None,
                        source: (adapter != "codex").then(|| adapter.into()),
                    };
                    // Each submit uses a new authenticated TCP connection; receipts belong to the launch.
                    submit(address, &token, event("SessionStart", None)).unwrap();
                    for kind in ["UserPromptSubmit", "PermissionRequest", "ToolProgress"] {
                        submit(address, &token, event(kind, Some("one"))).unwrap();
                    }
                    let finished = if adapter == "claude" {
                        "ResponseReady"
                    } else {
                        "TurnComplete"
                    };
                    submit(address, &token, event(finished, Some("one"))).unwrap();
                    submit(address, &token, event(finished, Some("one"))).unwrap();
                    let mut child = event("TurnComplete", Some("child-turn"));
                    child.agent_session_id = format!("child-{adapter}");
                    submit(address, &token, child).unwrap();
                    for kind in ["UserPromptSubmit", "TurnFailed", "TurnComplete"] {
                        submit(address, &token, event(kind, Some("two"))).unwrap();
                    }
                    assert!(
                        submit(address, &credential().unwrap(), event("SessionStart", None))
                            .is_err()
                    );
                    let record = history
                        .list()
                        .unwrap()
                        .into_iter()
                        .find(|r| r.summary.session_id == id)
                        .unwrap();
                    assert_eq!(record.agent.phase, "failed");
                    assert_eq!(
                        record.agent.agent_session_id.as_deref(),
                        Some(native.as_str())
                    );
                    assert_eq!(
                        record.agent.inbox.len(),
                        3,
                        "duplicate, child and failed-round completions must not add receipts"
                    );
                    let receipt = &record.agent.inbox[0];
                    assert!(history
                        .read_agent_receipt(&id, &receipt.id, receipt.revision + 1)
                        .is_err());
                    history
                        .read_agent_receipt(&id, &receipt.id, receipt.revision)
                        .unwrap();

                    let output =
                        format!("\x1b[31m联合验证 {adapter} 中😀\x1b[0m\r\nsecond line\r\n");
                    std::fs::write(history.log_path(&id), &output).unwrap();
                    history
                        .update(&id, "stopped", None, None, Some(output.len() as u64))
                        .unwrap();
                    assert!(
                        submit(address, &token, event("UserPromptSubmit", Some("three"))).is_err()
                    );
                });
            }
        });
        bridge.stop();
        let reopened = HistoryStore::open(root.clone()).unwrap();
        let records = reopened.list().unwrap();
        assert_eq!(records.len(), 3);
        assert!(records
            .iter()
            .all(|r| r.status == "stopped" && r.agent.inbox.len() == 3 && r.agent.inbox[0].read));
        let sources = records
            .iter()
            .map(|r| session_logs::LogSource {
                session_id: r.summary.session_id.clone(),
                cwd: r.summary.cwd.clone(),
            })
            .collect::<Vec<_>>();
        let read = |id: &str| {
            let record = records
                .iter()
                .find(|r| r.summary.session_id == id)
                .ok_or("Unknown log session")?;
            super::super::recorded_log(&reopened, &sessions, record)
        };
        let page = session_logs::search(
            &sources,
            read,
            &session_logs::SearchRequest {
                source_cursor: None,
                query: "联合验证".into(),
                case_sensitive: false,
                skip: 0,
                limit: 50,
            },
            || false,
        )
        .unwrap();
        let page = serde_json::to_value(page).unwrap();
        assert_eq!(page["complete"], true);
        let hits = page["hits"].as_array().unwrap();
        assert_eq!(hits.len(), 3);
        let mut hit_ids = hits
            .iter()
            .map(|hit| hit["session_id"].as_str().unwrap())
            .collect::<Vec<_>>();
        hit_ids.sort_unstable();
        assert_eq!(hit_ids, ["s-claude", "s-codex", "s-opencode"]);
        for hit in hits {
            let id = hit["session_id"].as_str().unwrap();
            let adapter = id.strip_prefix("s-").unwrap();
            let unique = format!("联合验证 {adapter} 中😀");
            assert!(hit["text"].as_str().unwrap().contains(&unique));
            let log = read(id).unwrap();
            assert_eq!(
                log.data,
                format!("\x1b[31m{unique}\x1b[0m\r\nsecond line\r\n")
            );
            let excerpt = session_logs::excerpt(
                &log,
                hit["offset"].as_u64().unwrap(),
                hit["column"].as_u64().unwrap() as usize,
            )
            .unwrap();
            assert!(excerpt.contains(&unique));
            let plain = session_logs::export_text("", &log, false);
            assert!(plain.contains(&unique) && !plain.contains('\x1b'));
            assert_eq!(session_logs::export_text("", &log, true), log.data);
            let target = root.join(format!("{id}.txt"));
            session_logs::write_export(&target, plain.as_bytes()).unwrap();
            assert_eq!(std::fs::read_to_string(&target).unwrap(), plain);
            assert!(session_logs::write_export(&target, b"overwrite").is_err());
            assert_eq!(std::fs::read_to_string(&target).unwrap(), plain);
        }
        std::fs::remove_dir_all(root).unwrap();
    }
    fn valid_wire() -> Vec<u8> {
        br#"{"version":1,"token":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","event":{"kind":"SessionStart","agent_session_id":"main","turn_id":null}}"#.to_vec()
    }
    #[test]
    fn framed_events_are_acknowledged_without_waiting_for_a_half_close() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let worker = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let result = read_connection(&mut stream, &AtomicBool::new(false));
            assert!(
                result.is_ok(),
                "a newline frame must not wait for socket EOF"
            );
            stream.write_all(b"ack").unwrap();
        });
        let mut client = TcpStream::connect(address).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(1)))
            .unwrap();
        client.write_all(&valid_wire()).unwrap();
        client.write_all(b"\n").unwrap();
        let mut reply = vec![];
        client.read_to_end(&mut reply).unwrap();
        worker.join().unwrap();
        assert_eq!(reply, b"ack");
    }

    #[test]
    fn opencode_config_append_preserves_every_existing_field_and_validates_plugins() {
        let original = serde_json::json!({"model":"existing","permission":{"bash":"ask"},"plugin":["existing",["module",{"option":true}]]});
        let next: serde_json::Value = serde_json::from_str(
            &opencode_config(Some(&original.to_string()), "file:///YAM%20plugin.mjs").unwrap(),
        )
        .unwrap();
        assert_eq!(next["model"], original["model"]);
        assert_eq!(next["permission"], original["permission"]);
        assert_eq!(next["plugin"][0], original["plugin"][0]);
        assert_eq!(next["plugin"][1], original["plugin"][1]);
        assert_eq!(next["plugin"][2], "file:///YAM%20plugin.mjs");
        for invalid in ["not JSON", "[]", "{\"plugin\":false}"] {
            assert!(opencode_config(Some(invalid), "file:///x").is_err());
        }
        for version in ["1.18.34", "1.18.35", "1.19.0"] {
            assert!(compatible_opencode_version(version));
        }
        for version in ["1.18.33", "2.0.0", "1.18.34-beta", "nonsense"] {
            assert!(!compatible_opencode_version(version));
        }
        assert!(validate_interactive_args(
            "opencode",
            &["--model".into(), "provider/model".into()]
        )
        .is_ok());
        for flag in [
            "--session",
            "--continue",
            "--port",
            "--hostname",
            "--auto",
            "--pure",
        ] {
            assert!(validate_interactive_args("opencode", &[flag.into()]).is_err());
        }
    }

    #[test]
    fn resume_metadata_rejects_missing_moved_or_different_provider_threads() {
        let root = std::env::temp_dir();
        let id = "01a0f6ec-5463-78c3-a404-5a7ad3b933fe";
        let good =
            serde_json::json!({"result":{"thread":{"id":id,"cwd":root,"modelProvider":"openai"}}});
        assert!(validate_resume_metadata(&good, id, &root, "openai").is_ok());
        let mut bad = good.clone();
        bad["result"]["thread"]["id"] = serde_json::json!("other");
        assert!(validate_resume_metadata(&bad, id, &root, "openai").is_err());
        let mut bad = good.clone();
        bad["result"]["thread"]["cwd"] = serde_json::json!("/missing-yam-resume-directory");
        assert!(validate_resume_metadata(&bad, id, &root, "openai").is_err());
        assert!(validate_resume_metadata(&good, id, &root, "different-provider").is_err());
        assert!(validate_resume_metadata(
            &serde_json::json!({"error":{"message":"missing"}}),
            id,
            &root,
            "openai"
        )
        .is_err());
        assert!(validate_resume_metadata(
            &serde_json::json!({"result":{"thread":{"id":id,"cwd":root}}}),
            id,
            &root,
            "openai"
        )
        .is_err());
    }

    #[test]
    fn capture_deadlines_distinguish_expired_missing_and_out_of_range_hook_samples() {
        assert_eq!(
            hook_capture_until(Some("--yam-agent-hook"), "UserPromptSubmit", None),
            None
        );
        assert!(
            hook_capture_until(Some("--yam-agent-hook"), "UserPromptSubmit", Some("1")).is_some()
        );
        assert_eq!(
            hook_capture_until(Some("--yam-agent-notify"), "TurnComplete", Some("1")),
            None
        );
        let now = epoch_millis().unwrap();
        assert!(capture_deadline(None).is_none());
        assert!(capture_deadline(Some(now.saturating_sub(1)))
            .is_some_and(|end| end <= std::time::Instant::now()));
        assert!(capture_deadline(Some(now + 5000)).is_none());
        assert!(capture_deadline(Some(now + 250)).is_some());
    }
    #[test]
    fn wire_size_version_and_fields_are_strictly_validated() {
        assert!(read_wire(valid_wire().as_slice()).is_ok());
        for bytes in [
            vec![b'x'; 4097],
            b"{}".to_vec(),
            b"[]".to_vec(),
            valid_wire()
                .iter()
                .copied()
                .chain(
                    b"{}
"
                    .iter()
                    .copied(),
                )
                .collect(),
        ] {
            assert!(read_wire(bytes.as_slice()).is_err());
        }
        let mut value: serde_json::Value = serde_json::from_slice(&valid_wire()).unwrap();
        value["version"] = serde_json::json!(2);
        assert!(read_wire(serde_json::to_vec(&value).unwrap().as_slice()).is_err());
        value["version"] = serde_json::json!(1);
        value["token"] = serde_json::json!("short");
        assert!(read_wire(serde_json::to_vec(&value).unwrap().as_slice()).is_err());
    }
    #[test]
    fn helper_can_connect_only_to_ipv4_loopback_with_a_port() {
        assert_eq!(local_address("127.0.0.1:54321").unwrap().port(), 54321);
        for address in [
            "0.0.0.0:123",
            "10.0.0.1:123",
            "[::1]:123",
            "127.0.0.1:0",
            "example.org:123",
        ] {
            assert!(local_address(address).is_err());
        }
    }
    #[test]
    fn effective_notify_is_preserved_and_invalid_callback_is_not_overwritten() {
        let result =
            serde_json::json!({"result":{"config":{"notify":["/callback path","turn-ended"]}}});
        assert_eq!(
            previous_notify(&result).unwrap(),
            vec!["/callback path", "turn-ended"]
        );
        assert!(
            previous_notify(&serde_json::json!({"result":{"config":{"notify":[12]}}})).is_err()
        );
        assert!(
            previous_notify(&serde_json::json!({"error":{"message":"config failed"}})).is_err()
        );
        assert!(
            previous_notify(&serde_json::json!({"result":{"config":{}}}))
                .unwrap()
                .is_empty()
        );
    }
    #[test]
    fn existing_config_hooks_are_never_replaced_by_session_injection() {
        for kind in ["SessionStart", "UserPromptSubmit", "Stop", "Interrupt"] {
            let mut response =
                serde_json::json!({"result":{"config":{"notify":["/original"],"hooks":{}}}});
            response["result"]["config"]["hooks"][kind] = serde_json::json!([
                {"matcher":null,"hooks":[{"type":"command","command":"original-user-hook","timeout":7}]}
            ]);
            assert!(previous_notify(&response).is_err(), "must preserve {kind}");
            for invalid in [serde_json::json!({}), serde_json::json!("invalid")] {
                response["result"]["config"]["hooks"][kind] = invalid;
                assert!(previous_notify(&response).is_err());
            }
            response["result"]["config"]["hooks"][kind] = serde_json::json!([]);
            assert_eq!(previous_notify(&response).unwrap(), vec!["/original"]);
        }
        let response = serde_json::json!({"result":{"config":{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"keep-this"}]}]}}}});
        assert!(
            previous_notify(&response).unwrap().is_empty(),
            "unmodified event hooks do not prevent integration"
        );
        assert!(previous_notify(&serde_json::json!({"result":{"config":{"hooks":[]}}})).is_err());
    }
    #[test]
    fn native_payloads_keep_identity_and_reject_missing_or_unknown_fields() {
        let start=normalize(&serde_json::json!({"hook_event_name":"SessionStart","session_id":"main","private":"ignored"}),false).unwrap();
        assert_eq!(start.kind, "SessionStart");
        assert_eq!(start.agent_session_id, "main");
        assert_eq!(start.turn_id, None);
        let done=normalize(&serde_json::json!({"type":"agent-turn-complete","thread-id":"main","turn-id":"one","last-assistant-message":"never forwarded"}),true).unwrap();
        assert_eq!(done.kind, "TurnComplete");
        assert_eq!(done.turn_id.as_deref(), Some("one"));
        assert!(normalize(
            &serde_json::json!({"type":"other","thread-id":"main","turn-id":"one"}),
            true
        )
        .is_err());
        assert!(normalize(
            &serde_json::json!({"hook_event_name":"Stop","session_id":"main"}),
            false
        )
        .is_err());
        assert!(normalize(
            &serde_json::json!({"hook_event_name":"SessionStart","session_id":""}),
            false
        )
        .is_err());
    }
    #[test]
    fn credentials_are_independent_secure_256_bit_hex_values() {
        let a = credential().unwrap();
        let b = credential().unwrap();
        assert_eq!(a.len(), 64);
        assert!(a.bytes().all(|v| v.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }
    #[test]
    fn closing_interrupts_a_partial_request_and_install_preserves_literal_prompt() {
        let root = std::env::temp_dir().join(format!(
            "yam-bridge-stop-{}",
            super::super::next_session_id()
        ));
        let history = Arc::new(super::super::HistoryStore::open(root.clone()).unwrap());
        let bridge = Bridge::start(history, |_, _| {}).unwrap();
        let mut partial = TcpStream::connect(bridge.address).unwrap();
        partial.write_all(b"{").unwrap();
        std::thread::sleep(Duration::from_millis(30));
        let start = std::time::Instant::now();
        bridge.stop();
        assert!(start.elapsed() < Duration::from_millis(250));
        let prepared = Prepared {
            token: credential().unwrap(),
            generation: credential().unwrap(),
            cli_version: None,
            args: vec!["-c".into(), "notify=[]".into()],
            original: vec!["existing".into(), "literal ' 中文".into()],
            opencode: None,
        };
        let mut command = portable_pty::CommandBuilder::new("codex");
        command.args(["--model", "model", "--", "literal $(touch ignored) 中文"]);
        prepared
            .install(&mut command, local_address("127.0.0.1:12345").unwrap())
            .unwrap();
        assert!(command
            .iter_extra_env_as_str()
            .any(|(key, value)| key == "YAM_AGENT_CAPTURE_PROTOCOL" && value == "1"));
        assert_eq!(
            command.get_argv(),
            &[
                "codex",
                "--model",
                "model",
                "-c",
                "notify=[]",
                "--",
                "literal $(touch ignored) 中文"
            ]
            .map(std::ffi::OsString::from)
        );
        assert!(!command
            .get_argv()
            .iter()
            .any(|a| a.to_string_lossy().contains(&prepared.token)));
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn blocked_native_sender_does_not_block_stop_indefinitely_or_consume_receipts() {
        let root = std::env::temp_dir().join(format!(
            "yam-bridge-blocked-{}",
            super::super::next_session_id()
        ));
        let history = Arc::new(super::super::HistoryStore::open(root.clone()).unwrap());
        history
            .start(&super::super::SessionSummary {
                ssh: None,
                session_id: "a".into(),
                cwd: "/tmp".into(),
                command: None,
                status: "running".into(),
                launch: None,
            })
            .unwrap();
        history.configure_agent("a", "launch").unwrap();
        for (kind, turn) in [
            ("SessionStart", None),
            ("UserPromptSubmit", Some("one")),
            ("TurnComplete", Some("one")),
        ] {
            history
                .ingest_agent(
                    "a",
                    "launch",
                    &AgentEvent {
                        kind: kind.into(),
                        agent_session_id: "main".into(),
                        turn_id: turn.map(str::to_string),
                        permission_key: None,
                        source: None,
                    },
                )
                .unwrap();
        }
        let bridge = Bridge::start(history.clone(), |_, _| {}).unwrap();
        let (entered, ready) = std::sync::mpsc::channel();
        *bridge.delivery_worker.lock().unwrap() = Some(std::thread::spawn(move || {
            entered.send(()).unwrap();
            std::thread::sleep(Duration::from_millis(1200));
        }));
        ready.recv_timeout(Duration::from_secs(1)).unwrap();
        let start = std::time::Instant::now();
        bridge.stop();
        assert!(
            start.elapsed() < Duration::from_millis(750),
            "native send must not extend bridge cleanup indefinitely"
        );
        assert!(bridge
            .stop_until(std::time::Instant::now())
            .unwrap_err()
            .contains("timed out"));
        let receipt = &history.list().unwrap()[0].agent.inbox[0];
        assert!(!receipt.read);
        assert_eq!(receipt.delivery, "pending");
        std::thread::sleep(Duration::from_millis(750));
        bridge
            .stop_until(std::time::Instant::now() + Duration::from_millis(100))
            .unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn completed_failed_shutdown_can_retire_its_bridge_before_a_new_agent_launch() {
        let root = std::env::temp_dir().join(format!(
            "yam-bridge-restart-{}",
            super::super::next_session_id()
        ));
        let history = Arc::new(super::super::HistoryStore::open(root.clone()).unwrap());
        let mut runtime = Some(Bridge::start(history.clone(), |_, _| {}).unwrap());
        let (release, wait) = std::sync::mpsc::channel();
        *runtime.as_ref().unwrap().delivery_worker.lock().unwrap() =
            Some(std::thread::spawn(move || wait.recv().unwrap()));
        assert!(runtime
            .as_ref()
            .unwrap()
            .stop_until(std::time::Instant::now() + Duration::from_millis(30))
            .is_err());
        assert!(Bridge::retire_stopped(&mut runtime).is_err());
        assert!(runtime.is_some());
        release.send(()).unwrap();
        let bridge = runtime.as_ref().unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        for worker in [&bridge.worker, &bridge.delivery_worker] {
            while worker
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|worker| !worker.is_finished())
            {
                assert!(
                    std::time::Instant::now() < deadline,
                    "bridge worker did not exit"
                );
                std::thread::sleep(Duration::from_millis(1));
            }
        }
        Bridge::retire_stopped(&mut runtime).unwrap();
        assert!(runtime.is_none());
        history
            .start(&super::super::SessionSummary {
                ssh: None,
                session_id: "new".into(),
                cwd: "/tmp".into(),
                command: None,
                status: "running".into(),
                launch: None,
            })
            .unwrap();
        history.configure_agent("new", "fresh").unwrap();
        let bridge = Bridge::start(history, |_, _| {}).unwrap();
        let token = credential().unwrap();
        bridge.register("new", &token, "fresh").unwrap();
        submit(
            bridge.address,
            &token,
            AgentEvent {
                kind: "SessionStart".into(),
                agent_session_id: "main".into(),
                turn_id: None,
                permission_key: None,
                source: None,
            },
        )
        .unwrap();
        bridge.stop();
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn authenticated_loopback_commits_before_acknowledging_and_expires_with_lifecycle() {
        let root =
            std::env::temp_dir().join(format!("yam-bridge-{}", super::super::next_session_id()));
        let history = std::sync::Arc::new(super::super::HistoryStore::open(root.clone()).unwrap());
        for id in ["a", "b"] {
            history
                .start(&super::super::SessionSummary {
                    ssh: None,
                    session_id: id.into(),
                    cwd: "/tmp".into(),
                    command: None,
                    status: "running".into(),
                    launch: None,
                })
                .unwrap();
            history.configure_agent(id, id).unwrap();
        }
        let updates = Arc::new(Mutex::new(Vec::<(String, Option<String>)>::new()));
        let captured = updates.clone();
        let bridge = Bridge::start(history.clone(), move |id, error| {
            captured.lock().unwrap().push((id.into(), error));
        })
        .unwrap();
        let token = credential().unwrap();
        let other = credential().unwrap();
        bridge.register("a", &token, "a").unwrap();
        bridge.register("b", &other, "b").unwrap();
        let bytes = serde_json::to_vec(&Wire {
            version: 1,
            run: None,
            token: token.clone(),
            capture_until_ms: None,
            event: AgentEvent {
                kind: "SessionStart".into(),
                agent_session_id: "main".into(),
                turn_id: None,
                permission_key: None,
                source: None,
            },
        })
        .unwrap();
        let mut fragmented = TcpStream::connect(bridge.address).unwrap();
        fragmented
            .set_read_timeout(Some(Duration::from_millis(500)))
            .unwrap();
        fragmented.write_all(&bytes[..1]).unwrap();
        std::thread::sleep(Duration::from_millis(50));
        fragmented.write_all(&bytes[1..]).unwrap();
        fragmented.shutdown(Shutdown::Write).unwrap();
        let mut reply = Vec::new();
        fragmented.read_to_end(&mut reply).unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&reply).unwrap()["accepted"],
            true
        );
        let mut slow = TcpStream::connect(bridge.address).unwrap();
        let dripper = std::thread::spawn(move || {
            for _ in 0..30 {
                if slow.write_all(b" ").is_err() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        });
        std::thread::sleep(Duration::from_millis(450));
        let event = || AgentEvent {
            kind: "SessionStart".into(),
            agent_session_id: "main".into(),
            turn_id: None,
            permission_key: None,
            source: None,
        };
        assert!(submit(bridge.address, &credential().unwrap(), event()).is_err());
        submit(bridge.address, &token, event()).unwrap();
        dripper.join().unwrap();
        assert_eq!(
            history
                .list()
                .unwrap()
                .iter()
                .find(|r| r.summary.session_id == "a")
                .unwrap()
                .agent
                .agent_session_id
                .as_deref(),
            Some("main")
        );
        assert_eq!(
            history
                .list()
                .unwrap()
                .iter()
                .find(|r| r.summary.session_id == "b")
                .unwrap()
                .agent
                .agent_session_id,
            None
        );
        std::fs::create_dir(root.join("sessions.json.tmp")).unwrap();
        assert!(submit(bridge.address, &other, event()).is_err());
        assert!(updates
            .lock()
            .unwrap()
            .iter()
            .any(|(id, error)| id == "b" && error.is_some()));
        assert_eq!(
            history
                .list()
                .unwrap()
                .iter()
                .find(|r| r.summary.session_id == "b")
                .unwrap()
                .agent
                .agent_session_id,
            None
        );
        std::fs::remove_dir(root.join("sessions.json.tmp")).unwrap();
        history.update("a", "stopped", None, None, None).unwrap();
        assert!(submit(bridge.address, &token, event()).is_err());
        bridge.stop();
        assert!(submit(bridge.address, &other, event()).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn existing_callback_gets_the_original_payload_as_one_literal_argument() {
        let path = std::env::temp_dir().join(format!(
            "yam-notify-forward-{}",
            super::super::next_session_id()
        ));
        let payload = r#"{"last-assistant-message":"$(touch /tmp/never-yam) quotes ' and 中文"}"#;
        let args = vec![
            "/bin/sh".into(),
            "-c".into(),
            "printf '%s' \"$2\" > \"$1\"".into(),
            "callback".into(),
            path.to_string_lossy().into_owned(),
        ];
        forward_previous(&args, payload).unwrap();
        for _ in 0..100 {
            if std::fs::read_to_string(&path).ok().as_deref() == Some(payload) {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(std::fs::read_to_string(&path).unwrap(), payload);
        std::fs::remove_file(path).unwrap();
        assert!(forward_previous(&["/no/such/callback".into()], payload).is_err());
        assert!(forward_previous(&[], payload).is_ok());
    }
    #[cfg(unix)]
    #[test]
    fn config_rpc_requires_successful_initialization_and_reads_effective_callback() {
        let script="read init; printf '%s\\n' '{\"id\":1,\"result\":{}}'; read initialized; read query; printf '%s\\n' '{\"id\":2,\"result\":{\"config\":{\"notify\":[\"/original\",\"turn-ended\"]}}}'; read end";
        let result = effective_notify(
            std::ffi::OsStr::new("/bin/sh"),
            &["-c".into(), script.into()],
            std::path::Path::new("/tmp"),
            None,
        )
        .unwrap();
        assert_eq!(result, vec!["/original", "turn-ended"]);
        assert!(effective_notify(
            std::ffi::OsStr::new("/bin/sh"),
            &[
                "-c".into(),
                "printf '%s\\n' '{\"id\":1,\"error\":{}}'".into()
            ],
            std::path::Path::new("/tmp"),
            None,
        )
        .is_err());
    }
    #[cfg(unix)]
    #[test]
    fn codex_start_launches_only_the_target_without_preflight_queries() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!(
            "yam-start-probes-{}",
            super::super::next_session_id()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let executable = root.join("codex");
        let count = root.join("starts");
        let script = format!(
            r#"#!/bin/sh
printf 'start\n' >> '{}'
if [ "$1" = '--target-only' ]; then exit; fi
if [ "$1" = '--version' ]; then printf 'codex-cli 0.163.0\n'; exit; fi
read init
printf '%s\n' '{{"id":1,"result":{{"userAgent":"codex_cli_rs/0.163.0 (test)"}}}}'
read initialized
read query
case "$query" in
  *config/read*) printf '%s\n' '{{"id":2,"result":{{"config":{{"notify":["/original","done"]}}}}}}' ;;
  *) printf '%s\n' '{{"id":2,"result":{{"data":[{{"cwd":"{}","errors":[],"hooks":[{}]}}]}}}}' ;;
esac
read end
"#,
            count.display(),
            root.display(),
            [
                "sessionStart",
                "userPromptSubmit",
                "stop",
                "interrupt",
                "permissionRequest",
                "postToolUse"
            ]
            .iter()
            .map(|event| format!(
                r#"{{"eventName":"{event}","source":"sessionFlags","enabled":true}}"#
            ))
            .collect::<Vec<_>>()
            .join(",")
        );
        std::fs::write(&executable, script).unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let launch = super::super::AgentLaunch {
            omp: None,
            claude_context: None,
            adapter: "codex".into(),
            mode: "interactive".into(),
            codex: None,
            provider: None,
            env_refs: Default::default(),
            extra_args: String::new(),
            prompt: None,
        };
        let prepared = prepare(&executable, &launch, &root, &root, None).unwrap();
        if cfg!(target_os = "macos") {
            assert!(
                prepared.original.is_empty(),
                "native notify stays owned by Codex"
            );
            assert!(prepared.cli_version.is_none());
            assert!(!count.exists(), "preparation must not execute Codex");
        } else {
            assert_eq!(prepared.original, vec!["/original", "done"]);
            assert_eq!(std::fs::read_to_string(&count).unwrap().lines().count(), 2);
        }
        let mut builder = portable_pty::CommandBuilder::new(&executable);
        builder.arg("--target-only");
        prepared
            .install(&mut builder, "127.0.0.1:12345".parse().unwrap())
            .unwrap();
        assert_eq!(
            builder
                .get_argv()
                .iter()
                .any(|v| v.to_string_lossy().starts_with("notify=")),
            !cfg!(target_os = "macos")
        );
        assert!(std::process::Command::new(&builder.get_argv()[0])
            .args(&builder.get_argv()[1..])
            .status()
            .unwrap()
            .success());
        assert_eq!(
            std::fs::read_to_string(&count).unwrap().lines().count(),
            if cfg!(target_os = "macos") { 1 } else { 3 }
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn query_version_metadata_is_optional_and_never_blocks_the_query() {
        for (metadata, expected) in [
            (
                serde_json::json!({"userAgent":"codex_cli_rs/0.164.1 (test)"}),
                Some("codex-cli 0.164.1"),
            ),
            (serde_json::json!({}), None),
            (serde_json::json!({"userAgent":"other/0.163.0"}), None),
            (
                serde_json::json!({"userAgent":"codex_cli_rs/0.164.0-beta"}),
                None,
            ),
            (serde_json::json!({"userAgent":"codex_cli_rs/0..1"}), None),
            (serde_json::json!({"userAgent":"codex_cli_rs/"}), None),
        ] {
            let init = serde_json::json!({"id":1,"result":metadata});
            let script=format!("read init; printf '%s\\n' '{}'; read initialized; read query; printf '%s\\n' '{{\"id\":2,\"result\":{{}}}}'; read end",init);
            let (response, version) = agent_query_with_version(
                std::ffi::OsStr::new("/bin/sh"),
                &["-c".into(), script.into()],
                std::path::Path::new("/tmp"),
                "config/read",
                serde_json::json!({}),
                None,
            )
            .unwrap();
            assert_eq!(response["id"], 2);
            assert_eq!(version.as_deref(), expected);
        }
    }

    #[test]
    fn injected_config_contains_no_policy_override_and_quotes_the_executable() {
        let args = injected_args("/application path/YAM").unwrap();
        assert_eq!(args.len(), if cfg!(target_os = "macos") { 12 } else { 14 });
        assert!(!args
            .iter()
            .any(|arg| arg.contains("hooks.PostToolUseFailure=")));
        for kind in [
            "SessionStart",
            "UserPromptSubmit",
            "Stop",
            "Interrupt",
            "PermissionRequest",
            "PostToolUse",
        ] {
            assert!(args
                .iter()
                .any(|a| a.starts_with(&format!("hooks.{kind}="))));
        }
        assert_eq!(
            args.iter().any(|a| a.starts_with("notify=")),
            !cfg!(target_os = "macos")
        );
        assert!(args.iter().any(|a| a.contains("--yam-agent-hook")));
        for arg in &args {
            assert!(!arg.contains("bypass"));
            assert!(!arg.contains("sandbox"));
            assert!(!arg.contains("approval"));
        }
        assert!(injected_args("").is_err());
    }

    #[test]
    fn native_subagent_hooks_are_not_root_session_events() {
        for kind in [
            "SessionStart",
            "UserPromptSubmit",
            "Stop",
            "Interrupt",
            "PermissionRequest",
            "PostToolUse",
        ] {
            let root = serde_json::json!({"hook_event_name":kind,"session_id":"root","turn_id":"root-turn"});
            assert!(normalize(&root, false).is_ok(), "{kind}");
            let mut child = root.clone();
            child["agent_id"] = "child".into();
            assert!(
                normalize(&child, false).is_err(),
                "{kind}: subagent must not replace the root turn"
            );
            child["agent_id"] = serde_json::Value::Null;
            assert!(normalize(&child, false).is_ok());
        }
    }

    #[test]
    fn permission_hooks_preserve_existing_policy_and_normalize_progress() {
        for kind in ["PermissionRequest", "PostToolUse"] {
            let existing = serde_json::json!({"result":{"config":{"hooks":{kind:[{"hooks":[{"type":"command","command":"original-policy"}]}]}}}});
            assert!(
                previous_notify(&existing).is_err(),
                "must not replace {kind}"
            );
            let event = normalize(&serde_json::json!({"hook_event_name":kind,"session_id":"main","turn_id":"one","tool_input":{"command":"sensitive"}}),false).unwrap();
            assert_eq!(
                event.kind,
                if kind == "PermissionRequest" {
                    kind
                } else {
                    "ToolProgress"
                }
            );
            assert_eq!(event.turn_id.as_deref(), Some("one"));
        }
    }
    #[test]
    fn claude_uses_native_prompt_identity_and_explicit_failure_without_success_guessing() {
        let prompt = serde_json::json!({"hook_event_name":"UserPromptSubmit","session_id":"claude-main","prompt_id":"prompt-one","prompt":"private"});
        let e = normalize_claude(&prompt).unwrap();
        assert_eq!(e.kind, "UserPromptSubmit");
        assert_eq!(serde_json::to_value(&e).unwrap()["source"], "claude");
        assert_eq!(e.turn_id.as_deref(), Some("prompt-one"));
        let failure = normalize_claude(&serde_json::json!({"hook_event_name":"StopFailure","session_id":"claude-main","prompt_id":"prompt-one","error":"private"})).unwrap();
        assert_eq!(failure.kind, "TurnFailed");
        assert!(normalize_claude(&serde_json::json!({"hook_event_name":"StopFailure","session_id":"claude-main","turn_id":"guessed"})).is_err());
        assert!(normalize_claude(&serde_json::json!({"hook_event_name":"SubagentStop","session_id":"child","prompt_id":"prompt-one"})).is_err());
        assert!(normalize_claude(&serde_json::json!({"hook_event_name":"Notification","notification_type":"permission_prompt","session_id":"claude-main","prompt_id":"prompt-one"})).is_err());
        assert!(normalize_claude(&serde_json::json!({"hook_event_name":"Notification","notification_type":"idle_prompt","session_id":"claude-main","prompt_id":"prompt-one"})).is_err());
        let args = claude_args("/application path/YAM").unwrap();
        assert_eq!(args[0], "--settings");
        let settings: serde_json::Value = serde_json::from_str(&args[1]).unwrap();
        assert_eq!(settings.as_object().unwrap().len(), 1);
        assert!(settings["hooks"]["Notification"].is_null());
        assert_eq!(settings["hooks"].as_object().unwrap().len(), 7);
        let hook = &settings["hooks"]["PermissionRequest"][0]["hooks"][0];
        assert_eq!(hook["command"], "/application path/YAM");
        assert_eq!(hook["args"], serde_json::json!(["--yam-claude-hook"]));
        assert!(claude_args("").is_err());
    }
    #[test]
    fn claude_stop_reports_readiness_without_claiming_final_completion() {
        let stop = serde_json::json!({"hook_event_name":"Stop","session_id":"claude-main","prompt_id":"prompt-one","last_assistant_message":"private reply","stop_hook_active":false,"background_tasks":[{"status":"running"}]});
        assert_eq!(normalize_claude(&stop).unwrap().kind, "ResponseReady");
        let mut missing = stop.clone();
        missing
            .as_object_mut()
            .unwrap()
            .remove("last_assistant_message");
        assert!(normalize_claude(&missing).is_err());
        let settings: serde_json::Value =
            serde_json::from_str(&claude_args("/application path/YAM").unwrap()[1]).unwrap();
        assert!(settings["hooks"]["Stop"].is_array());
        let request = serde_json::json!({"hook_event_name":"PermissionRequest","session_id":"main","turn_id":"one","tool_name":"Bash","tool_input":{"command":"private"}});
        let a = normalize(&request, false).unwrap();
        let mut done = request.clone();
        done["hook_event_name"] = serde_json::json!("PostToolUse");
        assert_eq!(
            a.permission_key,
            normalize(&done, false).unwrap().permission_key
        );
        assert!(a.permission_key.is_some());
        done["tool_input"]["command"] = serde_json::json!("another");
        assert_ne!(
            a.permission_key,
            normalize(&done, false).unwrap().permission_key
        );
        assert!(!serde_json::to_string(&a).unwrap().contains("private"));
    }
    #[test]
    fn alternate_config_directory_and_remote_flags_degrade_before_any_cli_query() {
        for extra in [
            "-cnotify=[]",
            "-C/tmp",
            "--cd=/tmp",
            "--remote=ws://localhost:123",
            "--worktree",
        ] {
            let launch = super::super::AgentLaunch {
                omp: None,
                claude_context: None,
                codex: None,
                provider: None,
                env_refs: Default::default(),
                adapter: "codex".into(),
                mode: "interactive".into(),
                extra_args: extra.into(),
                prompt: None,
            };
            let error = prepare(
                std::path::Path::new("/no/such/cli"),
                &launch,
                std::path::Path::new("/tmp"),
                std::path::Path::new("/tmp"),
                None,
            )
            .err()
            .unwrap();
            assert!(
                error.contains("manual hook integration"),
                "{extra}: {error}"
            );
        }
    }
    #[test]
    fn compatible_claude_updates_are_not_locked_to_one_patch() {
        for version in [
            "2.1.286 (Claude Code)",
            "2.1.287 (Claude Code)",
            "2.2.0 (Claude Code)",
        ] {
            assert!(compatible_claude_version(version), "{version}");
        }
        for version in [
            "2.1.285 (Claude Code)",
            "3.0.0 (Claude Code)",
            "2.1.287-beta (Claude Code)",
            "2.1.287",
            "codex-cli 2.1.287",
            "2.1.287.1 (Claude Code)",
        ] {
            assert!(!compatible_claude_version(version), "{version}");
        }
    }
    #[cfg(unix)]
    #[test]
    fn fidelity_resume_native_profile_does_not_depend_on_app_server_tui_defaults() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(crate::next_session_id());
        std::fs::create_dir(&root).unwrap();
        let exe = root.join("fake-codex");
        let id = "01a0f6ec-5463-78c3-a404-5a7ad3b933fe";
        let script = format!(
            r#"#!/bin/sh
read init
printf '%s\n' '{{"id":1,"result":{{}}}}'
read initialized
read query
case "$query" in
*config/read*) printf '%s\n' '{{"id":2,"result":{{"config":{{"model_provider":"openai"}}}}}}';;
*thread/read*) printf '%s\n' '{{"id":2,"result":{{"thread":{{"id":"{id}","cwd":{cwd},"modelProvider":"native-profile-provider"}}}}}}';;
esac
read end
"#,
            cwd = serde_json::to_string(&root.to_string_lossy()).unwrap()
        );
        std::fs::write(&exe, script).unwrap();
        std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o700)).unwrap();
        let mut launch:crate::AgentLaunch=serde_json::from_value(serde_json::json!({"adapter":"codex","mode":"interactive","extra_args":"--profile review","prompt":null})).unwrap();
        assert!(validate_resume(&exe, &root, id, &launch, None).is_ok());
        launch.extra_args = r#"--model native-model -c 'model_provider="openai"' -c 'forced_login_method="chatgpt"'"#.into();
        assert!(
            validate_resume(&exe, &root, id, &launch, None).is_err(),
            "a model-picker subscription cannot resume a thread on the profile provider"
        );
        std::fs::write(
            &exe,
            std::fs::read_to_string(&exe)
                .unwrap()
                .replace("native-profile-provider", "openai"),
        )
        .unwrap();
        assert!(validate_resume(&exe, &root, id, &launch, None).is_ok());
        std::fs::write(
            &exe,
            std::fs::read_to_string(&exe)
                .unwrap()
                .replace(r#""modelProvider":"openai""#, r#""modelProvider":"other""#),
        )
        .unwrap();
        launch.extra_args = "--profile review".into();
        launch.provider=Some(serde_json::from_value(serde_json::json!({"id":"codex","model":"test","base_url":"http://127.0.0.1:3425","api_key_env":null})).unwrap());
        assert!(
            validate_resume(&exe, &root, id, &launch, None).is_err(),
            "managed provider identity must still match"
        );
        assert!(validate_resume(&exe, &root, "01a0f6ec-5463-78c3-a404-5a7ad3b933ff", &serde_json::from_value(serde_json::json!({"adapter":"codex","mode":"interactive","extra_args":"--profile review","prompt":null})).unwrap(), None).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn repair_file_settings_preserve_native_hooks_and_resume() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(crate::next_session_id());
        std::fs::create_dir(&root).unwrap();
        let exe = root.join("fake-claude");
        std::fs::write(&exe, "#!/bin/sh\nprintf '2.1.307 (Claude Code)\\n'\n").unwrap();
        std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o700)).unwrap();
        let settings = serde_json::json!({"effortLevel":"xhigh","permissions":{"deny":["Bash(rm *)"]},"hooks":{"Stop":[{"matcher":"fixture","hooks":[{"type":"command","command":"/usr/bin/true"}]}]}});
        let mut launch:crate::AgentLaunch=serde_json::from_value(serde_json::json!({"adapter":"claude","mode":"interactive","prompt":null,"extra_args":format!("--settings '{{\"effortLevel\":\"low\"}}' --settings '{}' --setting-sources user,project,local",settings)})).unwrap();
        for file_settings in [false, true] {
            if file_settings {
                std::fs::write(root.join("extra.json"), settings.to_string()).unwrap();
                launch.extra_args =
                    "--settings extra.json --setting-sources user,project,local".into();
            }
            if file_settings {
                let prepared = prepare(&exe, &launch, &root, &root, None)
                    .expect("file settings must keep native paths and YAM hooks");
                assert_eq!(prepared.args[0], "--plugin-dir");
                let plugin =
                    std::path::Path::new(&prepared.args[1]).join(".claude-plugin/plugin.json");
                let manifest: serde_json::Value =
                    serde_json::from_slice(&std::fs::read(&plugin).unwrap()).unwrap();
                assert!(manifest["hooks"]["SessionStart"].is_array());
                assert!(manifest["hooks"]["PermissionRequest"].is_array());
                assert_eq!(
                    std::fs::read_to_string(root.join("extra.json")).unwrap(),
                    settings.to_string()
                );
                assert_eq!(
                    launch.extra_args,
                    "--settings extra.json --setting-sources user,project,local"
                );
                let again = prepare(&exe, &launch, &root, &root, None).unwrap();
                assert_eq!(again.args, prepared.args, "reuse the exact verified plugin");
                std::fs::write(&plugin, "{}").unwrap();
                assert!(
                    prepare(&exe, &launch, &root, &root, None).is_err(),
                    "do not load a modified YAM plugin"
                );
                assert!(crate::resume_command(
                    &exe,
                    &launch,
                    "01a0f6ec-5463-78c3-a404-5a7ad3b933fe"
                )
                .is_ok());
                assert!(crate::resume_picker_command(&exe, &launch).is_ok());
                continue;
            }
            let prepared = prepare(&exe, &launch, &root, &root, None)
                .expect("inline native settings must keep YAM hooks");
            let actual: serde_json::Value = serde_json::from_str(&prepared.args[1]).unwrap();
            assert_eq!(actual["effortLevel"], "xhigh");
            assert_eq!(actual["permissions"], settings["permissions"]);
            assert_eq!(actual["hooks"]["Stop"][0], settings["hooks"]["Stop"][0]);
            assert_eq!(actual["hooks"]["Stop"].as_array().unwrap().len(), 2);
            assert!(actual["hooks"]["SessionStart"].is_array());
            assert!(
                crate::resume_command(&exe, &launch, "01a0f6ec-5463-78c3-a404-5a7ad3b933fe")
                    .is_ok()
            );
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn fidelity_arguments_preserve_normal_hook_integration() {
        for args in [
            vec!["-c", "model_reasoning_effort=high"],
            vec!["--config=model_reasoning_summary=auto"],
            vec!["--profile", "review"],
            vec!["-pdeep-review"],
            vec!["--enable", "multi_agent", "--disable", "fast_mode"],
        ] {
            let args = args
                .iter()
                .map(|value| value.to_string())
                .collect::<Vec<_>>();
            assert!(
                validate_interactive_args("codex", &args).is_ok(),
                "{args:?}"
            );
        }
        let args = [
            "--agent",
            "reviewer",
            "--add-dir",
            "/tmp/extra",
            "--plugin-dir",
            "/tmp/plugins",
        ]
        .map(String::from);
        assert!(validate_interactive_args("claude", &args).is_ok());
        for config in ["notify=[]", "hooks.Stop=[]", "\"hooks\".SessionStart=[]"] {
            assert!(validate_interactive_args("codex", &["-c".into(), config.into()]).is_err());
        }
    }

    #[test]
    fn safe_interactive_arguments_preserve_hooks_but_conflicts_degrade() {
        for (adapter, args) in [
            (
                "claude",
                vec!["--model", "fable", "--effort=high", "--verbose"],
            ),
            (
                "claude",
                vec![
                    "--permission-mode",
                    "default",
                    "--append-system-prompt",
                    "Keep replies short",
                ],
            ),
            (
                "codex",
                vec!["--model", "model", "--sandbox=read-only", "--no-alt-screen"],
            ),
            (
                "codex",
                vec![
                    "--oss",
                    "--local-provider",
                    "ollama",
                    "--image",
                    "diagram.png",
                    "--add-dir",
                    "/tmp",
                    "--no-daemon",
                ],
            ),
        ] {
            assert!(validate_interactive_args(
                adapter,
                &args.iter().map(|s| s.to_string()).collect::<Vec<_>>()
            )
            .is_ok());
        }
        for (adapter, arg) in [
            ("claude", "--settings"),
            ("claude", "--bare"),
            ("claude", "--resume=old"),
            ("claude", "--safe-mode"),
            ("claude", "--model"),
            ("claude", "--model="),
            ("codex", "--worktree=/tmp"),
            ("codex", "--remote=remote"),
            ("codex", "-cnotify=[]"),
            ("codex", "exec"),
            ("codex", "--"),
        ] {
            assert!(
                validate_interactive_args(adapter, &[arg.to_string()]).is_err(),
                "{adapter} {arg}"
            );
        }
    }
    #[test]
    fn codex_hook_probe_requires_all_injected_events_and_no_config_errors() {
        let hooks = [
            "sessionStart",
            "userPromptSubmit",
            "stop",
            "interrupt",
            "permissionRequest",
            "postToolUse",
        ]
        .map(|event| serde_json::json!({"eventName":event,"source":"sessionFlags","enabled":true}));
        let response =
            serde_json::json!({"result":{"data":[{"cwd":"/tmp","errors":[],"hooks":hooks}]}});
        assert!(validate_hook_capabilities(&response, std::path::Path::new("/tmp")).is_ok());
        let mut bad = response.clone();
        bad["result"]["data"][0]["hooks"]
            .as_array_mut()
            .unwrap()
            .pop();
        assert!(validate_hook_capabilities(&bad, std::path::Path::new("/tmp")).is_err());
        bad = response.clone();
        bad["result"]["data"][0]["hooks"][0]["source"] = serde_json::json!("user");
        assert!(validate_hook_capabilities(&bad, std::path::Path::new("/tmp")).is_err());
        bad = response.clone();
        bad["result"]["data"][0]["hooks"][0]["enabled"] = serde_json::json!(false);
        assert!(validate_hook_capabilities(&bad, std::path::Path::new("/tmp")).is_err());
        bad = response.clone();
        bad["result"]["data"][0]["errors"] = serde_json::json!([{"message":"unsupported hook"}]);
        assert!(validate_hook_capabilities(&bad, std::path::Path::new("/tmp")).is_err());
        assert!(validate_hook_capabilities(&response, std::path::Path::new("/elsewhere")).is_err());
        assert!(validate_hook_capabilities(
            &serde_json::json!({"result":{}}),
            std::path::Path::new("/tmp")
        )
        .is_err());
    }
    #[cfg(unix)]
    #[test]
    fn claude_version_query_accepts_updates_and_times_out_without_hanging() {
        assert!(measured_version(
            std::ffi::OsStr::new("/bin/sh"),
            &["-c".into(), "printf '2.1.286 (Claude Code)\\n'".into()]
        )
        .is_ok());
        assert!(measured_version(
            std::ffi::OsStr::new("/bin/sh"),
            &["-c".into(), "printf '3.0.0 (Claude Code)\\n'".into()]
        )
        .is_err());
        let start = std::time::Instant::now();
        assert!(measured_version(
            std::ffi::OsStr::new("/bin/sh"),
            &["-c".into(), "sleep 10".into()]
        )
        .is_err());
        assert!(start.elapsed() < Duration::from_secs(4));
        let start = std::time::Instant::now();
        assert!(measured_version(
            std::ffi::OsStr::new("/bin/sh"),
            &[
                "-c".into(),
                "sleep 1 & printf '2.1.286 (Claude Code)\\n'".into()
            ]
        )
        .is_ok());
        assert!(
            start.elapsed() < Duration::from_millis(600),
            "an exited query must not wait for descendants holding stdout"
        );
    }
    #[cfg(unix)]
    #[test]
    fn closure_t10_config_query_refuses_changed_managed_home_before_child_spawn() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(super::super::next_session_id());
        std::fs::create_dir(&root).unwrap();
        let launch: super::super::AgentLaunch = serde_json::from_value(serde_json::json!({
            "adapter":"codex","mode":"interactive","extra_args":"","prompt":null,
            "provider":{"id":"custom","model":"fixture","base_url":"http://127.0.0.1:3425","api_key_env":null}
        })).unwrap();
        let source = root.join("source");
        std::fs::create_dir(&source).unwrap();
        let environment = super::super::provider_launch::prepare(&root, &launch, &|name| {
            (name == "CODEX_HOME").then(|| source.to_string_lossy().into_owned())
        })
        .unwrap();
        let marker = root.join("query-spawned");
        let program = root.join("owned-query");
        std::fs::write(
            &program,
            format!("#!/bin/sh\ntouch '{}'\n", marker.display()),
        )
        .unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::write(
            environment.home.as_ref().unwrap().join("config.toml"),
            b"model_provider = 'changed'\n",
        )
        .unwrap();
        let error = agent_query(
            program.as_os_str(),
            &[],
            &root,
            "hooks/list",
            serde_json::json!({}),
            Some(&environment),
        )
        .unwrap_err();
        assert_eq!(
            error,
            "Managed provider configuration changed; no CLI was started"
        );
        assert!(!marker.exists());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn measured_version_retains_the_bounded_verified_launch_output() {
        let output = measured_version(
            std::ffi::OsStr::new("/bin/sh"),
            &[
                "-c".into(),
                "printf '2.1.302 (Claude Code)\\n'".into(),
                "yam-version".into(),
            ],
        )
        .unwrap();
        assert_eq!(
            serde_json::to_value(output).unwrap(),
            serde_json::json!("2.1.302 (Claude Code)")
        );
    }

    #[cfg(unix)]
    #[test]
    fn version_query_disables_cli_background_update_and_telemetry() {
        let output = measured_version(std::ffi::OsStr::new("/bin/sh"), &[
            "-c".into(), "if [ \"$DISABLE_AUTOUPDATER\" = 1 ] && [ \"$CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC\" = 1 ]; then printf '2.1.302 (Claude Code)'; else exit 9; fi".into(), "yam-version".into()
        ]);
        assert!(
            output.is_ok(),
            "version probe must disable background CLI traffic"
        );
    }
}

#[cfg(test)]
mod inherited_context_native_tests {
    #[test]
    #[ignore = "Opt-in installed Codex configuration/auth queries only; no inference calls"]
    fn native_codex_inherited_context_matches_direct_config_and_bare_child() {
        use std::path::Path;
        let root = std::env::temp_dir().join(format!(
            "yam-native-inheritance-{}",
            super::credential().unwrap()
        ));
        let source = root.join("original");
        let project = root.join("project");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::create_dir(&project).unwrap();
        let original = b"sandbox_mode = 'workspace-write'\nmodel_reasoning_effort = 'low'\n[features]\nmulti_agent = true\n[mcp_servers.fixture]\ncommand = '/usr/bin/true'\nenabled = false\n";
        std::fs::write(source.join("config.toml"), original).unwrap();
        std::fs::write(source.join("auth.json"), b"desktop-auth-sentinel").unwrap();
        std::fs::write(
            source.join("work.config.toml"),
            "model = 'profile-model'\nmodel_provider = 'original'\n",
        )
        .unwrap();
        let mut launch: crate::AgentLaunch = serde_json::from_value(serde_json::json!({"adapter":"codex","mode":"interactive","extra_args":"","prompt":null,"provider":{"id":"codex","model":"gpt-6.1-sol","base_url":"http://127.0.0.1:19999","api_key_env":null},"codex":{"image_mode":"native"}})).unwrap();
        crate::codex_context::assign_context(&mut launch).unwrap();
        let env = crate::provider_launch::prepare(&root.join("private"), &launch, &|name| {
            (name == "CODEX_HOME").then(|| source.to_string_lossy().into_owned())
        })
        .unwrap();
        let executable =
            crate::find_executable("codex").expect("Install Codex before this explicit check");
        let main = crate::agent_command(&executable, &launch).unwrap();
        for prefix in [&main.get_argv()[1..], &[][..]] {
            let config = super::agent_query(
                executable.as_os_str(),
                prefix,
                &project,
                "config/read",
                serde_json::json!({"includeLayers":false}),
                Some(&env),
            )
            .unwrap();
            assert_eq!(config["result"]["config"]["model_provider"], "openai");
            assert_eq!(
                config["result"]["config"]["openai_base_url"],
                "http://127.0.0.1:19999/v1"
            );
            assert_eq!(config["result"]["config"]["model_reasoning_effort"], "low");
            assert_eq!(
                config["result"]["config"]["sandbox_mode"],
                "workspace-write"
            );
            assert_eq!(config["result"]["config"]["features"]["multi_agent"], true);
            assert_eq!(
                config["result"]["config"]["mcp_servers"]["fixture"]["command"],
                "/usr/bin/true"
            );
            let account = super::agent_query(
                executable.as_os_str(),
                prefix,
                &project,
                "account/read",
                serde_json::json!({"refreshToken":false}),
                Some(&env),
            )
            .unwrap();
            assert_eq!(account["result"]["account"]["type"], "apiKey");
            env.validate_before_spawn().unwrap();
        }
        // app-server rejects --profile; exercise the supported native MCP command instead.
        let mut budget = crate::git_context::Budget {
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(5),
            remaining: 1024 * 1024,
        };
        let profile_env = env
            .vars
            .iter()
            .map(|(key, value)| (key.into(), value.into()))
            .collect::<Vec<_>>();
        let profile = budget
            .run_env(
                &executable,
                &["--profile", "work", "mcp", "list", "--json"],
                &project,
                &profile_env,
            )
            .unwrap();
        assert!(
            profile.status.success(),
            "native profile configuration rejected"
        );
        let profile: serde_json::Value = serde_json::from_slice(&profile.stdout).unwrap();
        assert_eq!(profile[0]["name"], "fixture");
        let direct = root.join("direct");
        std::fs::create_dir(&direct).unwrap();
        let mut direct_config = b"model = 'gpt-6.1-sol'\nmodel_provider = 'openai'\nopenai_base_url = 'http://127.0.0.1:19999/v1'\ncli_auth_credentials_store = 'file'\nforced_login_method = 'api'\n".to_vec();
        direct_config.extend_from_slice(original);
        std::fs::write(direct.join("config.toml"), direct_config).unwrap();
        std::fs::write(
            direct.join("auth.json"),
            br#"{"OPENAI_API_KEY":"yam-local-gateway"}"#,
        )
        .unwrap();
        let mut unmanaged = launch.clone();
        unmanaged.provider = None;
        let direct_env =
            crate::provider_launch::prepare(&root.join("unused"), &unmanaged, &|_| None)
                .unwrap()
                .with_project_env(&std::collections::BTreeMap::from([(
                    "CODEX_HOME".into(),
                    direct.to_string_lossy().into_owned(),
                )]));
        let direct_config = super::agent_query(
            executable.as_os_str(),
            &[],
            &project,
            "config/read",
            serde_json::json!({"includeLayers":false}),
            Some(&direct_env),
        )
        .unwrap();
        let inherited = super::agent_query(
            executable.as_os_str(),
            &[],
            &project,
            "config/read",
            serde_json::json!({"includeLayers":false}),
            Some(&env),
        )
        .unwrap();
        for key in [
            "model",
            "model_provider",
            "openai_base_url",
            "sandbox_mode",
            "model_reasoning_effort",
            "features",
            "mcp_servers",
        ] {
            assert_eq!(
                inherited["result"]["config"][key], direct_config["result"]["config"][key],
                "{key}"
            );
        }
        let direct_account = super::agent_query(
            executable.as_os_str(),
            &[],
            &project,
            "account/read",
            serde_json::json!({"refreshToken":false}),
            Some(&direct_env),
        )
        .unwrap();
        assert_eq!(direct_account["result"]["account"]["type"], "apiKey");
        assert_eq!(std::fs::read(source.join("config.toml")).unwrap(), original);
        assert_eq!(
            std::fs::read(source.join("auth.json")).unwrap(),
            b"desktop-auth-sentinel"
        );
        assert!(
            crate::provider_launch::existing_home(&root.join("private"), &launch)
                .unwrap()
                .starts_with(root.canonicalize().unwrap())
        );
        assert_eq!(
            Path::new(&env.vars["CODEX_HOME"]).file_name().unwrap(),
            env.home.as_ref().unwrap().file_name().unwrap()
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
