"""Author: Jeff.Liu. CI impact routing and selected-route admission fail closed."""
import itertools
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

from scripts import ci_impact


DOC = "docs/M1-session-design.md"
FIXTURE = "apps/desktop/tests/fixtures/provider_api.py"
PRODUCTION = "apps/desktop/src/App.tsx"


class RoutingTests(unittest.TestCase):
    def test_only_explicit_ordinary_modified_docs_can_be_lightweight(self):
        for path in ci_impact.DOC_PATHS:
            self.assertEqual(ci_impact.classify([("M", "100644", "100644", path)]), "docs")
        self.assertEqual(ci_impact.classify([
            ("M", "100644", "100644", path) for path in ci_impact.DOC_PATHS
        ]), "docs")
        for changes in [[], [("M", "100644", "100644", PRODUCTION)],
                        [("M", "100644", "100644", DOC), ("M", "100644", "100644", PRODUCTION)],
                        [("M", "100644", "100644", FIXTURE)],
                        [("M", "100644", "100644", "docs/00_standards/quality-targets.yml")],
                        [("M", "100644", "100644", "docs/THIRD_PARTY_NOTICES.md")],
                        [("M", "100644", "100644", "scripts/new_fixture.py")],
                        [("M", "100644", "100644", "scripts/ci_impact.py")],
                        [("M", "100644", "100644", ".github/workflows/ci.yml")]]:
            with self.subTest(changes=changes):
                self.assertEqual(ci_impact.classify(changes), "full")

    def test_file_type_mode_and_status_changes_require_full(self):
        for status, old, new in [("A", "000000", "100644"), ("D", "100644", "000000"),
                                 ("R100", "100644", "100644"), ("C100", "100644", "100644"),
                                 ("T", "100644", "120000"), ("M", "100644", "100755"),
                                 ("M", "120000", "120000"), ("U", "100644", "100644")]:
            with self.subTest(status=status, old=old, new=new):
                self.assertEqual(ci_impact.classify([(status, old, new, DOC)]), "full")

    def test_whitelist_matching_never_accepts_prefixes_or_path_injection(self):
        for path in ["./" + DOC, "../" + DOC, DOC + ".bak", DOC + "\nroute=docs"]:
            self.assertEqual(ci_impact.classify([("M", "100644", "100644", path)]), "full")

    def test_raw_diff_must_be_complete_and_well_formed(self):
        header = b":100644 100644 " + b"a" * 40 + b" " + b"b" * 40 + b" M"
        self.assertEqual(ci_impact.parse_changes(header + b"\0" + FIXTURE.encode() + b"\0"),
                         [("M", "100644", "100644", FIXTURE)])
        for raw in [header, header + b"\0" + FIXTURE.encode(), b"garbage\0path\0",
                    header + b"\0\xff\0", header + b"\0\0", b"\0"]:
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                ci_impact.parse_changes(raw)

    def test_missing_refs_git_failure_and_non_pr_events_never_select_docs(self):
        for event, base, head in [("push", "a" * 40, "b" * 40), ("pull_request", "", "b" * 40),
                                  ("pull_request", "--bad", "b" * 40), ("unknown", "a" * 40, "b" * 40)]:
            with mock.patch.object(ci_impact.subprocess, "run") as run:
                self.assertEqual(ci_impact.plan(event, base, head)["route"], "full")
                run.assert_not_called()
        for error in [OSError("git unavailable"), subprocess.CalledProcessError(1, ["git"]),
                      subprocess.TimeoutExpired(["git"], 15), ValueError("malformed diff")]:
            with mock.patch.object(ci_impact, "read_changes", side_effect=error):
                self.assertEqual(ci_impact.plan("pull_request", "a" * 40, "b" * 40),
                                 {"route": "full", "previous_run": ""})

    def test_ci_policy_changes_require_full_checks(self):
        with mock.patch.object(ci_impact, "read_changes", return_value=[
            ("M", "100644", "100644", ".github/workflows/ci.yml"),
            ("M", "100644", "100644", FIXTURE),
        ]):
            self.assertEqual(ci_impact.plan("pull_request", "a" * 40, "b" * 40),
                             {"route": "full", "previous_run": ""})

    def test_git_warning_does_not_turn_an_ambiguous_diff_into_quick_admission(self):
        raw = b":100644 100644 " + b"a" * 40 + b" " + b"b" * 40 + b" M\0" + FIXTURE.encode() + b"\0"
        result = subprocess.CompletedProcess(["git"], 0, stdout=raw.replace(FIXTURE.encode(), DOC.encode()), stderr=b"warning: multiple merge bases")
        with mock.patch.object(ci_impact.subprocess, "run", return_value=result):
            self.assertEqual(ci_impact.plan("pull_request", "a" * 40, "b" * 40)["route"], "full")


class GitRoutingTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.git("init", "--quiet")
        for name, value in [("user.name", "Jeff.Liu"), ("user.email", "ci-fixture@example.test"),
                            ("commit.gpgsign", "false"), ("core.hooksPath", str(self.root / "no-hooks")),
                            ("core.autocrlf", "false"), ("core.filemode", "true")]:
            self.git("config", name, value)
        for path in [DOC, PRODUCTION]:
            p = self.root / path
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text("before\n")
        self.base = self.commit()

    def git(self, *args):
        return subprocess.check_output(["git", "-c", "init.templateDir=", "-c", "core.fsmonitor=false", *args],
                                       cwd=self.root, text=True).strip()

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "--quiet", "-m", "fixture")
        return self.git("rev-parse", "HEAD")

    def test_real_git_diff_includes_every_commit_in_the_pr(self):
        (self.root / DOC).write_text("doc edit\n")
        quick = self.commit()
        self.assertEqual(ci_impact.plan("pull_request", self.base, quick, self.root)["route"], "docs")
        (self.root / PRODUCTION).write_text("production change\n")
        self.commit()
        (self.root / DOC).write_text("another doc edit\n")
        head = self.commit()
        self.assertEqual(ci_impact.plan("pull_request", self.base, head, self.root)["route"], "full")
        self.assertEqual(ci_impact.plan("pull_request", "f" * 40, head, self.root)["route"], "full")

    def test_real_renames_deletes_and_executable_changes_are_full(self):
        for change in ["rename", "delete", "executable", "symlink"]:
            with self.subTest(change=change):
                self.git("reset", "--hard", self.base)
                p = self.root / DOC
                if change == "rename":
                    p.rename(p.with_name("moved.py"))
                elif change == "delete":
                    p.unlink()
                elif change == "executable":
                    p.chmod(0o755)
                else:
                    p.unlink()
                    p.symlink_to("other.py")
                head = self.commit()
                self.assertEqual(ci_impact.plan("pull_request", self.base, head, self.root)["route"], "full")

    def test_local_git_configuration_cannot_hide_a_mixed_gitlink_change(self):
        self.git("update-index", "--add", "--cacheinfo", "160000," + self.base + ",module")
        self.git("commit", "--quiet", "-m", "with gitlink")
        base = self.git("rev-parse", "HEAD")
        (self.root / DOC).write_text("fixture edit\n")
        self.git("add", DOC)
        self.git("update-index", "--cacheinfo", "160000," + base + ",module")
        self.git("commit", "--quiet", "-m", "mixed edit")
        head = self.git("rev-parse", "HEAD")
        self.git("config", "diff.ignoreSubmodules", "all")
        self.assertEqual(ci_impact.plan("pull_request", base, head, self.root)["route"], "full")


class CandidateTests(unittest.TestCase):
    def test_reuse_requires_a_completed_success_for_the_exact_candidate_and_workflow(self):
        head, base = "a" * 40, "b" * 40
        title = f"Desktop final #10 {base} {head}"
        matched = dict(id=14, path=".github/workflows/ci.yml", head_sha=head,
                       display_title=title, event="pull_request", status="completed", conclusion="success")
        for changes in [dict(id=15), dict(id="14"), dict(path=".github/workflows/ci-preview.yml"),
                        dict(display_title=title.replace("#10", "#11")),
                        dict(display_title=title.replace(base, "c" * 40)),
                        dict(head_sha="d" * 40), dict(event="push"), dict(status="queued"),
                        dict(conclusion="failure"), dict(conclusion="neutral")]:
            with self.subTest(changes=changes):
                self.assertEqual(ci_impact.successful_candidate_run([matched | changes], title, head, 15), "")
        self.assertEqual(ci_impact.successful_candidate_run([matched], title, head, 15), "14")

    def test_previous_candidate_lookup_is_scoped_to_final_workflow_and_head(self):
        head, base = "a" * 40, "b" * 40
        title = f"Desktop final #10 {base} {head}"
        response = subprocess.CompletedProcess([], 0, stdout='[{"workflow_runs":[]}]', stderr='')
        with mock.patch.object(ci_impact.subprocess, "run", return_value=response) as run:
            self.assertEqual(ci_impact.lookup_candidate("ainiaa/yam", title, head, 15), "")
        args = run.call_args.args[0]
        self.assertIn("repos/ainiaa/yam/actions/workflows/ci.yml/runs", args)
        self.assertIn(f"head_sha={head}", args)
        self.assertIn("--paginate", args)
        self.assertIn("status=success", args)
        for failure in [subprocess.TimeoutExpired("gh", 20), subprocess.CalledProcessError(1, ["gh"])]:
            with mock.patch.object(ci_impact.subprocess, "run", side_effect=failure), self.assertRaises(type(failure)):
                ci_impact.lookup_candidate("ainiaa/yam", title, head, 15)

    def test_final_plan_requires_ready_event_and_correct_checked_out_merge_parents(self):
        base, head, merge = "a" * 40, "b" * 40, "c" * 40
        env = {"EVENT_NAME": "pull_request", "EVENT_ACTION": "ready_for_review", "BASE_SHA": base,
               "HEAD_SHA": head, "GITHUB_SHA": merge, "PR_NUMBER": "10", "GITHUB_RUN_ID": "15",
               "GITHUB_REPOSITORY": "ainiaa/yam"}
        for changes, checkout in [({"EVENT_ACTION": "synchronize"}, [merge,base,head]),
                                  ({}, [merge,base,"d"*40]), ({}, [merge,head,base]),
                                  ({}, [head,base,head]), ({}, [merge,base])]:
            with self.subTest(changes=changes, checkout=checkout), mock.patch.object(
                    ci_impact, "merge_parents", return_value=checkout), mock.patch.object(
                    ci_impact, "lookup_candidate") as lookup, self.assertRaises(ValueError):
                ci_impact.final_plan(env | changes)
                lookup.assert_not_called()
        for prior, expected in [("", {"route":"full","previous_run":""}),
                                ("14", {"route":"reused","previous_run":"14"})]:
            with mock.patch.object(ci_impact, "merge_parents", return_value=[merge,base,head]), mock.patch.object(
                    ci_impact, "lookup_candidate", return_value=prior) as lookup, mock.patch.object(
                    ci_impact, "read_changes", return_value=[("M","100644","100644",PRODUCTION)]):
                self.assertEqual(ci_impact.final_plan(env), expected)
                lookup.assert_called_once_with("ainiaa/yam", f"Desktop final #10 {base} {head}", head, 15)


class GateTests(unittest.TestCase):
    def test_every_job_state_combination_requires_the_exact_selected_route(self):
        states = ["success", "failure", "cancelled", "skipped", ""]
        for route, prior in [("docs", ""), ("full", ""), ("reused", "14"), ("reused", ""),
                             ("docs", "14"), ("full", "14"), ("reused", "bad"), ("", "")]:
            for plan, pty, front, native, package in itertools.product(states, repeat=5):
                expected = plan == "success" and (
                    ((route, prior) in [("docs", ""), ("reused", "14")] and
                     (pty, front, native, package) == ("skipped",) * 4) or
                    ((route, prior) == ("full", "") and
                     (pty, front, native, package) == ("success",) * 4)
                )
                self.assertEqual(ci_impact.admit(route, prior, plan, pty, front, native, package), expected)

    def test_real_gate_command_returns_failure_instead_of_masking_skipped_work(self):
        script = Path(__file__).with_name("ci_impact.py")
        env = {**os.environ, "ROUTE": "full", "PREVIOUS_RUN": "", "PLAN_RESULT": "success",
               "LINUX_PTY_RESULT": "success", "FRONTEND_RESULT": "success",
               "NATIVE_RESULT": "success", "PACKAGE_RESULT": "success"}
        for result, expected in [("success", 0), ("skipped", 1), ("cancelled", 1), ("", 1)]:
            child = subprocess.run([sys.executable, str(script), "gate"],
                                   env={**env, "LINUX_PTY_RESULT": result}, capture_output=True)
            self.assertEqual(child.returncode, expected)
