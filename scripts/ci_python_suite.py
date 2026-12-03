"""Author: Jeff.Liu. Check that each planned Python test runs exactly once."""
from collections import Counter
import json
from pathlib import Path
import sys
import unittest


SCRIPTS = Path(__file__).resolve().parent


def cases(suite):
    for test in suite:
        if isinstance(test, unittest.TestSuite):
            yield from cases(test)
        else:
            yield test


def run_suite(suite, *, stream, expected_modules=None):
    expected = Counter(test.id() for test in cases(suite))
    if not expected or any(count != 1 for count in expected.values()):
        print("Python test discovery must find unique, nonempty test identities", file=stream)
        return False
    if expected_modules is not None:
        discovered = {name.split('.', 1)[0] for name in expected}
        if discovered != expected_modules:
            print(f"Python test modules differ: {sorted(discovered ^ expected_modules)}", file=stream)
            return False
    actual = Counter()

    class Result(unittest.TextTestResult):
        def startTest(self, test):
            actual[test.id()] += 1
            super().startTest(test)

    result = unittest.TextTestRunner(stream=stream, verbosity=2, resultclass=Result).run(suite)
    print(json.dumps({"python_expected": len(expected), "python_executed": result.testsRun,
                      "python_skipped": len(result.skipped), "python_expected_failures": len(result.expectedFailures),
                      "missing": sorted((expected - actual).elements()),
                      "unexpected": sorted((actual - expected).elements())}), file=stream)
    return result.wasSuccessful() and not result.skipped and not result.expectedFailures and actual == expected


def main(names):
    loader = unittest.TestLoader()
    if names:
        return run_suite(loader.loadTestsFromNames(names), stream=sys.stderr)
    modules = {path.stem for path in SCRIPTS.glob("test_*.py")}
    return run_suite(loader.discover(str(SCRIPTS), pattern="test_*.py"), stream=sys.stderr, expected_modules=modules)


if __name__ == "__main__":
    raise SystemExit(0 if main(sys.argv[1:]) else 1)
