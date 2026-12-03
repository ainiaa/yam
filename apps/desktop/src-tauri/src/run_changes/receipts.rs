// Author: Jeff.Liu. Capture only acknowledged native boundaries in a verified managed worktree.
use super::*;

pub(super) fn validate_storage(directory: &Path) -> Result<(), String> {
    let rounds = directory.join("receipts");
    if rounds
        .try_exists()
        .map_err(|_| "round_storage_unavailable")?
    {
        with_private_store(
            &rounds,
            false,
            None,
            || Ok(()),
            FrozenHistory::validate,
            |_| Ok(()),
        )?;
    }
    let failures = directory.join("capture-failures");
    if failures
        .try_exists()
        .map_err(|_| "round_storage_unavailable")?
    {
        with_private_store(
            &failures,
            false,
            None,
            || Ok(()),
            FailedCaptures::validate,
            |_| Ok(()),
        )?;
    }
    Ok(())
}

pub(super) fn forget_active(directory: &Path, ids: &[String]) -> Result<(), String> {
    {
        let mut turns = TURN_CAPTURES.lock().map_err(|_| "round_busy")?;
        turns
            .missed
            .retain(|start| start.directory != directory || !ids.contains(&start.session));
        turns
            .open
            .retain(|turn| turn.directory != directory || !ids.contains(&turn.session));
    }
    let mut stopped = STOPPED.lock().map_err(|_| "round_busy")?;
    stopped
        .samples
        .retain(|end| end.directory != directory || !ids.contains(&end.round.session));
    stopped
        .evicted
        .retain(|end| end.directory != directory || !ids.contains(&end.session));
    saturated_captures()
        .retain(|capture| capture.directory != directory || !ids.contains(&capture.session));
    Ok(())
}

pub(super) fn remove_sessions(directory: &Path, ids: &[String]) -> Result<(), String> {
    let rounds = directory.join("receipts");
    if rounds
        .try_exists()
        .map_err(|_| "round_storage_unavailable")?
    {
        with_private_store(
            &rounds,
            true,
            None,
            || Ok(()),
            FrozenHistory::validate,
            |archive| {
                archive.rounds.retain(|round| !ids.contains(&round.session));
                Ok(())
            },
        )?;
    }
    let failures = directory.join("capture-failures");
    if failures
        .try_exists()
        .map_err(|_| "round_storage_unavailable")?
    {
        with_private_store(
            &failures,
            true,
            None,
            || Ok(()),
            FailedCaptures::validate,
            |archive| {
                archive.0.retain(|(session, _, _)| !ids.contains(session));
                Ok(())
            },
        )?;
    }
    Ok(())
}

#[derive(serde::Serialize, serde::Deserialize)]
struct FrozenRound {
    session: String,
    receipt: String,
    report: Report,
    // Only changed, comparable text survives completion. Patches are computed on demand.
    texts: BTreeMap<String, (String, String)>,
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
struct FrozenHistory {
    rounds: std::collections::VecDeque<FrozenRound>,
}

impl FrozenHistory {
    fn validate(&self) -> Result<(), String> {
        if self.rounds.len() > 16
            || self.rounds.iter().any(|r| {
                !Path::new(&r.report.baseline.root).is_absolute()
                    || !r.report.baseline.id.starts_with("baseline-")
                    || r.report.baseline.files > MAX_FILES
                    || r.report.baseline.skipped > r.report.baseline.files
                    || r.report.rows.iter().any(|row| {
                        crate::project_files::relative(&row.path, false).is_err()
                            || r.texts.contains_key(&row.path) != row.has_text()
                    })
                    || r.report.rows.len() > MAX_FILES
                    || r.texts.len() > r.report.rows.len()
                    || r.report.patch.is_some()
                    || r.session.len() > 128
                    || r.receipt.len() > 512
            })
        {
            return Err("round_storage_unavailable".into());
        }
        Ok(())
    }

    fn insert(&mut self, round: FrozenRound) -> Result<(), String> {
        if self
            .rounds
            .iter()
            .any(|old| old.session == round.session && old.receipt == round.receipt)
        {
            return Ok(());
        }
        self.rounds.push_back(round);
        while self.rounds.len() > 16
            || serde_json::to_writer(SizeLimit(MAX_STORED_BYTES), &*self).is_err()
        {
            if self.rounds.len() == 1 {
                return Err("round_storage_full".into());
            }
            self.rounds.pop_front();
        }
        Ok(())
    }
}

struct SizeLimit(usize);
impl std::io::Write for SizeLimit {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0 = self
            .0
            .checked_sub(bytes.len())
            .ok_or(std::io::ErrorKind::FileTooLarge)?;
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, serde::Serialize, serde::Deserialize)]
enum CaptureFailure {
    TimedOut,
    SharedWorktree,
    ContextChanged,
    Busy,
    Capacity,
}

impl CaptureFailure {
    fn code(self) -> &'static str {
        match self {
            Self::TimedOut => "round_timeout",
            Self::SharedWorktree => "round_shared_worktree",
            Self::ContextChanged => "round_context_changed",
            Self::Busy => "round_busy",
            Self::Capacity => "round_capture_capacity",
        }
    }

    fn from_error(error: &str) -> Option<Self> {
        match error {
            "git_timeout" | "round_timeout" => Some(Self::TimedOut),
            "round_shared_worktree" => Some(Self::SharedWorktree),
            "round_context_changed" | "git_context_changed" | "worktree_identity_changed" => {
                Some(Self::ContextChanged)
            }
            "round_busy" | "git_busy" => Some(Self::Busy),
            "round_capture_capacity" => Some(Self::Capacity),
            _ => None,
        }
    }
}

#[derive(Default, serde::Serialize, serde::Deserialize)]
struct FailedCaptures(std::collections::VecDeque<(String, String, CaptureFailure)>);

impl FailedCaptures {
    fn validate(&self) -> Result<(), String> {
        if self.0.len() > 128
            || self
                .0
                .iter()
                .any(|(session, receipt, _)| session.len() > 128 || receipt.len() > 512)
        {
            return Err("round_storage_unavailable".into());
        }
        Ok(())
    }
}

fn record_failed_capture(
    directory: &Path,
    session: &str,
    receipt: &str,
    reason: CaptureFailure,
) -> Result<(), String> {
    if session.len() > 128 || receipt.len() > 512 {
        return Err("round_storage_unavailable".into());
    }
    with_private_store(
        &directory.join("capture-failures"),
        true,
        None,
        || Ok(()),
        FailedCaptures::validate,
        |archive| {
            archive.0.retain(|(s, r, _)| s != session || r != receipt);
            archive
                .0
                .push_back((session.into(), receipt.into(), reason));
            if archive.0.len() > 128 {
                archive.0.pop_front();
            }
            Ok(())
        },
    )
}

fn failed_capture(directory: &Path, session: &str, receipt: &str) -> Option<CaptureFailure> {
    let path = directory.join("capture-failures");
    if !path.is_dir() {
        return None;
    }
    with_private_store(
        &path,
        false,
        Some(Instant::now() + Duration::from_secs(2)),
        || Ok(()),
        FailedCaptures::validate,
        |archive| {
            Ok(archive
                .0
                .iter()
                .find_map(|(s, r, reason)| (s == session && r == receipt).then_some(*reason)))
        },
    )
    .ok()
    .flatten()
}

pub(crate) fn read_frozen(
    directory: &Path,
    session: &str,
    receipt: &str,
    selected: Option<&str>,
) -> Result<Report, String> {
    read_frozen_snapshot(directory, session, receipt, selected).map_err(|error| {
        if error == "round_receipt_unavailable" {
            if let Some(reason) = failed_capture(directory, session, receipt) {
                return reason.code().into();
            }
            if saturated_receipt(directory, session, receipt) {
                return CaptureFailure::Busy.code().into();
            }
        }
        error
    })
}

fn read_frozen_snapshot(
    directory: &Path,
    session: &str,
    receipt: &str,
    selected: Option<&str>,
) -> Result<Report, String> {
    if !directory
        .try_exists()
        .map_err(|_| "round_storage_unavailable")?
    {
        return Err("round_receipt_unavailable".into());
    }
    crate::background::private_root(directory)?;
    let rounds = directory.join("receipts");
    if !rounds.is_dir() {
        return Err("round_receipt_unavailable".into());
    }
    let (mut report, texts) = with_private_store(
        &rounds,
        false,
        Some(Instant::now() + Duration::from_secs(2)),
        || Ok(()),
        FrozenHistory::validate,
        |archive| {
            let round = archive
                .rounds
                .iter()
                .find(|r| r.session == session && r.receipt == receipt)
                .ok_or("round_receipt_unavailable")?;
            let texts = selected
                .map(|path| {
                    round
                        .texts
                        .get(path)
                        .cloned()
                        .ok_or("round_comparison_unavailable")
                })
                .transpose()?;
            Ok((round.report.clone(), texts))
        },
    )?;
    if let (Some(path), Some((before, after))) = (selected, texts) {
        report.patch = Some(Patch {
            path: path.into(),
            text: diff_text(&before, &after)?,
        });
    }
    Ok(report)
}

// The hook may acknowledge an event within one second. Keep capture optional and give
// late samples no authority to describe a boundary that has already been acknowledged.
const CAPTURE_WAIT: Duration = Duration::from_millis(150);

#[cfg(all(test, unix))]
std::thread_local! {
    static FIXTURE_CAPTURE_WAIT: std::cell::Cell<Option<Duration>> = const { std::cell::Cell::new(None) };
}

#[cfg(all(test, unix))]
pub(crate) fn with_receipt_fixture_budget<T>(observe: impl FnOnce(Instant) -> T) -> T {
    struct Restore(Option<Duration>);
    impl Drop for Restore {
        fn drop(&mut self) {
            FIXTURE_CAPTURE_WAIT.set(self.0);
        }
    }
    let wait = Duration::from_secs(5);
    let _restore = Restore(FIXTURE_CAPTURE_WAIT.replace(Some(wait)));
    observe(Instant::now() + wait)
}

fn capture_deadline(now: Instant, sender_deadline: Option<Instant>, wait: Duration) -> Instant {
    let owner_deadline = now + wait;
    owner_deadline.min(sender_deadline.unwrap_or(owner_deadline))
}

#[cfg(unix)]
fn capture_turn(
    root: &Path,
    extra: &BTreeSet<String>,
    deadline: Instant,
) -> Result<Snapshot, String> {
    // This capture only needs the index names and untracked names. No checkout, content
    // conversion, diff driver or repository hooks take part in reading the file bytes.
    let git = crate::find_executable("git").ok_or("git_missing")?;
    let git = crate::git_context::fixed_git(&git, root)?;
    let env = crate::git_context::config_environment()?;
    let mut budget = crate::git_context::Budget {
        deadline,
        remaining: 2 * 1024 * 1024,
    };
    let inventory = || {
        let output = crate::git_context::git_command(
            &git,
            root,
            &env,
            &mut budget,
            &[
                "ls-files",
                "-t",
                "-z",
                "--cached",
                "--others",
                "--exclude-standard",
            ],
        )?;
        if !output.status.success() {
            return Err("git_query_failed".into());
        }
        let list = std::str::from_utf8(&output.stdout).map_err(|_| "round_unavailable")?;
        let mut tracked = Vec::new();
        let mut untracked = Vec::new();
        for entry in list.split_terminator('\0') {
            let (tag, path) = entry.split_once(' ').ok_or("git_query_failed")?;
            let paths = match tag {
                "?" => &mut untracked,
                "H" | "S" | "M" => &mut tracked,
                _ => return Err("git_query_failed".into()),
            };
            if paths.len() == MAX_FILES {
                return Err("round_limit".into());
            }
            paths.push(path.to_owned());
        }
        Ok(crate::git_context::TrackedInventory {
            root: root.to_owned(),
            tracked,
            untracked,
        })
    };
    let directory = crate::file_preview::open_root(root)?;
    let cancelled = std::sync::atomic::AtomicBool::new(false);
    let read = |name: &str, eligible: bool| {
        let relative = crate::project_files::relative(name, false)?;
        if !eligible {
            // A path from the start may now be ignored. Only determine whether it disappeared.
            return Ok(
                match crate::file_preview::open_beneath_optional(&directory, relative) {
                    Ok(None) => Content::Missing,
                    _ => Content::Unavailable,
                },
            );
        }
        match crate::file_preview::read_beneath_bytes(
            &directory,
            relative,
            &cancelled,
            || {},
            crate::project_files::LIMIT,
        ) {
            Ok(Some(bytes)) if !bytes.contains(&0) => Ok(String::from_utf8(bytes)
                .map(Content::Text)
                .unwrap_or(Content::Unavailable)),
            Ok(None) => Ok(Content::Missing),
            Err("file_changed") => Err("round_capture_changed".into()),
            _ => Ok(Content::Unavailable),
        }
    };
    collect_with(
        root,
        extra,
        || {},
        deadline,
        CaptureScope::WorkingTree,
        read,
        inventory,
    )
}

#[cfg(not(unix))]
fn capture_turn(
    _root: &Path,
    _extra: &BTreeSet<String>,
    _deadline: Instant,
) -> Result<Snapshot, String> {
    Err("file_platform_unavailable".into())
}

// The ring outlives short-lived and archived sessions. A missing path or a lost range of
// starts is deliberately ambiguous. All writes and boundary approvals use the history lock.
type SessionStarts = (u64, std::collections::VecDeque<(String, Option<PathBuf>)>);
static SESSION_STARTS: std::sync::Mutex<SessionStarts> =
    std::sync::Mutex::new((0, std::collections::VecDeque::new()));

struct LaunchDirectory {
    owner: String,
    session: String,
    cwd: Option<PathBuf>,
    stamp: Option<(u64, u64)>,
}

// Keep active process directories independently of the recent-start ring. Re-resolving a
// launch symlink after it was replaced does not identify the process's working directory.
static LAUNCH_DIRS: std::sync::Mutex<Vec<LaunchDirectory>> = std::sync::Mutex::new(Vec::new());

pub(crate) fn note_session_start(
    owner: &str,
    summary: &crate::SessionSummary,
    records: &[crate::SessionRecord],
) {
    let cwd = Path::new(&summary.cwd).canonicalize().ok();
    let stamp = cwd.as_deref().and_then(|path| root_stamp(path).ok());
    let live: std::collections::HashSet<_> = records
        .iter()
        .filter(|record| matches!(record.status.as_str(), "starting" | "running"))
        .map(|record| record.summary.session_id.as_str())
        .collect();
    let mut active = LAUNCH_DIRS
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    active.retain(|launch| {
        launch.owner != owner
            || (launch.session != summary.session_id && live.contains(launch.session.as_str()))
    });
    if active.len() >= 512 {
        active.remove(0);
    }
    active.push(LaunchDirectory {
        owner: owner.into(),
        session: summary.session_id.clone(),
        cwd: cwd.clone(),
        stamp,
    });
    drop(active);
    let mut starts = SESSION_STARTS
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    starts.0 = starts.0.saturating_add(1);
    starts.1.push_back((owner.into(), cwd));
    if starts.1.len() > 128 {
        starts.1.pop_front();
    }
}

fn exclusive_directory(
    owner: &str,
    session: &str,
    cwd: &Path,
    root: &Path,
    peers: &[String],
) -> Result<(), CaptureFailure> {
    let stamp = root_stamp(cwd).map_err(|_| CaptureFailure::ContextChanged)?;
    let active = LAUNCH_DIRS
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let directory = |id: &str| active.iter().find(|l| l.owner == owner && l.session == id);
    if !directory(session).is_some_and(|l| l.cwd.as_deref() == Some(cwd) && l.stamp == Some(stamp))
    {
        return Err(CaptureFailure::ContextChanged);
    }
    peers
        .iter()
        .all(|id| {
            directory(id)
                .and_then(|l| l.cwd.as_deref())
                .is_some_and(|path| !path.starts_with(root))
        })
        .then_some(())
        .ok_or(CaptureFailure::SharedWorktree)
}

pub(crate) fn starts_checkpoint() -> u64 {
    SESSION_STARTS
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .0
}

fn overlapped(owner: &str, root: &Path, since: u64) -> bool {
    let starts = SESSION_STARTS
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let count = starts.0.saturating_sub(since);
    count > starts.1.len() as u64
        || starts
            .1
            .iter()
            .rev()
            .take(count as usize)
            .any(|(instance, cwd)| {
                instance == owner && cwd.as_ref().is_none_or(|path| path.starts_with(root))
            })
}

struct MissedStart {
    directory: PathBuf,
    session: String,
    identity: String,
    reason: CaptureFailure,
}
struct TurnCaptures {
    open: Vec<OpenTurn>,
    missed: std::collections::VecDeque<MissedStart>,
}

impl TurnCaptures {
    fn remember_failure(&mut self, missed: MissedStart) {
        self.missed.push_back(missed);
        if self.missed.len() > 128 {
            self.missed.pop_front();
        }
    }
}

static TURN_CAPTURES: std::sync::Mutex<TurnCaptures> = std::sync::Mutex::new(TurnCaptures {
    open: Vec::new(),
    missed: std::collections::VecDeque::new(),
});

struct SaturatedCapture {
    directory: PathBuf,
    session: String,
    identity: String,
    receipt: Option<String>,
}
const SATURATED_CAPTURE_LIMIT: usize = 128;

// Worker rejection cannot wait for a history write or the expired capture deadline.
fn saturated_captures(
) -> std::sync::MutexGuard<'static, std::collections::VecDeque<SaturatedCapture>> {
    static REJECTED: std::sync::Mutex<std::collections::VecDeque<SaturatedCapture>> =
        std::sync::Mutex::new(std::collections::VecDeque::new());
    REJECTED.lock().unwrap_or_else(|error| error.into_inner())
}

pub(super) fn saturated_receipt(directory: &Path, session: &str, receipt: &str) -> bool {
    saturated_captures().iter().any(|capture| {
        capture.directory == directory
            && capture.session == session
            && capture.receipt.as_deref() == Some(receipt)
    })
}

fn retain_capture_failure(
    records: &std::sync::Mutex<Vec<crate::SessionRecord>>,
    directory: &Path,
    session: &str,
    identity: &str,
    receipt: Option<&str>,
    reason: CaptureFailure,
) {
    // Deletion takes the same history lock before pruning capture files. Release it
    // between attempts so a concurrent reader cannot delay deletion or drop the reason.
    let deadline = Instant::now() + Duration::from_millis(200);
    while Instant::now() < deadline {
        if let Ok(records) = records.try_lock() {
            if !records
                .iter()
                .any(|record| record.summary.session_id == session)
            {
                return;
            }
            if let Some(receipt) = receipt {
                match record_failed_capture(directory, session, receipt, reason) {
                    Err(error) if error == "round_busy" => {}
                    _ => return,
                }
            } else {
                match TURN_CAPTURES.try_lock() {
                    Ok(mut turns) => {
                        turns.remember_failure(MissedStart {
                            directory: directory.to_owned(),
                            session: session.to_owned(),
                            identity: identity.to_owned(),
                            reason,
                        });
                        return;
                    }
                    Err(std::sync::TryLockError::WouldBlock) => {}
                    Err(std::sync::TryLockError::Poisoned(_)) => return,
                }
            }
        }
        std::thread::sleep(
            deadline
                .saturating_duration_since(Instant::now())
                .min(Duration::from_millis(2)),
        );
    }
}

fn managed_context_error(error: String) -> String {
    if error == "worktree_not_ready" {
        return "round_context_changed".into();
    }
    error
}

struct OpenTurn {
    started: u64,
    directory: PathBuf,
    owner: String,
    session: String,
    identity: String,
    attempt: String,
    baseline: Baseline,
}

pub(crate) enum Boundary {
    Start,
    Stop(String),
    Complete(String),
    ConfirmStop(String),
}

struct StoppedTurn {
    directory: PathBuf,
    owner: String,
    identity: String,
    root: PathBuf,
    started: u64,
    round: FrozenRound,
    bytes: usize,
}

struct EvictedStop {
    directory: PathBuf,
    owner: String,
    session: String,
    identity: String,
    receipt: String,
}

struct StoppedCaptures {
    samples: Vec<StoppedTurn>,
    evicted: std::collections::VecDeque<EvictedStop>,
}

static STOPPED: std::sync::Mutex<StoppedCaptures> = std::sync::Mutex::new(StoppedCaptures {
    samples: Vec::new(),
    evicted: std::collections::VecDeque::new(),
});

pub(crate) fn discard_stopped(owner: &str, session: &str, identity: &str) {
    if let Ok(mut stopped) = STOPPED.lock() {
        stopped.samples.retain(|end| {
            end.owner != owner || end.round.session != session || end.identity != identity
        });
        stopped
            .evicted
            .retain(|end| end.owner != owner || end.session != session || end.identity != identity);
    }
}

pub(crate) struct Observation {
    pub cwd: PathBuf,
    pub identity: String,
    pub boundary: Boundary,
    pub checkpoint: u64,
    pub sender_deadline: Option<Instant>,
}

pub(crate) fn observe_boundary(
    history: &crate::HistoryStore,
    session: &str,
    event: Observation,
    peer_sessions: Vec<String>,
) {
    static WORKERS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    observe_boundary_with_workers(history, session, event, peer_sessions, &WORKERS);
}

fn observe_boundary_with_workers(
    history: &crate::HistoryStore,
    session: &str,
    event: Observation,
    peer_sessions: Vec<String>,
    workers: &'static std::sync::atomic::AtomicUsize,
) {
    let Observation {
        cwd,
        identity,
        boundary,
        checkpoint,
        sender_deadline,
    } = event;
    use std::sync::atomic::{AtomicUsize, Ordering};
    struct Release(&'static AtomicUsize);
    impl Drop for Release {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::Release);
        }
    }
    let Some(private) = history.root.parent() else {
        return;
    };
    if !private.join("worktrees.json").is_file() {
        return;
    }
    let directory = history.root.join("run-baselines");
    let wait = CAPTURE_WAIT;
    #[cfg(all(test, unix))]
    let wait = FIXTURE_CAPTURE_WAIT.get().unwrap_or(wait);
    let deadline = capture_deadline(Instant::now(), sender_deadline, wait);
    let stop = matches!(boundary, Boundary::Stop(_));
    let confirm_stop = matches!(boundary, Boundary::ConfirmStop(_));
    let receipt = match boundary {
        Boundary::Start => None,
        Boundary::Stop(id) | Boundary::Complete(id) | Boundary::ConfirmStop(id) => Some(id),
    };
    let same_turn = |capture: &SaturatedCapture| {
        capture.directory == directory && capture.session == session && capture.identity == identity
    };
    if let Some(receipt) = &receipt {
        let mut rejected = saturated_captures();
        if let Some(start) = rejected
            .iter_mut()
            .find(|capture| same_turn(capture) && capture.receipt.is_none())
        {
            // Promote the marker without dropping it while the history store is busy.
            start.receipt = Some(receipt.clone());
            return;
        }
    }
    if workers
        .fetch_update(Ordering::AcqRel, Ordering::Acquire, |count| {
            (count < 4).then_some(count + 1)
        })
        .is_err()
    {
        let mut rejected = saturated_captures();
        if !rejected
            .iter()
            .any(|capture| same_turn(capture) && capture.receipt == receipt)
        {
            if rejected.len() >= SATURATED_CAPTURE_LIMIT {
                rejected.pop_front();
            }
            rejected.push_back(SaturatedCapture {
                directory,
                session: session.into(),
                identity,
                receipt,
            });
        }
        return;
    }
    let guard = Release(workers);
    let private = private.to_owned();
    let session = session.to_owned();
    let owner = history.instance.clone();
    let (sender, receiver) = std::sync::mpsc::sync_channel(0);
    let (approve, approval) = std::sync::mpsc::channel::<Result<(), CaptureFailure>>();
    let confirm = move |root: &Path, started: u64| -> Result<(), String> {
        sender
            .send((root.to_owned(), started))
            .map_err(|_| "round_timeout")?;
        approval
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .map_err(|_| "round_timeout")?
            .map_err(|reason| reason.code().into())
    };
    let expected_session = session.clone();
    let expected_identity = identity.clone();
    let expected_receipt = receipt.clone();
    let failure_records = history.records.clone();
    let failure_directory = directory.clone();
    let failure_session = session.clone();
    let failure_identity = identity.clone();
    let failure_receipt = receipt.clone();
    let work = move || {
        if confirm_stop {
            let sample = {
                let mut stopped = STOPPED.lock().map_err(|_| "round_busy")?;
                if let Some(index) = stopped.samples.iter().position(|s| {
                    s.owner == owner
                        && s.identity == identity
                        && s.round.session == session
                        && Some(&s.round.receipt) == receipt.as_ref()
                }) {
                    stopped.samples.remove(index)
                } else if stopped.evicted.iter().any(|s| {
                    s.owner == owner
                        && s.identity == identity
                        && s.session == session
                        && Some(&s.receipt) == receipt.as_ref()
                }) {
                    return Err(CaptureFailure::Capacity.code().into());
                } else {
                    return Ok(());
                }
            };
            return with_private_store(
                &directory.join("receipts"),
                true,
                Some(deadline),
                || confirm(&sample.root, sample.started),
                FrozenHistory::validate,
                |archive| archive.insert(sample.round),
            );
        }
        let previous = {
            let mut turns = TURN_CAPTURES.lock().map_err(|_| "round_busy")?;
            let position = turns.open.iter().position(|o| {
                o.owner == owner
                    && o.session == session
                    && (receipt.is_none() || o.identity == identity)
            });
            let previous = position.map(|index| turns.open.remove(index));
            if receipt.is_some() && previous.is_none() {
                if let Some(index) = turns.missed.iter().position(|start| {
                    start.directory == directory
                        && start.session == session
                        && start.identity == identity
                }) {
                    return Err(turns
                        .missed
                        .remove(index)
                        .expect("known index")
                        .reason
                        .code()
                        .into());
                }
                return Ok(());
            }
            previous
        };
        let cwd = cwd.canonicalize().map_err(|_| "round_context_changed")?;
        let started = previous
            .as_ref()
            .filter(|_| receipt.is_some())
            .map_or(checkpoint, |o| o.started);
        let (root, attempt) = crate::worktree_manager::round_root(&private, &cwd, deadline)
            .map_err(|error| {
                if previous.is_some() && receipt.is_some() {
                    managed_context_error(error)
                } else {
                    error
                }
            })?;
        // Leave a peer's existing baseline in place. Its own completion checks
        // peers and the start checkpoint before publishing a frozen comparison.
        exclusive_directory(&owner, &session, &cwd, &root, &peer_sessions)
            .map_err(|reason| reason.code())?;
        let checked = || -> Result<(), String> {
            if crate::worktree_manager::round_root(&private, &cwd, deadline)
                .map_err(managed_context_error)?
                != (root.clone(), attempt.clone())
            {
                return Err("round_context_changed".into());
            }
            Ok(())
        };
        if let Some(receipt) = receipt {
            let before = previous.ok_or("round_receipt_unavailable")?;
            if before.attempt != attempt {
                return Err("round_context_changed".into());
            }
            let after = capture_turn(
                &cwd,
                &before.baseline.snapshot.files.keys().cloned().collect(),
                deadline,
            )?;
            if before.baseline.snapshot.root != cwd || before.baseline.snapshot.stamp != after.stamp
            {
                return Err("round_context_changed".into());
            }
            let report =
                snapshot_report(&before.baseline, &after, None, CaptureScope::WorkingTree)?;
            let mut prior = before.baseline.snapshot.files;
            let mut current = after.files;
            let mut texts = BTreeMap::new();
            for row in &report.rows {
                if row.has_text() {
                    let text = |files: &mut BTreeMap<String, Content>| match files.remove(&row.path)
                    {
                        Some(Content::Text(value)) => value,
                        _ => String::new(),
                    };
                    texts.insert(row.path.clone(), (text(&mut prior), text(&mut current)));
                }
            }
            // The exact bytes are frozen before the native caller can advance. Private storage
            // uses the same nonblocking lock as deletion and readers.
            let frozen = FrozenRound {
                session,
                receipt,
                report,
                texts,
            };
            crate::background::private_root(&directory)?;
            checked()?;
            if stop {
                let bytes = before.baseline.snapshot.bytes + after.bytes;
                let mut stopped = STOPPED.lock().map_err(|_| "round_busy")?;
                confirm(&root, started)?;
                while !stopped.samples.is_empty()
                    && (stopped.samples.len() >= 4
                        || stopped.samples.iter().map(|s| s.bytes).sum::<usize>() + bytes
                            > MAX_STORED_BYTES)
                {
                    let oldest = stopped.samples.remove(0);
                    stopped.evicted.push_back(EvictedStop {
                        directory: oldest.directory,
                        owner: oldest.owner,
                        identity: oldest.identity,
                        session: oldest.round.session,
                        receipt: oldest.round.receipt,
                    });
                    if stopped.evicted.len() > 128 {
                        stopped.evicted.pop_front();
                    }
                }
                stopped.samples.push(StoppedTurn {
                    directory,
                    owner,
                    identity,
                    root,
                    started,
                    round: frozen,
                    bytes,
                });
                return Ok(());
            }
            with_private_store(
                &directory.join("receipts"),
                true,
                Some(deadline),
                || confirm(&root, started),
                FrozenHistory::validate,
                |archive| archive.insert(frozen),
            )?;
        } else {
            let snapshot = capture_turn(&cwd, &BTreeSet::new(), deadline)?;
            checked()?;
            let mut turns = TURN_CAPTURES.lock().map_err(|_| "round_busy")?;
            confirm(&root, started)?;
            while turns.open.len() >= 4
                || turns
                    .open
                    .iter()
                    .map(|o| o.baseline.snapshot.bytes)
                    .sum::<usize>()
                    + snapshot.bytes
                    > MAX_STORED_BYTES
            {
                let oldest = turns.open.remove(0);
                turns.remember_failure(MissedStart {
                    directory: oldest.directory,
                    session: oldest.session,
                    identity: oldest.identity,
                    reason: CaptureFailure::Capacity,
                });
            }
            let info = BaselineInfo {
                id: format!("baseline-{}", crate::next_session_id()),
                root: cwd.to_string_lossy().into_owned(),
                captured_at: crate::unix_timestamp(),
                files: snapshot.files.len(),
                skipped: snapshot
                    .files
                    .values()
                    .filter(|v| matches!(v, Content::Unavailable))
                    .count(),
            };
            turns.open.push(OpenTurn {
                started,
                directory,
                owner,
                session,
                identity,
                attempt,
                baseline: Baseline { info, snapshot },
            });
        }
        Ok::<(), String>(())
    };
    let (done, finished) = std::sync::mpsc::channel();
    if std::thread::Builder::new()
        .name("yam-round-capture".into())
        .spawn(move || {
            let _guard = guard;
            let outcome = work();
            #[cfg(test)]
            if let Err(reason) = &outcome {
                eprintln!("round capture skipped: {reason}");
            }
            if let Some(reason) = outcome
                .err()
                .as_deref()
                .and_then(CaptureFailure::from_error)
            {
                retain_capture_failure(
                    &failure_records,
                    &failure_directory,
                    &failure_session,
                    &failure_identity,
                    failure_receipt.as_deref(),
                    reason,
                );
            }
            let _ = done.send(());
        })
        .is_err()
    {
        return;
    }
    if let Ok((root, since)) =
        receiver.recv_timeout(deadline.saturating_duration_since(Instant::now()))
    {
        // Deletion takes the history lock first. A nonblocking check while the writer owns
        // the private store lock rules out republishing bytes after their session was deleted.
        let current = loop {
            if Instant::now() >= deadline {
                break Err(CaptureFailure::TimedOut);
            }
            let records = match history.records.try_lock() {
                Ok(records) => records,
                Err(std::sync::TryLockError::WouldBlock) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(1));
                    continue;
                }
                Err(_) => break Err(CaptureFailure::Busy),
            };
            let shared = records.iter().any(|r| {
                r.summary.session_id != expected_session
                    && r.summary.ssh.is_none()
                    && matches!(r.status.as_str(), "starting" | "running")
                    && Path::new(&r.summary.cwd).starts_with(&root)
            });
            if !confirm_stop && (shared || overlapped(&history.instance, &root, since)) {
                break Err(CaptureFailure::SharedWorktree);
            }
            let matches = records.iter().any(|row| {
                let agent = &row.agent;
                if row.summary.session_id != expected_session {
                    return false;
                }
                let same_turn = |turn: &str| {
                    agent.agent_session_id.as_ref().is_some_and(|native| {
                        format!("{}:{native}:{turn}", agent.generation) == expected_identity
                    })
                };
                if confirm_stop {
                    // Native Stop already froze the bytes. A later notification can confirm
                    // that exact sample even if the user has started another turn.
                    return agent.inbox.iter().any(|r| {
                        Some(&r.id) == expected_receipt.as_ref()
                            && r.kind == "response_finished"
                            && same_turn(&r.turn_id)
                    });
                }
                agent.turn_id.as_deref().is_some_and(same_turn)
                    && expected_receipt.as_ref().map_or_else(
                        || agent.phase == "working",
                        |id| {
                            stop && matches!(agent.phase.as_str(), "unknown" | "response_finished")
                                || agent.inbox.iter().any(|r| &r.id == id)
                        },
                    )
            });
            break matches.then_some(()).ok_or(CaptureFailure::ContextChanged);
        };
        let _ = approve.send(current);
    }
    let _ = finished.recv_timeout(deadline.saturating_duration_since(Instant::now()));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_deadline_caps_the_owner_wait_and_honors_shorter_sender_deadlines() {
        let now = Instant::now();
        let owner_limit = now + Duration::from_millis(150);
        let sender_limit = now + Duration::from_millis(40);
        let expired = now - Duration::from_millis(1);
        assert_eq!(capture_deadline(now, None, CAPTURE_WAIT), owner_limit);
        assert_eq!(
            capture_deadline(now, Some(now + Duration::from_millis(280)), CAPTURE_WAIT),
            owner_limit
        );
        assert_eq!(
            capture_deadline(now, Some(sender_limit), CAPTURE_WAIT),
            sender_limit
        );
        assert_eq!(capture_deadline(now, Some(expired), CAPTURE_WAIT), expired);
    }

    #[test]
    #[cfg(unix)]
    fn receipt_fixture_budget_is_restored_after_a_panic() {
        let result = std::panic::catch_unwind(|| {
            with_receipt_fixture_budget(|_| {
                assert_eq!(FIXTURE_CAPTURE_WAIT.get(), Some(Duration::from_secs(5)));
                panic!("fixture terminated");
            });
        });
        assert!(result.is_err());
        assert_eq!(FIXTURE_CAPTURE_WAIT.get(), None);
    }

    #[test]
    fn saturated_round_workers_keep_start_completion_and_confirmation_diagnostics() {
        use std::sync::atomic::AtomicUsize;
        static SATURATED: AtomicUsize = AtomicUsize::new(4);
        static AVAILABLE: AtomicUsize = AtomicUsize::new(0);
        let directory = std::env::temp_dir().join(crate::next_session_id());
        let history = crate::HistoryStore::open(directory.join("sessions")).unwrap();
        let id = "s-saturated";
        history
            .start(&crate::SessionSummary {
                session_id: id.into(),
                cwd: directory.to_string_lossy().into_owned(),
                command: None,
                ssh: None,
                launch: None,
                status: "running".into(),
            })
            .unwrap();
        std::fs::write(directory.join("worktrees.json"), "fixture").unwrap();
        let observe = |identity: &str, boundary, workers| {
            observe_boundary_with_workers(
                &history,
                id,
                Observation {
                    cwd: directory.clone(),
                    identity: identity.into(),
                    boundary,
                    checkpoint: 0,
                    sender_deadline: None,
                },
                vec![],
                workers,
            )
        };
        let baselines = history.root.join("run-baselines");
        let mut records = history.records.lock().unwrap();
        records[0]
            .agent
            .inbox
            .push(crate::agent_events::AgentReceipt {
                id: "completion".into(),
                turn_id: "turn".into(),
                revision: 1,
                arrival_revision: 1,
                kind: "response_finished".into(),
                permission_key: None,
                delivery: "pending".into(),
                read: false,
                error: None,
            });
        observe("first", Boundary::Start, &SATURATED);
        observe(
            "second",
            Boundary::Complete("completion".into()),
            &SATURATED,
        );
        observe(
            "third",
            Boundary::ConfirmStop("confirmation".into()),
            &SATURATED,
        );
        observe("fifth", Boundary::Start, &SATURATED);
        observe(
            "first",
            Boundary::Complete("after-start".into()),
            &AVAILABLE,
        );
        observe(
            "fifth",
            Boundary::ConfirmStop("after-start-confirm".into()),
            &AVAILABLE,
        );
        assert!(saturated_receipt(&baselines, id, "after-start"));
        assert!(saturated_receipt(&baselines, id, "after-start-confirm"));
        for _ in 0..128 {
            observe(
                "fourth",
                Boundary::Stop("duplicate-stop".into()),
                &SATURATED,
            );
        }
        drop(records);
        for receipt in [
            "after-start",
            "after-start-confirm",
            "completion",
            "confirmation",
        ] {
            assert_eq!(
                read_frozen(&baselines, id, receipt, None).err().as_deref(),
                Some("round_busy"),
                "{receipt}"
            );
        }
        assert!(super::super::receipt_capture_busy(
            &history,
            id,
            "completion"
        ));
        assert!(!super::super::receipt_capture_busy(
            &history,
            id,
            "confirmation"
        ));
        assert_eq!(
            read_frozen(&baselines, id, "unknown", None)
                .err()
                .as_deref(),
            Some("round_receipt_unavailable")
        );
        forget_active(&baselines, &[id.into()]).unwrap();
        assert!(!super::super::receipt_capture_busy(
            &history,
            id,
            "completion"
        ));
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn a_busy_capture_failure_archive_retries_without_dropping_the_reason() {
        let directory = std::env::temp_dir().join(crate::next_session_id());
        let history = crate::HistoryStore::open(directory.join("history")).unwrap();
        history
            .start(&crate::SessionSummary {
                session_id: "s-example".into(),
                cwd: directory.to_string_lossy().into_owned(),
                command: Some("fixture".into()),
                ssh: None,
                launch: None,
                status: "running".into(),
            })
            .unwrap();
        let baselines = directory.join("baselines");
        let lock =
            crate::background::OwnerLock::acquire(&baselines.join("capture-failures")).unwrap();
        std::thread::scope(|thread| {
            let writer = thread.spawn(|| {
                retain_capture_failure(
                    &history.records,
                    &baselines,
                    "s-example",
                    "attempt",
                    Some("receipt"),
                    CaptureFailure::TimedOut,
                );
            });
            std::thread::sleep(Duration::from_millis(35));
            drop(lock);
            writer.join().unwrap();
        });
        assert_eq!(
            read_frozen(&baselines, "s-example", "receipt", None)
                .err()
                .as_deref(),
            Some("round_timeout")
        );
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn managed_capture_failure_reports_identity_changes() {
        assert_eq!(
            CaptureFailure::from_error("worktree_identity_changed").map(CaptureFailure::code),
            Some("round_context_changed")
        );
    }

    #[test]
    fn deleted_sessions_cannot_receive_late_capture_diagnostics() {
        let directory = std::env::temp_dir().join(crate::next_session_id());
        let records = std::sync::Mutex::new(Vec::new());
        retain_capture_failure(
            &records,
            &directory,
            "s-123",
            "attempt",
            Some("receipt"),
            CaptureFailure::TimedOut,
        );
        assert!(!directory.exists());
    }

    #[test]
    fn frozen_change_failure_is_scoped_to_its_receipt_and_removed_with_history() {
        let directory = std::env::temp_dir().join(crate::next_session_id());
        record_failed_capture(&directory, "s-123", "first", CaptureFailure::TimedOut).unwrap();
        record_failed_capture(
            &directory,
            "s-123",
            "second",
            CaptureFailure::SharedWorktree,
        )
        .unwrap();
        assert_eq!(
            read_frozen(&directory, "s-123", "first", None)
                .err()
                .as_deref(),
            Some("round_timeout")
        );
        assert_eq!(
            read_frozen(&directory, "s-123", "second", None)
                .err()
                .as_deref(),
            Some("round_shared_worktree")
        );
        assert_eq!(
            read_frozen(&directory, "s-other", "second", None)
                .err()
                .as_deref(),
            Some("round_receipt_unavailable")
        );
        remove_sessions(&directory, &["s-123".to_owned()]).unwrap();
        assert_eq!(
            read_frozen(&directory, "s-123", "first", None)
                .err()
                .as_deref(),
            Some("round_receipt_unavailable")
        );
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn run_changes_frozen_archive_rejects_unsafe_names_and_evicts_oldest_receipts() {
        let round = |index| FrozenRound {
            session: "s-123".into(),
            receipt: format!("receipt-{index}"),
            report: Report {
                baseline: BaselineInfo {
                    id: "baseline-1".into(),
                    root: "/repo".into(),
                    captured_at: 1,
                    files: 1,
                    skipped: 0,
                },
                rows: vec![Row {
                    path: "src/a.txt".into(),
                    kind: "modified".into(),
                }],
                skipped: 0,
                patch: None,
            },
            texts: BTreeMap::from([("src/a.txt".into(), ("old".into(), "new".into()))]),
        };
        let mut archive = FrozenHistory::default();
        for index in 0..18 {
            archive.insert(round(index)).unwrap();
        }
        archive.insert(round(15)).unwrap();
        assert_eq!(archive.rounds.len(), 16);
        assert_eq!(archive.rounds.front().unwrap().receipt, "receipt-2");
        archive.validate().unwrap();
        // Older frozen rounds kept untracked names without retaining their text.
        let old = archive.rounds.front_mut().unwrap();
        old.report.rows.push(Row {
            path: "legacy.txt".into(),
            kind: "untracked".into(),
        });
        let restored: FrozenHistory =
            serde_json::from_slice(&serde_json::to_vec(&archive).unwrap()).unwrap();
        restored.validate().unwrap();
        assert!(!restored
            .rounds
            .front()
            .unwrap()
            .texts
            .contains_key("legacy.txt"));
        archive.rounds.back_mut().unwrap().report.rows[0].path = "../escape".into();
        assert!(archive.validate().is_err());
    }
}
