"""Author: Jeff.Liu. CI verifies the discovered Python test identities."""
from io import StringIO
import unittest

from scripts.ci_python_suite import run_suite


class SuiteAuditTests(unittest.TestCase):
    def run_cases(self, suite, modules=None):
        return run_suite(suite, stream=StringIO(), expected_modules=modules)

    def test_every_discovered_case_runs_once(self):
        class Fixture(unittest.TestCase):
            def test_first(self):
                pass

            def test_second(self):
                pass

        suite = unittest.defaultTestLoader.loadTestsFromTestCase(Fixture)
        self.assertTrue(self.run_cases(suite))

    def test_empty_duplicate_and_omitted_tests_fail(self):
        class Fixture(unittest.TestCase):
            def test_case(self):
                pass

        class OmitDuringRun(unittest.TestSuite):
            def run(self, result, debug=False):
                return result

        for suite in [unittest.TestSuite(), unittest.TestSuite([Fixture("test_case")] * 2),
                      OmitDuringRun([Fixture("test_case")])]:
            with self.subTest(suite=suite):
                self.assertFalse(self.run_cases(suite))

    def test_unexpected_skip_failure_and_missing_module_fail(self):
        class Fixture(unittest.TestCase):
            @unittest.skip("unavailable")
            def test_skipped(self):
                pass

            def test_failure(self):
                self.fail("failure in the test")

            def test_pass(self):
                pass

        for name in ("test_skipped", "test_failure"):
            self.assertFalse(self.run_cases(unittest.TestSuite([Fixture(name)])))
        self.assertFalse(self.run_cases(unittest.TestSuite([Fixture("test_pass")]), {"missing_module"}))
