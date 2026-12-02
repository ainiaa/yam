// Author: Jeff.Liu. Validate a staged macOS bundle before exchanging it with the live app.
#[cfg(target_os = "macos")]
use std::path::{Component, Path};

#[cfg(target_os = "macos")]
fn command(program: &str, args: &[&str]) -> Result<std::process::Output, &'static str> {
    let mut budget = crate::git_context::Budget {
        deadline: std::time::Instant::now() + std::time::Duration::from_secs(90),
        remaining: 64 * 1024,
    };
    let output = budget
        .run_env(Path::new(program), args, Path::new("/"), &[])
        .map_err(|_| "operation_failed")?;
    if !output.status.success() {
        return Err("operation_failed");
    }
    Ok(output)
}

#[cfg(target_os = "macos")]
fn exchange(bundle: &Path, candidate: &Path) -> Result<(), &'static str> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let bundle =
        CString::new(bundle.as_os_str().as_bytes()).map_err(|_| "manual_install_required")?;
    let candidate =
        CString::new(candidate.as_os_str().as_bytes()).map_err(|_| "manual_install_required")?;
    // Both names are on the same volume. There is no intermediate missing live path.
    let result = unsafe {
        libc::renameatx_np(
            libc::AT_FDCWD,
            bundle.as_ptr(),
            libc::AT_FDCWD,
            candidate.as_ptr(),
            libc::RENAME_SWAP,
        )
    };
    if result == 0 {
        Ok(())
    } else {
        Err("manual_install_required")
    }
}

#[cfg(target_os = "macos")]
fn transaction(
    bundle: &Path,
    prepare: impl FnOnce(&Path) -> Result<(), &'static str>,
    validate: impl FnOnce(&Path) -> Result<(), &'static str>,
    replace: impl FnOnce(&Path, &Path) -> Result<(), &'static str>,
) -> Result<(), &'static str> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt};
    if bundle.file_name().and_then(|name| name.to_str()) != Some("YAM.app") {
        return Err("manual_install_required");
    }
    let original = std::fs::symlink_metadata(bundle).map_err(|_| "manual_install_required")?;
    if !original.is_dir() {
        return Err("manual_install_required");
    }
    let parent = bundle.parent().ok_or("manual_install_required")?;
    let stage = parent.join(format!(
        ".YAM-update-{}",
        crate::agent_bridge::credential().map_err(|_| "operation_failed")?
    ));
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(&stage)
        .map_err(|_| "manual_install_required")?;
    let candidate = stage.join("YAM.app");
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        prepare(&stage)?;
        if !std::fs::symlink_metadata(&candidate)
            .is_ok_and(|metadata| metadata.is_dir() && metadata.dev() == original.dev())
        {
            return Err("operation_failed");
        }
        validate(&candidate)?;
        if !std::fs::symlink_metadata(bundle).is_ok_and(|current| {
            current.is_dir() && current.dev() == original.dev() && current.ino() == original.ino()
        }) {
            return Err("manual_install_required");
        }
        replace(bundle, &candidate)
    }))
    .unwrap_or(Err("operation_failed"));
    let _ = std::fs::remove_dir_all(stage);
    result
}

#[cfg(target_os = "macos")]
fn bundle_link_is_relative(path: &Path, target: &Path) -> bool {
    let mut depth = path.components().count().saturating_sub(1);
    if depth == 0 || target.as_os_str().is_empty() {
        return false;
    }
    for part in target.components() {
        match part {
            Component::Normal(_) => depth += 1,
            Component::CurDir => (),
            Component::ParentDir if depth > 1 => depth -= 1,
            _ => return false,
        }
    }
    true
}

#[cfg(target_os = "macos")]
fn unpack_candidate(bytes: &[u8], stage: &Path) -> Result<(), &'static str> {
    const MAX_EXPANDED_BYTES: u64 = 1024 * 1024 * 1024;
    const MAX_ENTRIES: usize = 20_000;
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(bytes));
    archive.set_overwrite(false);
    let mut expanded = 0_u64;
    for (index, entry) in archive
        .entries()
        .map_err(|_| "operation_failed")?
        .enumerate()
    {
        let mut entry = entry.map_err(|_| "operation_failed")?;
        expanded = expanded
            .checked_add(entry.size())
            .ok_or("operation_failed")?;
        if index >= MAX_ENTRIES || expanded > MAX_EXPANDED_BYTES {
            return Err("operation_failed");
        }
        let path = entry.path().map_err(|_| "operation_failed")?;
        let mut parts = path.components();
        if parts.next() != Some(Component::Normal(std::ffi::OsStr::new("YAM.app")))
            || parts.any(|part| !matches!(part, Component::Normal(_)))
        {
            return Err("operation_failed");
        }
        let kind = entry.header().entry_type();
        if kind.is_symlink() {
            let target = entry.link_name().map_err(|_| "operation_failed")?;
            if target.is_none_or(|target| !bundle_link_is_relative(&path, &target)) {
                return Err("operation_failed");
            }
        } else if !kind.is_file() && !kind.is_dir() {
            return Err("operation_failed");
        }
        if !entry.unpack_in(stage).map_err(|_| "operation_failed")? {
            return Err("operation_failed");
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn validate_candidate(candidate: &Path, version: &str) -> Result<(), &'static str> {
    let path = candidate.to_str().ok_or("operation_failed")?;
    command(
        "/usr/bin/codesign",
        &["--verify", "--deep", "--strict", path],
    )?;
    use std::os::unix::fs::PermissionsExt;
    let candidate = candidate.canonicalize().map_err(|_| "operation_failed")?;
    for (bundle, identifier, executable) in [
        (candidate.clone(), "com.yam.desktop", "yam-desktop"),
        (
            candidate.join("Contents/Helpers/YAM Background.app"),
            "com.yam.desktop.background",
            "yam-background",
        ),
    ] {
        let contents = bundle.join("Contents");
        let binary = contents.join("MacOS").join(executable);
        let plist = contents.join("Info.plist");
        let parser = contents.join("Resources/target/terminal-runtime/yam-terminal.cjs");
        for file in [&binary, &plist, &parser] {
            if !file.is_file() || file.canonicalize().map_err(|_| "operation_failed")? != *file {
                return Err("operation_failed");
            }
        }
        if binary
            .metadata()
            .map_err(|_| "operation_failed")?
            .permissions()
            .mode()
            & 0o111
            == 0
        {
            return Err("operation_failed");
        }
        let output = command(
            "/usr/bin/plutil",
            &[
                "-convert",
                "json",
                "-o",
                "-",
                plist.to_str().ok_or("operation_failed")?,
            ],
        )?;
        let info: serde_json::Value =
            serde_json::from_slice(&output.stdout).map_err(|_| "operation_failed")?;
        if info["CFBundleIdentifier"] != identifier
            || info["CFBundleExecutable"] != executable
            || info["CFBundleShortVersionString"] != version
            || info["CFBundleVersion"] != version
        {
            return Err("operation_failed");
        }
        if executable == "yam-background"
            && (info["LSUIElement"] != true || info.get("CFBundleURLTypes").is_some())
        {
            return Err("operation_failed");
        }
    }
    Ok(())
}

pub(super) fn install(
    update: &tauri_plugin_updater::Update,
    bytes: &[u8],
) -> Result<(), &'static str> {
    #[cfg(target_os = "macos")]
    {
        let executable = std::env::current_exe().map_err(|_| "operation_failed")?;
        let bundle = executable
            .ancestors()
            .nth(3)
            .ok_or("manual_install_required")?;
        transaction(
            bundle,
            |stage| unpack_candidate(bytes, stage),
            |candidate| validate_candidate(candidate, update.version.as_str()),
            exchange,
        )
    }
    #[cfg(not(target_os = "macos"))]
    {
        update.install(bytes).map_err(|_| "operation_failed")
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::fs;

    fn installed_fixture() -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!("yam-update-{}", crate::next_session_id()));
        let bundle = root.join("YAM.app");
        fs::create_dir_all(&bundle).unwrap();
        fs::write(bundle.join("version"), "old").unwrap();
        bundle
    }

    fn prepare_fixture(stage: &Path) -> Result<(), &'static str> {
        let candidate = stage.join("YAM.app");
        fs::create_dir(&candidate).unwrap();
        fs::write(candidate.join("version"), "new").unwrap();
        Ok(())
    }

    fn signed_fixture_archive(root: &Path, helper: bool) -> Vec<u8> {
        let source = root.join("signed-fixture").join("YAM.app");
        let mut bundles = Vec::new();
        if helper {
            bundles.push((
                source.join("Contents/Helpers/YAM Background.app"),
                "com.yam.desktop.background",
                "yam-background",
            ));
        }
        bundles.push((source.clone(), "com.yam.desktop", "yam-desktop"));
        for (bundle, identifier, executable) in bundles {
            let contents = bundle.join("Contents");
            fs::create_dir_all(contents.join("MacOS")).unwrap();
            fs::copy("/usr/bin/true", contents.join("MacOS").join(executable)).unwrap();
            fs::create_dir_all(contents.join("Resources/target/terminal-runtime")).unwrap();
            fs::write(
                contents.join("Resources/target/terminal-runtime/yam-terminal.cjs"),
                "// fixture",
            )
            .unwrap();
            fs::write(
                contents.join("Info.plist"),
                format!(
                    r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>{executable}</string>
<key>CFBundleIdentifier</key><string>{identifier}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
<key>CFBundleShortVersionString</key><string>0.1.99</string>
<key>CFBundleVersion</key><string>0.1.99</string>
</dict></plist>"#
                ),
            )
            .unwrap();
            command(
                "/usr/bin/codesign",
                &["--force", "--sign", "-", bundle.to_str().unwrap()],
            )
            .unwrap();
        }
        let gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        let mut tar = tar::Builder::new(gzip);
        tar.append_dir_all("YAM.app", &source).unwrap();
        tar.into_inner().unwrap().finish().unwrap()
    }

    #[test]
    fn update_stage_validates_before_swap_and_keeps_old_app_on_failure() {
        for outcome in [
            "success",
            "prepare_error",
            "validation_error",
            "validation_panic",
            "swap_error",
        ] {
            let bundle = installed_fixture();
            let result = transaction(
                &bundle,
                |stage| {
                    prepare_fixture(stage)?;
                    if outcome == "prepare_error" {
                        Err("operation_failed")
                    } else {
                        Ok(())
                    }
                },
                |candidate| {
                    assert_eq!(fs::read_to_string(bundle.join("version")).unwrap(), "old");
                    assert_eq!(
                        fs::read_to_string(candidate.join("version")).unwrap(),
                        "new"
                    );
                    if outcome == "validation_panic" {
                        panic!("fixture validation panic");
                    }
                    if outcome == "validation_error" {
                        Err("operation_failed")
                    } else {
                        Ok(())
                    }
                },
                |active, staged| {
                    if outcome == "swap_error" {
                        Err("manual_install_required")
                    } else {
                        exchange(active, staged)
                    }
                },
            );
            assert_eq!(result.is_ok(), outcome == "success");
            assert_eq!(
                fs::read_to_string(bundle.join("version")).unwrap(),
                if outcome == "success" { "new" } else { "old" }
            );
            let root = bundle.parent().unwrap();
            assert_eq!(fs::read_dir(root).unwrap().count(), 1);
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn integration_repair_signed_update_missing_helper_preserves_installation() {
        let bundle = installed_fixture();
        let bytes = signed_fixture_archive(bundle.parent().unwrap(), false);
        let result = transaction(
            &bundle,
            |stage| unpack_candidate(&bytes, stage),
            |staged| validate_candidate(staged, "0.1.99"),
            exchange,
        );
        let old = fs::read(bundle.join("version"));
        fs::remove_dir_all(bundle.parent().unwrap()).unwrap();
        assert_eq!(result, Err("operation_failed"));
        assert_eq!(old.unwrap(), b"old");
    }

    #[test]
    fn process_interruption_fixture() {
        let Some(bundle) = std::env::var_os("YAM_UPDATE_TEST_FIXTURE_BUNDLE") else {
            return;
        };
        let before = std::env::var_os("YAM_UPDATE_TEST_FIXTURE_PHASE").unwrap() == "before";
        let bundle = Path::new(&bundle);
        let bytes = fs::read(bundle.with_extension("tar.gz")).unwrap();
        let result = transaction(
            bundle,
            |stage| unpack_candidate(&bytes, stage),
            |candidate| validate_candidate(candidate, "0.1.99"),
            |active, staged| {
                if before {
                    std::process::exit(71);
                }
                exchange(active, staged)?;
                std::process::exit(72);
            },
        );
        panic!("interruption fixture did not reach commit: {result:?}");
    }

    #[test]
    fn process_exit_on_either_side_of_atomic_swap_keeps_a_complete_live_app() {
        for (phase, code) in [("before", 71), ("after", 72)] {
            let bundle = installed_fixture();
            let bytes = signed_fixture_archive(bundle.parent().unwrap(), true);
            fs::write(bundle.with_extension("tar.gz"), bytes).unwrap();
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "updater_install::tests::process_interruption_fixture",
                ])
                .env("YAM_UPDATE_TEST_FIXTURE_BUNDLE", &bundle)
                .env("YAM_UPDATE_TEST_FIXTURE_PHASE", phase)
                .output()
                .unwrap();
            assert_eq!(
                output.status.code(),
                Some(code),
                "{}",
                String::from_utf8_lossy(&output.stdout)
            );
            if phase == "before" {
                assert_eq!(fs::read_to_string(bundle.join("version")).unwrap(), "old");
            } else {
                validate_candidate(&bundle, "0.1.99").unwrap();
                assert_eq!(
                    validate_candidate(&bundle, "0.1.98"),
                    Err("operation_failed")
                );
            }
            fs::remove_dir_all(bundle.parent().unwrap()).unwrap();
        }
    }

    #[test]
    fn update_archive_requires_yam_root_and_rejects_symlink_escapes() {
        for (path, link, allowed) in [
            ("YAM.app/Contents/version", None, true),
            ("Other.app/Contents/version", None, false),
            ("YAM.app/Contents/link", Some("../../outside"), false),
            ("YAM.app/Contents/link", Some("version"), true),
        ] {
            let bundle = installed_fixture();
            let stage = bundle.parent().unwrap().join("stage");
            fs::create_dir(&stage).unwrap();
            let gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
            let mut tar = tar::Builder::new(gzip);
            let mut header = tar::Header::new_gnu();
            header.set_mode(0o755);
            if let Some(link) = link {
                header.set_entry_type(tar::EntryType::Symlink);
                header.set_size(0);
                tar.append_link(&mut header, path, link).unwrap();
            } else {
                header.set_size(3);
                tar.append_data(&mut header, path, &b"new"[..]).unwrap();
            }
            let bytes = tar.into_inner().unwrap().finish().unwrap();
            assert_eq!(
                unpack_candidate(&bytes, &stage).is_ok(),
                allowed,
                "{path} {link:?}"
            );
            assert_eq!(fs::read_to_string(bundle.join("version")).unwrap(), "old");
            fs::remove_dir_all(bundle.parent().unwrap()).unwrap();
        }
    }

    #[test]
    fn update_refuses_other_app_names_before_preparing() {
        assert_eq!(
            transaction(
                Path::new("/tmp/Other.app"),
                |_| panic!("prepare"),
                |_| panic!("validate"),
                |_, _| panic!("replace")
            )
            .unwrap_err(),
            "manual_install_required"
        );
    }
}
