"""Regression tests for scripts/validate_transcripts.py (stdlib only, Python 3.10+ compatible)."""

import json
import os
import subprocess
import sys
import tempfile
import unittest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(REPO_ROOT, "scripts"))
import validate_transcripts as vt  # noqa: E402

VALID_TRANSCRIPT = (
    "0:00:00.0 --> 0:00:05.0\n"
    "Welcome to this episode about Bitcoin self-custody and verification.\n\n"
    "0:00:05.0 --> 0:00:10.0\n"
    "Hardware wallets help holders verify transactions offline.\n\n"
    "0:00:10.0 --> 0:00:15.0\n"
    "Thanks for listening to this short technical overview.\n"
)

MULTILINGUAL_TRANSCRIPT = (
    "0:00:00.0 --> 0:00:05.0\n"
    "Über Bitcoin-Verwahrung, café, naïve, 日本語, العربية, and Русский текст.\n\n"
    "0:00:05.0 --> 0:00:10.0\n"
    "Valid multilingual UTF-8 characters must always pass without error.\n\n"
    "0:00:10.0 --> 0:00:15.0\n"
    "Zweiter Abschnitt mit Umlauten äöüß und Sonderzeichen €£¥.\n"
)


class TestValidateTranscriptsReplacementChar(unittest.TestCase):
    def setUp(self):
        self._orig_root = vt.ROOT
        self._orig_cache = dict(vt._queue_cache)
        self.td = tempfile.TemporaryDirectory()
        vt.ROOT = self.td.name
        vt._queue_cache.clear()
        os.makedirs(os.path.join(self.td.name, "queue", "shows"), exist_ok=True)
        os.makedirs(os.path.join(self.td.name, "transcripts", "999"), exist_ok=True)
        with open(os.path.join(self.td.name, "queue", "shows.json"), "w", encoding="utf-8") as fh:
            json.dump([{"show_id": "999", "name": "Test Show"}], fh)
        with open(os.path.join(self.td.name, "queue", "shows", "999.json"), "w", encoding="utf-8") as fh:
            json.dump(
                {
                    "show_id": "999",
                    "episodes": [
                        {"episode_id": "999-clean"},
                        {"episode_id": "999-single"},
                        {"episode_id": "999-multi"},
                        {"episode_id": "999-i18n"},
                        {"episode_id": "999-badts"},
                    ],
                },
                fh,
            )

    def tearDown(self):
        vt.ROOT = self._orig_root
        vt._queue_cache.clear()
        vt._queue_cache.update(self._orig_cache)
        self.td.cleanup()

    def _write(self, ep_id, content):
        rel = f"transcripts/999/{ep_id}.txt"
        with open(os.path.join(self.td.name, rel), "w", encoding="utf-8") as fh:
            fh.write(content)
        return rel

    def test_clean_transcript_passes(self):
        rel = self._write("999-clean", VALID_TRANSCRIPT)
        errs, warns = vt.validate(rel)
        self.assertEqual(errs, [])

    def test_multilingual_unicode_passes(self):
        rel = self._write("999-i18n", MULTILINGUAL_TRANSCRIPT)
        errs, warns = vt.validate(rel)
        self.assertEqual(errs, [])

    def test_single_replacement_char_errors_in_explicit_mode(self):
        rel = self._write("999-single", VALID_TRANSCRIPT.replace("Hardware", "Hard\ufffdware"))
        errs, warns = vt.validate(rel, warn_on_replacement_char=False)
        self.assertEqual(len(errs), 1)
        self.assertIn("1 Unicode replacement character(s) (U+FFFD)", errs[0])
        self.assertIn("line 5", errs[0])
        self.assertIn("0:00:05.0", errs[0])

    def test_multiple_replacement_chars_report_count_and_first_location(self):
        corrupted = (
            VALID_TRANSCRIPT
            .replace("Bitcoin", "Bit\ufffd\ufffdcoin")
            .replace("offline", "off\ufffdline")
        )
        rel = self._write("999-multi", corrupted)
        errs, warns = vt.validate(rel, warn_on_replacement_char=False)
        self.assertEqual(len(errs), 1)
        self.assertIn("3 Unicode replacement character(s) (U+FFFD) across 2 line(s)", errs[0])
        self.assertIn("line 2", errs[0])
        self.assertIn("0:00:00.0", errs[0])

    def test_all_mode_warns_without_failing_push_workflow(self):
        rel = self._write("999-single", VALID_TRANSCRIPT.replace("Hardware", "Hard\ufffdware"))
        errs, warns = vt.validate(rel, warn_on_replacement_char=True)
        self.assertEqual(errs, [])
        self.assertTrue(any("U+FFFD" in w for w in warns))

    def test_existing_error_case_still_fails(self):
        bad = "0:00:10.0 --> 0:00:01.0\nBackwards timestamps should still fail.\n"
        rel = self._write("999-badts", bad)
        errs, _ = vt.validate(rel, warn_on_replacement_char=True)
        self.assertTrue(len(errs) > 0)

    def test_cli_explicit_file_vs_all_mode(self):
        script_copy = os.path.join(self.td.name, "scripts", "validate_transcripts.py")
        os.makedirs(os.path.dirname(script_copy), exist_ok=True)
        with open(os.path.join(REPO_ROOT, "scripts", "validate_transcripts.py"), "r", encoding="utf-8") as src:
            with open(script_copy, "w", encoding="utf-8") as dst:
                dst.write(src.read())
        rel = self._write("999-single", VALID_TRANSCRIPT.replace("Hardware", "Hard\ufffdware"))
        # Explicit file mode (PR workflow) -> exit 1
        r_explicit = subprocess.run([sys.executable, script_copy, rel], cwd=self.td.name, capture_output=True, text=True)
        self.assertEqual(r_explicit.returncode, 1)
        self.assertIn("error:", r_explicit.stdout)
        self.assertIn("U+FFFD", r_explicit.stdout)
        # --all mode (push workflow) -> exit 0 with warning
        r_all = subprocess.run([sys.executable, script_copy, "--all"], cwd=self.td.name, capture_output=True, text=True)
        self.assertEqual(r_all.returncode, 0)
        self.assertIn("warning:", r_all.stdout)
        self.assertIn("U+FFFD", r_all.stdout)


if __name__ == "__main__":
    unittest.main()
