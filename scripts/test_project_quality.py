"""Author: Jeff.Liu. Keep project gates explicit and prevent coverage dilution."""
import json
import importlib.util
from pathlib import Path
import shlex
import unittest

ROOT = Path(__file__).resolve().parents[1]


class ProjectQualityTests(unittest.TestCase):
    def test_frozen_mutation_campaign_is_bound_to_current_repository_sources(self):
        script = ROOT / "scripts/project_mutation.py"
        spec = importlib.util.spec_from_file_location("project_mutation_quality", script)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        campaign = module.load_campaign(ROOT, ROOT / "docs/00_standards/rust-mutations.json")
        self.assertEqual(campaign["tool_version"], "27.1.0")

    def test_native_policy_collects_the_whole_crate_and_enforces_85(self):
        path = ROOT / "docs/00_standards/test-commands.yml"
        content = path.read_text() if path.exists() else ""
        coverage = next((line.partition(":")[2].strip() for line in content.splitlines()
                         if line.startswith("coverage:")), "")
        self.assertEqual(shlex.split(coverage), ["python3", "scripts/native-coverage.py"])
        runner = (ROOT / "scripts/native-coverage.py").read_text()
        for option in ['"--no-cfg-coverage"', '"--workspace"', '"--locked"', '"--fail-under-lines=85"']:
            self.assertIn(option, runner)
        for option in ["--exclude", "--ignore-filename-regex", "--no-clean"]:
            self.assertNotIn(option, runner)

    def test_quality_target_is_explicit(self):
        path = ROOT / "docs/00_standards/quality-targets.yml"
        self.assertEqual(path.read_text().strip() if path.exists() else "", "coverage: 85")

    def test_existing_frontend_gates_are_preserved(self):
        config = json.loads((ROOT / "apps/desktop/package.json").read_text())
        argv = shlex.split(config["scripts"]["test:coverage"])
        for flag in ["--test-coverage-lines=95", "--test-coverage-branches=90",
                     "--test-coverage-functions=95", "--test-coverage-include=src/*.ts"]:
            self.assertIn(flag, argv)

    def test_ci_uses_fresh_native_coverage_with_an_isolated_target(self):
        content = (ROOT / ".github/workflows/ci.yml").read_text()
        self.assertIn("releases/download/v0.9.1/cargo-llvm-cov-aarch64-apple-darwin.tar.gz", content)
        self.assertIn("llvm-tools-preview", content)
        self.assertIn("CARGO_LLVM_COV_TARGET_DIR:", content)
        self.assertIn("python3 ../../scripts/native-coverage.py", content)


if __name__ == "__main__":
    unittest.main()
