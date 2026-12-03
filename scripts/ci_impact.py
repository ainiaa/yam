"""Author: Jeff.Liu. Bind the final CI gate to an exact merge candidate."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys


DOC_PATHS = frozenset({
    "docs/M1-session-design.md",
    "docs/M2-stability-design.md",
    "docs/M3-notification-design.md",
    "docs/M4-adapter-design.md",
})
ROOT = Path(__file__).resolve().parents[1]
WORKFLOW_PATH = ".github/workflows/ci.yml"


def parse_changes(raw):
    if not raw:
        return []
    fields = raw.split(b"\0")
    if fields.pop() != b"" or len(fields) % 2:
        raise ValueError("incomplete diff")
    changes = []
    for header, path in zip(fields[::2], fields[1::2]):
        match = re.fullmatch(rb":([0-7]{6}) ([0-7]{6}) [0-9a-f]{40} [0-9a-f]{40} ([A-Z][0-9]*)", header)
        if not match or not path:
            raise ValueError("invalid diff record")
        old, new, status = (value.decode("ascii") for value in match.groups())
        changes.append((status, old, new, path.decode("utf-8")))
    return changes


def classify(changes):
    return "docs" if changes and all(
        status == "M" and old == new == "100644" and path in DOC_PATHS
        for status, old, new, path in changes
    ) else "full"


def read_changes(base, head, root):
    result = subprocess.run(
        ["git", "diff", "--raw", "-z", "--no-abbrev", "--no-renames", "--no-ext-diff", "--ignore-submodules=none",
         "--no-textconv", base + "..." + head, "--"],
        cwd=root, check=True, capture_output=True, timeout=15,
    )
    if result.stderr:
        raise ValueError("git reported an unreliable diff")
    return parse_changes(result.stdout)


def plan(event, base, head, root=ROOT):
    fallback = {"route": "full", "previous_run": ""}
    if event != "pull_request" or not all(re.fullmatch(r"[0-9a-f]{40}", ref) for ref in [base, head]):
        return fallback
    try:
        changes = read_changes(base, head, root)
    except (OSError, ValueError, subprocess.SubprocessError):
        return fallback
    return {"route": classify(changes), "previous_run": ""}


def merge_parents(root):
    return subprocess.run(["git", "rev-list", "--parents", "-n", "1", "HEAD"], cwd=root,
                          check=True, capture_output=True, text=True, timeout=15).stdout.split()


def successful_candidate_run(runs, title, head, current_run):
    for run in runs:
        run_id = run.get("id")
        if (type(run_id) is int and run_id > 0 and run_id != current_run
                and run.get("path") == WORKFLOW_PATH and run.get("event") == "pull_request"
                and run.get("head_sha") == head and run.get("display_title") == title
                and run.get("status") == "completed" and run.get("conclusion") == "success"):
            return str(run_id)
    return ""


def lookup_candidate(repository, title, head, current_run):
    response = subprocess.run([
        "gh", "api", "--method", "GET", "--paginate", "--slurp",
        f"repos/{repository}/actions/workflows/ci.yml/runs", "-f", "event=pull_request",
        "-f", "status=success", "-f", f"head_sha={head}", "-F", "per_page=100",
    ], check=True, capture_output=True, text=True, timeout=20)
    pages = json.loads(response.stdout)
    if not pages or any(not isinstance(page.get("workflow_runs"), list) for page in pages):
        raise ValueError("GitHub returned no usable prior-run inventory")
    return successful_candidate_run((run for page in pages for run in page["workflow_runs"]),
                                    title, head, current_run)


def final_plan(env, root=ROOT):
    if (env.get("EVENT_NAME"), env.get("EVENT_ACTION")) != ("pull_request", "ready_for_review"):
        raise ValueError("Final verification requires the PR ready-for-review event")
    base, head, merge = (env.get(key, "") for key in ("BASE_SHA", "HEAD_SHA", "GITHUB_SHA"))
    if (not all(re.fullmatch(r"[0-9a-f]{40}", ref) for ref in (base, head, merge))
            or merge_parents(root) != [merge, base, head]):
        raise ValueError("Checkout does not match the final PR merge candidate")
    number, run_id = env.get("PR_NUMBER", ""), env.get("GITHUB_RUN_ID", "")
    if not all(re.fullmatch(r"[1-9][0-9]*", value) for value in (number, run_id)):
        raise ValueError("Final verification requires a PR and workflow run number")
    title = f"Desktop final #{number} {base} {head}"
    previous = lookup_candidate(env["GITHUB_REPOSITORY"], title, head, int(run_id))
    if previous:
        return {"route": "reused", "previous_run": previous}
    # The base is a verified parent, so the diff here covers the actual merged tree.
    return plan("pull_request", base, merge, root)


def admit(route, previous_run, planned, pty, frontend, native, package):
    if planned != "success":
        return False
    results = (pty, frontend, native, package)
    if route == "reused":
        return re.fullmatch(r"[1-9][0-9]*", previous_run) is not None and results == ("skipped",) * 4
    if previous_run:
        return False
    return ((route == "docs" and results == ("skipped",) * 4)
            or (route == "full" and results == ("success",) * 4))


def main():
    if sys.argv[1:] == ["plan"]:
        selected = final_plan(os.environ)
        print(json.dumps(selected, sort_keys=True))
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            for name, value in selected.items():
                output.write(name + "=" + value + "\n")
        return 0
    if sys.argv[1:] == ["gate"]:
        keys = ["ROUTE", "PREVIOUS_RUN", "PLAN_RESULT", "LINUX_PTY_RESULT", "FRONTEND_RESULT", "NATIVE_RESULT", "PACKAGE_RESULT"]
        allowed = admit(*(os.environ.get(key, "") for key in keys))
        print("selected CI route passed" if allowed else "selected CI route did not pass")
        return 0 if allowed else 1
    raise SystemExit("expected plan or gate")


if __name__ == "__main__":
    raise SystemExit(main())
