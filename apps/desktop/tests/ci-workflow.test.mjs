// Author: Jeff.Liu. A clean checkout must satisfy the same prerequisites as local tests.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {execFileSync,spawnSync} from 'node:child_process';
import {test} from 'node:test';

const root=new URL('../../../',import.meta.url);
function ciJob(name){
 const workflow=readFileSync(new URL('.github/workflows/ci.yml',root),'utf8').replace(/\r\n/g,'\n');
 const marker=`\n  ${name}:\n`,start=workflow.indexOf(marker);
 assert.ok(start>=0,`missing CI job ${name}`);
 return workflow.slice(start+marker.length).split(/\n  [a-z][a-z-]*:\n/,1)[0];
}
test('desktop links only a Rust library and keeps local debug profiles unchanged',()=>{
 const manifest=readFileSync(new URL('apps/desktop/src-tauri/Cargo.toml',root),'utf8');
 const library=manifest.split('[lib]')[1]?.split(/\n\[/,1)[0];
 assert.match(library,/^crate-type = \["rlib"\]$/m);
 assert.doesNotMatch(manifest,/^\[profile\.(dev|test)(\.|\])/m);
});
test('only CI lowers dev and test debug information while preserving line tables',()=>{
 const workflow=readFileSync(new URL('.github/workflows/ci.yml',root),'utf8');
 const environment=workflow.split(/^env:\n/m)[1]?.split(/^\S/m,1)[0];
 assert.ok(environment,'workflow-wide environment must reach every Cargo invocation');
 for(const profile of ['DEV','TEST'])assert.match(environment,new RegExp(`^  CARGO_PROFILE_${profile}_DEBUG: line-tables-only$`,'m'));
 assert.doesNotMatch(workflow,/CARGO_PROFILE_(?:DEV|TEST)_DEBUG: (?:0|false|none)|-C\s*debuginfo=0/);
});
test('frontend detects build and WebKit regressions before coverage without compiling Rust',()=>{
 const frontend=ciJob('frontend');
 const build=frontend.indexOf('- run: /usr/bin/time -l pnpm build\n');
 const smoke=frontend.indexOf('python3 ../../scripts/webkit-memory-smoke.py');
 const coverage=frontend.indexOf('pnpm test:coverage');
 assert.ok(build>=0&&smoke>build&&coverage>smoke);
 assert.doesNotMatch(frontend,/\b(?:cargo|rust-toolchain)\b|test:native-schema/);
});
test('native permission proof uses the freshly generated schema and still runs in the default local suite',()=>{
 const native=ciJob('native');
 const packaged=ciJob('package');
 const build=packaged.indexOf('pnpm tauri build');
 const ordinary=packaged.indexOf('unset TAURI_CONFIG');
 const doc=packaged.indexOf('cargo test --doc --manifest-path src-tauri/Cargo.toml --locked -- --test-threads=2');
 const proof=packaged.indexOf('pnpm test:native-schema');
 const lifecycle=packaged.indexOf('background-platform-smoke.py --desktop');
 assert.ok(build>=0&&ordinary>build&&doc>ordinary&&proof>doc&&lifecycle>proof);
 assert.doesNotMatch(native,/cargo test --doc|pnpm test:native-schema/);
 const config=JSON.parse(readFileSync(new URL('apps/desktop/package.json',root),'utf8'));
 assert.ok(config.scripts.test.includes('tests/native/*.test.mjs'));
 assert.equal(config.scripts['test:native-schema'],'node --test tests/native/*.test.mjs');
 assert.doesNotMatch(config.scripts['test:coverage'],/tests\/native|tests\/\*\*/);
 assert.match(readFileSync(new URL('apps/desktop/tests/native/permissions.test.mjs',root),'utf8'),/gen\/schemas\/desktop-schema\.json/);
});
test('Windows checkout keeps inspected Rust source LF and upstream notice bytes unconverted',()=>{
 const result=execFileSync('git',['check-attr','text','eol','--','apps/desktop/src-tauri/src/system_entry.rs','apps/desktop/src-tauri/src/lib.rs','scripts/third-party-notices/bodies/fixture'],{cwd:root,encoding:'utf8'});
 for(const file of ['system_entry.rs','lib.rs'])assert.match(result,new RegExp(file.replace('.','\\.')+': eol: lf'));
 assert.match(result,/bodies\/fixture: text: unset/);
});

test('CI pins a supported Python before checksum-bound runtime preparation',()=>{
 const workflow=readFileSync(new URL('.github/workflows/ci.yml',root),'utf8');
 const python=workflow.indexOf('uses: actions/setup-python@v5');
 assert.ok(python>=0&&python<workflow.indexOf('- run: /usr/bin/time -l pnpm build:terminal'));
 assert.match(workflow.slice(python,workflow.indexOf('      - ',python)),/python-version: ['"]3\.12['"]/);
 for(const file of ['apps/desktop/src-tauri/Cargo.lock','apps/desktop/pnpm-lock.yaml']){
  const attrs=execFileSync('git',['check-attr','eol','--',file],{cwd:root,encoding:'utf8'});
  assert.match(attrs,/: eol: lf/,'hash-bound lockfile bytes must not change with Windows autocrlf');
 }
});

test('CI runs strict ordinary Rust linting once in parallel packaging after resources are ready',()=>{
 const workflow=readFileSync(new URL('.github/workflows/ci.yml',root),'utf8');
 const packaged=ciJob('package');
 assert.match(packaged,/uses: dtolnay\/rust-toolchain@1\.98\.1\n\s+with:\n\s+components: [^\n]*\bclippy\b/);
 const lint=packaged.search(/run: \|\n[ ]+unset TAURI_CONFIG\n[ ]+\/usr\/bin\/time -l cargo clippy --manifest-path src-tauri\/Cargo.toml --locked --all-targets -- -D warnings\n/);
 const build=packaged.indexOf('pnpm tauri build');
 const lifecycle=packaged.indexOf('background-platform-smoke.py --desktop');
 assert.ok(build>=0&&lint>build&&lifecycle>lint,'lint uses the bundle build resources in ordinary configuration and blocks lifecycle validation on failure');
 assert.equal(workflow.match(/\bcargo clippy\b/g)?.length,1);
 assert.doesNotMatch(workflow,/RUSTFLAGS:.*allow|clippy.*-A /);
});

test('MSVC test executables receive the same Common Controls v6 manifest as the application',()=>{
 const build=readFileSync(new URL('apps/desktop/src-tauri/build.rs',root),'utf8');
 const xml=readFileSync(new URL('apps/desktop/src-tauri/windows-app-manifest.xml',root),'utf8');
 assert.match(build,/CARGO_CFG_TARGET_OS/);assert.match(build,/CARGO_CFG_TARGET_ENV/);
 assert.match(build,/new_without_app_manifest/);
 assert.match(build,/cargo:rustc-link-arg=\/MANIFEST:EMBED/);
 assert.match(build,/cargo:rustc-link-arg=\/MANIFESTINPUT:/);
 assert.match(xml,/Microsoft\.Windows\.Common-Controls/);assert.match(xml,/version="6\.0\.0\.0"/);
});

test('portable planning, quick fixtures and gate use Ubuntu while desktop checks stay on macOS',()=>{
 const workflow=readFileSync(new URL('.github/workflows/ci.yml',root),'utf8');
 for(const name of ['plan','linux-pty','desktop'])assert.match(ciJob(name),/^    runs-on: ubuntu-24\.04$/m);
 for(const name of ['frontend','native','package'])assert.match(ciJob(name),/^    runs-on: macos-26$/m);
 assert.doesNotMatch(workflow,/windows-latest|matrix\.|apt-get|xvfb|--bundles nsis|--bundles deb/);
 for(const command of ['pnpm test:coverage','python3 ../../scripts/native-coverage.py','--bundles app','background-platform-smoke.py --desktop','codesign --force --deep'])assert.ok(workflow.includes(command),command);
});
test('only readiness starts the final gate and draft pushes use a distinct static workflow',()=>{
 const final=readFileSync(new URL('.github/workflows/ci.yml',root),'utf8');
 assert.match(final,/on:\n  pull_request:\n    branches: \[main\]\n    types: \[ready_for_review\]/);
 assert.doesNotMatch(final,/^  (?:push|workflow_dispatch):/m);
 assert.match(final,/^run-name:.*pull_request\.number.*base\.sha.*head\.sha/m);
 assert.match(final,/group:.*pull_request\.number.*base\.sha.*head\.sha/);
 assert.match(final,/cancel-in-progress: false/);
 const preview=readFileSync(new URL('.github/workflows/ci-preview.yml',root),'utf8');
 assert.match(preview,/types: \[opened, synchronize, reopened\]/);
 assert.match(preview,/cancel-in-progress: true/);
 assert.match(preview,/^  desktop-preview:\n    runs-on: ubuntu-24\.04$/m);
 assert.match(preview,/git diff --check/);
 assert.match(preview,/pnpm exec tsc --noEmit/);
 assert.doesNotMatch(preview,/^  desktop:|unittest|cargo test|pnpm test|node --test|macos-26|tauri build/m);
});

test('native CI gives cold builds enough time and selects the Zsh fixture environment',()=>{const workflow=readFileSync(new URL('.github/workflows/ci.yml',root),'utf8');assert.match(workflow,/timeout-minutes: 45/);assert.match(workflow,/SHELL=\/bin\/zsh/);});

test('macOS cleanup fixture helper chain is compiled only where cleanup is supported',()=>{
 const source=readFileSync(new URL('apps/desktop/src-tauri/src/worktree_manager.rs',root),'utf8');
 for(const name of ['cleanup_preview','native_attribute_fixture','assert_native_attribute_cleanup']){
  assert.match(source,new RegExp('#\\[cfg\\(target_os = "macos"\\)\\]\\s+fn '+name+'\\('));
 }
});

test('macOS cleanup inert child and fault state share the test platform boundary',()=>{
 const source=readFileSync(new URL('apps/desktop/src-tauri/src/worktree_manager.rs',root),'utf8');
 for(const declaration of ['struct InertChild;','impl portable_pty::ChildKiller for InertChild','impl portable_pty::Child for InertChild','fn inert_session(']){
  const offset=source.indexOf(declaration);assert.ok(offset>0);
  assert.match(source.slice(Math.max(0,offset-100),offset),/#\[cfg\(target_os = "macos"\)\]/,declaration);
 }
 for(const declaration of ['enum CleanupFault','type CleanupAction','thread_local! {static CLEANUP_FAULT']){
  const offset=source.indexOf(declaration);assert.ok(offset>0);
  assert.match(source.slice(Math.max(0,offset-100),offset),/#\[cfg\(all\(test, target_os = "macos"\)\)\]/,declaration);
 }
});

test('impact selection covers the complete PR and full jobs depend on the plan',()=>{
 const plan=ciJob('plan');
 assert.match(plan,/fetch-depth: 0/);
 assert.ok(plan.includes('BASE_SHA: ${{ github.event.pull_request.base.sha }}'));
 assert.ok(plan.includes('HEAD_SHA: ${{ github.event.pull_request.head.sha }}'));
 assert.ok(plan.includes('EVENT_NAME: ${{ github.event_name }}'));
 assert.match(plan,/EVENT_ACTION: \$\{\{ github\.event\.action \}\}/);
 assert.match(plan,/GH_TOKEN: \$\{\{ github\.token \}\}/);
 assert.doesNotMatch(plan,/unittest/);
 assert.match(plan,/python3 scripts\/ci_impact.py plan/);
 for(const name of ['frontend','native']){
  const job=ciJob(name);assert.match(job,/needs: \[plan\]/);
  assert.ok(job.includes("if: ${{ needs.plan.outputs.route == 'full' }}"));
 }
});
test('Python suites run once on macOS and only the Linux-specific PTY contract repeats on Ubuntu',()=>{
 const workflow=readFileSync(new URL('.github/workflows/ci.yml',root),'utf8');
 const frontend=ciJob('frontend');
 const pty=ciJob('linux-pty');
 const caseName='test_t06_large_paste_marker_survives_actual_production_alternate_projection';
 const fixture=readFileSync(new URL('scripts/test_terminal_latency_probe.py',root),'utf8');
 assert.ok(fixture.includes('@unittest.skipUnless(sys.platform in {"darwin", "linux"}, "T06 native PTY fixture")\n    def '+caseName));
 assert.match(pty,/needs: \[plan\]/);
 assert.ok(pty.includes("if: ${{ needs.plan.outputs.route == 'full' }}"));
 assert.ok(pty.includes('python3 -m scripts.ci_python_suite scripts.test_terminal_latency_probe.LatencyTests.'+caseName));
 assert.match(pty,/pnpm install --frozen-lockfile/);
 assert.doesNotMatch(pty,/pnpm build|cargo|swiftc|webkit-memory-smoke|background-platform-smoke|upload-artifact/);
 const audit=frontend.indexOf('python3 -m scripts.ci_python_suite\n');
 assert.ok(audit>frontend.indexOf('pnpm build\n')&&frontend.indexOf('pnpm test:coverage')>audit);
 assert.equal(workflow.match(/python3 -m scripts\.ci_python_suite/g)?.length,2);
 assert.doesNotMatch(workflow,/python3 -m unittest/);
});
test('desktop validates the selected route, previous proof and every corresponding job result',()=>{
 const gate=ciJob('desktop');
 assert.match(gate,/needs: \[plan, linux-pty, frontend, native, package\]/);
 assert.match(gate,/if: \$\{\{ always\(\) \}\}/);
 assert.match(gate,/python3 scripts\/ci_impact.py gate/);
 for(const name of ['plan','linux-pty','frontend','native','package']){
  assert.ok(gate.includes(`${name.toUpperCase().replace('-','_')}_RESULT: \${{ needs.${name}.result }}`));
  assert.doesNotMatch(ciJob(name),/continue-on-error: true/);
 }
 assert.ok(gate.includes('ROUTE: ${{ needs.plan.outputs.route }}'));
 assert.ok(gate.includes('PREVIOUS_RUN: ${{ needs.plan.outputs.previous_run }}'));
 assert.doesNotMatch(gate,/continue-on-error: true/);
 assert.ok(ciJob('package').includes('name: yam-test-package-macos-${{ github.run_attempt }}'));
});
test('native coverage runs the full suite once with ordinary cfg semantics',()=>{
 const native=ciJob('native');
 assert.equal(native.match(/run: \/usr\/bin\/time -l python3 ..\/..\/scripts\/native-coverage.py/g)?.length,1);
 assert.match(ciJob('frontend'),/python3 -m scripts.ci_python_suite/);
 assert.doesNotMatch(native,/run: (?:\/usr\/bin\/time -l )?cargo test\b(?! --doc\b)|--no-run|--no-clean|--ignore-filename-regex|--exclude|--lib\b|--test-name-pattern/);
 assert.doesNotMatch(native,/\bcargo clippy\b|^\s+components:.*\bclippy\b/m);
 const workflow=readFileSync(new URL('.github/workflows/ci.yml',root),'utf8');
 assert.equal(workflow.match(/cargo test --doc\b/g)?.length,1,'ordinary doctests must run once before the package gate');
 const format=native.indexOf('cargo fmt --manifest-path');
 assert.ok(format>=0&&format<native.indexOf('pnpm install --frozen-lockfile'));
});
test('both CI workers prepare terminal resources before verification',()=>{
 for(const name of ['frontend','native']){
  const job=ciJob(name);
  for(const command of ['pnpm install --frozen-lockfile','pnpm build:terminal','pnpm build:terminal --script-only --notice-mode developer'])assert.ok(job.includes(command),`${name}: ${command}`);
  assert.equal(job.match(/- run: \/usr\/bin\/time -l pnpm build:terminal\r?\n/g)?.length,1);
  assert.equal(job.match(/- run: \/usr\/bin\/time -l pnpm build:terminal --script-only --notice-mode developer\r?\n/g)?.length,1);
  assert.ok(job.indexOf('pnpm build:terminal --script-only')<job.indexOf(name==='frontend'?'pnpm build\n':'python3 ../../scripts/native-coverage.py\n'));
 }
 const native=ciJob('native');
 assert.match(native,/target\/coverage\/debug\/deps/);
 const cache=native.slice(native.indexOf('      - name: Restore Rust compilation cache'),native.indexOf('      - name: Select native shell'));
 assert.doesNotMatch(cache,/^\s+.*target\/coverage\s*$/m);
 assert.ok(native.includes('test "$(cargo llvm-cov --version)" = "cargo-llvm-cov 0.9.1"'));
});

test('full-route packaging queues after the plan independently of tests and remains cancellable',()=>{
 const packaged=ciJob('package'),gate=ciJob('desktop');
 assert.match(packaged,/^    needs: \[plan\]$/m);
 assert.ok(packaged.includes("!cancelled() && needs.plan.result == 'success' && needs.plan.outputs.route == 'full'"));
 assert.doesNotMatch(packaged,/always\(\)|needs\.(?:frontend|native)\./);
 const build=packaged.indexOf('pnpm tauri build');
 const verify=packaged.indexOf('background-platform-smoke.py --desktop');
 const sign=packaged.indexOf('codesign --force --deep');
 const upload=packaged.indexOf('uses: actions/upload-artifact@v4');
 assert.ok(build>=0&&verify>build&&sign>verify&&upload>sign);
 assert.match(gate,/PACKAGE_RESULT: \$\{\{ needs.package.result \}\}/);
 assert.doesNotMatch(gate,/pnpm|cargo|upload-artifact/,'the always-running gate must remain short');
 assert.match(gate,/timeout-minutes: 2/);
});
test('native self-sampling stays beside the freshly executed coverage test binary',()=>{
 const native=ciJob('native'),frontend=ciJob('frontend');
 assert.doesNotMatch(frontend,/memory-self-smoke.py/);
 assert.ok(native.indexOf('memory-self-smoke.py')>native.indexOf('python3 ../../scripts/native-coverage.py'));
 assert.match(native,/^    env:\n      CARGO_LLVM_COV_TARGET_DIR:.*target\/coverage/m);
 assert.match(frontend,/python3 -m scripts.ci_python_suite/,'the checked Python suite includes self-sampler selection');
});

test('Rust caches follow build inputs and avoid saving the same dependencies for every commit',()=>{
 for(const name of ['native','package']){
  const job=ciJob(name),cache=job.slice(job.indexOf('      - name: Restore Rust compilation cache'),job.indexOf('      - name: Select native shell'));
  const key=cache.match(/^\s+key: (.*)$/m)?.[1];assert.ok(key);
  assert.match(key,/runner\.os/);assert.match(key,/runner\.arch/);assert.match(key,/1\.98\.1/);
  assert.match(key,/-v3-lines-/);assert.match(key,/Cargo.lock/);assert.match(key,/Cargo.toml/);assert.match(key,/config.toml/);
  assert.doesNotMatch(key,/github.sha|workflows\/ci.yml/);
  assert.doesNotMatch(cache,/path:.*\.cargo\s*$/m);
  assert.ok(cache.includes(`\${{ runner.os }}-\${{ runner.arch }}-rust-1.98.1-${name}-v3-lines-`),'restore previously validated dependency outputs, then let Cargo check fingerprints');
 }
});


test('CI fixes standard runner and test concurrency without changing the package gate',()=>{
 const workflow=readFileSync(new URL('.github/workflows/ci.yml',root),'utf8');
 assert.doesNotMatch(workflow,/runs-on: macos-latest|xlarge/);
 assert.match(workflow,/^  CARGO_BUILD_JOBS: 3$/m);
 assert.match(ciJob('native'),/CARGO_BUILD_JOBS: 2/);
 const config=JSON.parse(readFileSync(new URL('apps/desktop/package.json',root),'utf8'));
 assert.match(config.scripts['test:coverage'],/--test-concurrency=6\b/);
 assert.match(ciJob('frontend'),/testConcurrency:6/);
 assert.match(ciJob('native'),/worktreeTestThreads:1,remainingTestThreads:5,testProcesses:1/);
 assert.doesNotMatch(ciJob('package'),/testConcurrency:/);
 for(const name of ['frontend','native','package']){
  const job=ciJob(name);
  assert.match(job,/cpuModel/);
 }
 for(const name of ['native','package']){
  const job=ciJob(name),prepare=job.indexOf('--prepare-cache src-tauri/target');
  assert.ok(prepare>=0&&prepare<job.indexOf('uses: actions/cache@v4'));
  assert.match(job,/buildJobs/);
 }
 assert.match(ciJob('native'),/--prepare-cache src-tauri\/target src-tauri\/target\/coverage/);
 for(const command of ['pnpm test:coverage','cargo clippy','cargo test --doc','pnpm tauri build'])assert.ok(workflow.includes('/usr/bin/time -l '+command),command);
 assert.match(ciJob('package'),/CARGO_LOG: cargo::core::compiler::fingerprint=info/);
});

test('package can save Clippy and doctest outputs while reusing older package caches',()=>{
 const packaged=ciJob('package');
 assert.match(packaged,/target\/debug\/deps/);
 assert.doesNotMatch(packaged,/target\/coverage\/debug/);
 assert.match(packaged,/key: .*package-v3-lines-clippy-/);
 assert.match(packaged,/restore-keys: \|\n\s+.*package-v3-lines-clippy-\n\s+.*package-v3-lines-docs-\n\s+.*package-v3-lines-\n/);
});

test('native restores only coverage outputs on a hit and can migrate the previous combined cache after a total miss',()=>{
 const native=ciJob('native');
 assert.match(native,/name: Restore Rust compilation cache\n        id: native-cache\n/);
 const primary=native.split('      - name: Restore Rust compilation cache\n')[1]?.split(/\n      [#-]/,1)[0];
 const fallback=native.split('      - name: Restore legacy combined Rust cache\n')[1]?.split('\n      - ',1)[0];
 assert.ok(primary);
 assert.match(primary,/uses: actions\/cache@v4/);
 assert.match(primary,/key: .*native-v3-lines-coverage-/);
 assert.match(primary,/restore-keys: \|\n\s+.*native-v3-lines-coverage-\s*$/);
 assert.doesNotMatch(primary,/target\/debug\//);
 assert.ok(fallback);
 assert.match(fallback,/if: steps\.native-cache\.outputs\.cache-hit == ''/);
 assert.match(fallback,/uses: actions\/cache\/restore@v4/);
 const paths=/        with:\n          path: \|\n([\s\S]+?)          key:/;
 const legacyPaths=fallback.match(paths)?.[1];
 assert.ok(legacyPaths);
 assert.match(legacyPaths,/target\/debug\/deps/);
 assert.equal(legacyPaths.replace(/^.*\/target\/debug\/.*\n/gm,''),primary.match(paths)?.[1]);
 for(const directory of ['deps','build','.fingerprint','incremental'])assert.ok(primary.includes('/target/coverage/debug/'+directory));
 const key=/^          key: (.*)$/m;
 assert.equal(fallback.match(key)?.[1],primary.match(key)?.[1]?.replace('-v3-lines-coverage-','-v3-lines-docs-'));
 assert.match(fallback,/restore-keys: \|\n\s+.*native-v3-lines-docs-\n\s+.*native-v3-lines-\s*$/);
 assert.doesNotMatch(native,/package-v3-lines|frontend-v3-lines/);
});

test('native CI checks the pinned ARM64 coverage archive before exposing the tool',()=>{
 const native=ciJob('native');
 const install=native.indexOf('name: Install verified coverage tool');
 const verify=native.indexOf('name: Verify coverage tool version');
 const run=native.indexOf('run: /usr/bin/time -l python3 ../../scripts/native-coverage.py');
 assert.ok(install>=0&&verify>install&&run>verify);
 const step=native.slice(install,verify);
 assert.match(step,/releases\/download\/v0\.9\.1\/cargo-llvm-cov-aarch64-apple-darwin\.tar\.gz/);
 assert.match(step,/7e821a6c90c0884f79f759f5d9be50799ade67bb82515186d922f26032ef43b8/);
 const checksum=step.indexOf('shasum -a 256 --check');
 const extract=step.indexOf('tar -xzf');
 assert.ok(checksum>=0&&extract>checksum&&step.indexOf('>> "$GITHUB_PATH"')>extract);
 assert.match(step,/if curl[\s\S]+; then\n[\s\S]+shasum -a 256 --check[\s\S]+\n          else\n[\s\S]+cargo install cargo-llvm-cov --version 0\.9\.1 --locked --root "\$install_root"\n          fi/);
 assert.doesNotMatch(native,/path: ~\/\.cargo\/bin\/cargo-llvm-cov/);
});

test('CI pins the bundled Node runtime with network permission denial for calibration validators',()=>{
 for(const name of ['linux-pty','frontend','native','package'])assert.match(ciJob(name),/node-version: ['"]26\.10\.0['"]/);
});
