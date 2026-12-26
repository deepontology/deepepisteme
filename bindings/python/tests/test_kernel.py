"""Tests for the DeepEpisteme Python client."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import deepepisteme
from deepepisteme import (
    CheckResult,
    DeepEpistemeKernel,
    EncodingCheckResult,
    KernelError,
    KernelNotFoundError,
    canonical_hash,
    canonical_project,
    check,
    encoding_check,
    find_kernel_binary,
    version,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
RURITANIA_DATA = REPO_ROOT / "examples" / "ruritania" / "data"

FIXTURE_DATA = {
    "meta": {
        "generated": "2026-11-12T03:04:05.000Z",
        "jurisdiction": "Ruritania",
        "shippedKB": 412,
        "datasetKB": 233,
        "datasetHash": "not-the-real-one",
    },
    "people": [
        {
            "id": "vodrik",
            "name_en": "Aleks Vodrik",
            "tagline": "Held the interior ministry through two constitutions",
            "timeline": [{"from": 1956, "to": 1961}],
        },
        {
            "id": "halbeck",
            "name_en": "Mira Halbeck",
            "tagline": "A judge who outlasted three governments",
            "timeline": [{"from": 1961, "to": 1974}],
        },
    ],
    "institutions": [
        {
            "id": "ministry-interior",
            "name_en": "Ministry of the Interior",
            "timeline": [{"from": 1949, "to": 1980}],
        }
    ],
}
FIXTURE_HASH = "6f871500a91f180c28af75b6c47b2da5be99ccd675993b03b23aa49dc605f90d"
FIXTURE_DROPS = [
    "people[].timeline",
    "institutions[].timeline",
    "meta.shippedKB",
    "meta.datasetKB",
]


class KernelTestCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.binary = find_kernel_binary()
        cls.kernel = DeepEpistemeKernel(cls.binary)

    def test_binary_resolution(self) -> None:
        self.assertTrue(self.binary.is_file())
        self.assertTrue(os.access(self.binary, os.X_OK))
        self.assertEqual(find_kernel_binary(self.binary), self.binary.resolve())

    def test_explicit_missing_binary_raises_not_found(self) -> None:
        missing = "/nonexistent/deepepisteme-kernel"
        with self.assertRaises(KernelNotFoundError):
            find_kernel_binary(missing)
        with self.assertRaises(KernelError):
            DeepEpistemeKernel(missing)

    def test_env_binary_resolution_and_missing_error(self) -> None:
        with mock.patch.dict(
            os.environ, {"DEEPEPISTEME_KERNEL_BIN": str(self.binary)}
        ):
            self.assertEqual(find_kernel_binary(), self.binary.resolve())
        with mock.patch.dict(
            os.environ, {"DEEPEPISTEME_KERNEL_BIN": "/nonexistent/kernel-bin"}
        ):
            with self.assertRaises(KernelNotFoundError):
                find_kernel_binary()

    def test_version(self) -> None:
        reported = self.kernel.version()
        self.assertEqual(reported, "deepepisteme-kernel 2.3.0")
        self.assertEqual(version(), reported)
        self.assertEqual(deepepisteme.__version__, "2.3.0")

    def test_canonical_hash_key_order_invariance(self) -> None:
        first = self.kernel.canonical_hash({"b": 1, "a": 2})
        second = self.kernel.canonical_hash({"a": 2, "b": 1})
        self.assertEqual(first, second)
        self.assertEqual(len(first), 64)
        int(first, 16)

        nested_a = {"z": {"b": [3, 1, 2], "a": 2}, "a": 1}
        nested_b = {"a": 1, "z": {"a": 2, "b": [3, 1, 2]}}
        self.assertEqual(
            self.kernel.canonical_hash(nested_a),
            self.kernel.canonical_hash(nested_b),
        )

    def test_canonical_hash_matches_kernel_fixture(self) -> None:
        digest = self.kernel.canonical_hash(FIXTURE_DATA, drops=FIXTURE_DROPS)
        self.assertEqual(digest, FIXTURE_HASH)

    def test_canonical_hash_from_file_and_json_text(self) -> None:
        payload = {"b": [1, 2], "a": {"y": 2, "x": 1}}
        expected = self.kernel.canonical_hash(payload)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "dataset.json"
            path.write_text(json.dumps(payload), encoding="utf-8")
            self.assertEqual(self.kernel.canonical_hash(path), expected)
            self.assertEqual(self.kernel.canonical_hash(str(path)), expected)
        self.assertEqual(self.kernel.canonical_hash(json.dumps(payload)), expected)

    def test_canonical_hash_drops(self) -> None:
        dropped = {"a": 1, "b": 2, "nested": [{"x": 1, "keep": True}]}
        kept = {"a": 1, "nested": [{"keep": True}]}
        self.assertEqual(
            self.kernel.canonical_hash(dropped, drops=["b", "nested[].x"]),
            self.kernel.canonical_hash(kept),
        )

    def test_canonical_project_sorts_and_drops(self) -> None:
        projected = self.kernel.canonical_project(
            {
                "b": 2,
                "a": 1,
                "meta": {"generated": "2030-01-02T03:04:05.000Z", "x": True},
            },
            drops=["b"],
        )
        parsed = json.loads(projected)
        self.assertEqual(parsed, {"a": 1, "meta": {"generated": "1970-01-01T00:00:00.000Z", "x": True}})
        self.assertLess(projected.index('"a"'), projected.index('"meta"'))
        self.assertIn('"generated": "1970-01-01T00:00:00.000Z"', projected)
        self.assertNotIn('"b"', projected)

    def test_canonical_project_fixture_drops(self) -> None:
        projected = self.kernel.canonical_project(FIXTURE_DATA, drops=FIXTURE_DROPS)
        self.assertTrue(projected.endswith("\n"))
        self.assertNotIn("timeline", projected)
        self.assertNotIn("shippedKB", projected)
        self.assertIn("\"generated\": \"1970-01-01T00:00:00.000Z\"", projected)
        institutions = projected.index('"institutions"')
        meta = projected.index('"meta"')
        people = projected.index('"people"')
        self.assertTrue(institutions < meta < people)

    def test_canonical_errors_raise(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bad_json = Path(tmp) / "bad.json"
            bad_json.write_text("{not valid json", encoding="utf-8")
            with self.assertRaises(KernelError) as bad_ctx:
                self.kernel.canonical_hash(bad_json)
            self.assertEqual(bad_ctx.exception.returncode, 2)
            with self.assertRaises(KernelError):
                self.kernel.canonical_project(bad_json)

        with self.assertRaises(KernelError):
            self.kernel.canonical_hash(Path("/nonexistent/nope.json"))
        with self.assertRaises(KernelError):
            self.kernel.canonical_hash(FIXTURE_DATA, drops=["meta..x"])
        with self.assertRaises(KernelError):
            self.kernel.canonical_hash(object())

    def test_encoding_check_clean(self) -> None:
        result = self.kernel.encoding_check("Caf\u00e9 ferm\u00e9\n")
        self.assertIsInstance(result, EncodingCheckResult)
        self.assertTrue(result.ok)
        self.assertEqual(result.exit_code, 0)
        self.assertEqual(result.findings, [])
        self.assertEqual(result.details, [])

    def test_encoding_check_mojibake(self) -> None:
        result = self.kernel.encoding_check("- id: x\n  title: caf\u00c3\u00a9\n")
        self.assertIsInstance(result, EncodingCheckResult)
        self.assertFalse(result.ok)
        self.assertEqual(result.exit_code, 1)
        self.assertEqual(len(result.findings), 1)
        detail = result.findings[0]["detail"]
        self.assertIn("decodes to", detail)
        self.assertEqual(result.details, [detail])
        self.assertIn("decodes to", result.raw_output)

    def test_encoding_check_json_text(self) -> None:
        result = self.kernel.encoding_check('{\n  "title": "caf\u00c3\u00a9"\n}\n')
        self.assertFalse(result.ok)
        self.assertEqual(result.exit_code, 1)
        self.assertTrue(any("decodes to" in item for item in result.details))

    def test_check_ruritania_is_clean(self) -> None:
        self.assertTrue(RURITANIA_DATA.is_dir(), RURITANIA_DATA)
        result = self.kernel.check(
            RURITANIA_DATA,
            cutoff="2026-06-01",
            langs=["en", "fr"],
        )
        self.assertIsInstance(result, CheckResult)
        self.assertTrue(result.ok, result.findings)
        self.assertEqual(result.exit_code, 0)
        self.assertEqual(result.errors, [])
        self.assertEqual(result.error_count, 0)
        self.assertIsInstance(json.loads(result.raw_output), list)

        module_result = check(RURITANIA_DATA, cutoff="2026-06-01")
        self.assertTrue(module_result.ok, module_result.findings)

    def test_check_reports_error_findings(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            (data_dir / "positions.yaml").write_text(
                "- id: pos-x\n  role: role-x\n  holder: person-x\n  sources: []\n",
                encoding="utf-8",
            )
            result = self.kernel.check(data_dir, cutoff="2026-06-01")
        self.assertFalse(result.ok)
        self.assertEqual(result.exit_code, 1)
        self.assertGreaterEqual(result.error_count, 1)
        errors = [item for item in result.errors if item.get("rule") == "V12"]
        self.assertEqual(len(errors), 1)
        finding = errors[0]
        self.assertEqual(finding["severity"], "error")
        self.assertEqual(finding["record"], {"kind": "position", "id": "pos-x"})
        self.assertIn("source", finding["message"])

    def test_check_usage_and_io_errors_raise(self) -> None:
        with self.assertRaises(KernelError) as ctx:
            self.kernel.check(Path("/nonexistent/data-dir"))
        self.assertEqual(ctx.exception.returncode, 2)
        self.assertIn("cannot access", str(ctx.exception))

        with self.assertRaises(KernelError) as cutoff_ctx:
            self.kernel.check(RURITANIA_DATA, cutoff="2026-13-01")
        self.assertEqual(cutoff_ctx.exception.returncode, 2)

        with self.assertRaises(KernelError):
            self.kernel.check(RURITANIA_DATA, langs=[])

    def test_module_level_shortcuts(self) -> None:
        self.assertEqual(canonical_hash({"b": 1, "a": 2}), canonical_hash({"a": 2, "b": 1}))
        self.assertEqual(
            json.loads(canonical_project({"b": 1, "a": 2})),
            {"a": 2, "b": 1},
        )
        result = encoding_check("plain ASCII text")
        self.assertTrue(result.ok)
        self.assertEqual(result.exit_code, 0)
        self.assertTrue(version().startswith("deepepisteme-kernel "))


if __name__ == "__main__":
    unittest.main()
