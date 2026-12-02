# GUI updater

Author: Jeff.Liu

YAM exposes **Updates** in the normal window. It shows the running version,
configuration status, a persisted automatic-check preference, and finite
check/download/cancel/install states. The locked Rust SDK is
`tauri-plugin-updater` **2.13.1**.

The current source configures the signed release feed in `tauri.conf.json`.
Activation validates `pubkey`, one to four
HTTPS `endpoints`, `requireSignedVersion=true`, and `allowDowngrades=false`.
Unknown keys, insecure URLs, credentials/fragments, oversized values, and
unsupported platform/package contexts refuse activation. With configuration
absent, the GUI exposes the unconfigured state and makes no SDK requests.

Automatic checks default enabled, but the exact versioned localStorage record
stores only one boolean. It is read before the once-only configured GUI startup
check. Opt-out and missing configuration make no SDK check. Malformed/unavailable
storage disables automatic checking with a fixed warning. Reopening settings or
React effect replay does not repeat startup checking. There is no owner timer,
automatic download or automatic installation.

The GUI controller admits one operation and keeps SDK candidates and artifact
bytes private. Status uses bounded versions/plain notes, finite reasons,
generations and observed progress, with no endpoint/key/signature/raw manifest,
headers, local paths or raw SDK error. Metadata and artifact redirects use an
HTTPS-only SDK client. Check and download acceptance deadlines are15s/120s;
downloads explicitly set the SDK Update timeout. At expiry or cancellation,
publication is fenced and the exact worker is aborted and joined. Cancelling
remains visible until join; synchronous signature work can delay that join.
GUI exit performs this cleanup before the detached background-client return.

Verification rejects declared or observed artifact sizes above 256 MiB. That
limit applies to accepted bytes. The SDK must verify both the artifact signature
and signed version before the app offers installation.

**Install** is an explicit action. The background owner admits it only when idle
and holds the existing exclusive update lock. On macOS, YAM prepares the `YAM.app`
bundle in a private sibling directory on the same volume. It checks the staged
bundle with `codesign` and verifies its identifier and requested version. The
filesystem exchanges both directory names atomically. If staging or validation
fails, the original bundle stays in place. If the exchange is unsupported,
YAM offers a manual update. A process interrupted during installation can leave
a staging directory next to the app.

Settings reopened while an older status RPC is pending retain at most one
500ms retry timer until a fresh status can be read;
RPCs stay single-flight, old replies remain fenced, and idle completion stops
polling. Closing/unmounting cancels UI retries without installing anything.

The current [optimization record](plans/2026-11-20-full-project-optimization.md)
records temporary-directory interruption checks and the remaining packaged
update acceptance. The earlier [SDK-only](evidence/yam-updater-sdk-t20/README.md)
and [unconfigured T20](evidence/yam-updater-t20/README.md) reports describe their
original source snapshots.
