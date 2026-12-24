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




def _fmt_ts(ds):
    """Format exact integer tenths of a second as H:MM:SS.d."""
    h, rem = divmod(ds, 36000)
    m, rem = divmod(rem, 600)
    s, d = divmod(rem, 10)
    return f"{h}:{m:02d}:{s:02d}.{d}"


def _make_cue(start_ds, end_ds, text):
    return f"{_fmt_ts(start_ds)} --> {_fmt_ts(end_ds)}\n{text}"


def _distinct_text(i):
    topics = [
        "monetary policy and scarcity", "hardware signing devices", "lightning channel liquidity",
        "mining difficulty epochs", "mempool fee estimation", "multisig inheritance planning",
        "utxo consolidation timing", "taproot script spending", "node validation rules",
        "cold storage backups", "block propagation latency", "stratum mining pools",
        "timechain auditability", "silent payment addresses", "miniscript policy design",
        "fee sniping mitigation", "compact block relay", "coinjoin privacy tradeoffs",
        "psbt workflow tooling", "seed phrase metal plates",
    ]
    verbs = ["explains", "examines", "reviews", "compares", "unpacks", "traces", "covers", "details"]
    speakers = ["Alice", "Bob", "Carol", "Dave", "Eve", "Frank", "Grace", "Heidi", "Ivan", "Judy", "Karl"]
    return f"{speakers[i % len(speakers)]} {verbs[i % len(verbs)]} {topics[i % len(topics)]} in part {i + 1} with concrete examples."


def _build_clean_padding(n, start_ds=0, step_ds=50):
    """Build n non-overlapping, non-sparse, genuinely distinct cues."""
    out = []
    t = start_ds
    for i in range(n):
        out.append(_make_cue(t, t + step_ds, _distinct_text(i)))
        t += step_ds
    return out, t


class TestValidateTranscriptsQualityWarnings(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.orig_root = vt.ROOT
        vt.ROOT = self.td.name
        vt._queue_cache.clear()
        os.makedirs(os.path.join(self.td.name, "queue", "shows"), exist_ok=True)
        os.makedirs(os.path.join(self.td.name, "transcripts", "999"), exist_ok=True)
        with open(os.path.join(self.td.name, "queue", "shows.json"), "w", encoding="utf-8") as f:
            json.dump([{"show_id": "999", "name": "Test Show"}], f)
        self._episode_ids = [
            "999-sparse-below", "999-sparse-at-ok", "999-sparse-at-warn",
            "999-sparse-above-warn", "999-sparse-above-ok", "999-sparse-multiline-ok",
            "999-sparse-multiline-warn", "999-sparse-float", "999-sparse-multi",
            "999-ov-touching", "999-ov-count-below", "999-ov-ratio-below",
            "999-ov-exact", "999-ov-above", "999-ov-nested", "999-ov-zero-excl",
            "999-zero-one", "999-zero-many", "999-zero-norm60",
            "999-neg-slack", "999-neg-err",
            "999-tiny-0", "999-tiny-1", "999-tiny-2",
            "999-loop-29", "999-loop-30", "999-phrase-5", "999-diversity",
            "999-html", "999-nul", "999-bom-ctrl", "999-backwards", "999-notext",
            "999-warn-only", "999-short-warn",
        ]
        with open(os.path.join(self.td.name, "queue", "shows", "999.json"), "w", encoding="utf-8") as f:
            json.dump({"episodes": [{"episode_id": eid} for eid in self._episode_ids]}, f)

    def tearDown(self):
        vt.ROOT = self.orig_root
        vt._queue_cache.clear()
        self.td.cleanup()

    def _write(self, ep_id, content, binary=False):
        rel = f"transcripts/999/{ep_id}.txt"
        full = os.path.join(self.td.name, rel)
        if binary:
            with open(full, "wb") as f:
                f.write(content)
        else:
            with open(full, "w", encoding="utf-8") as f:
                f.write(content)
        return rel

    # --- Sparse cue boundary tests ---

    def test_sparse_below_duration_threshold_no_warning(self):
        cues, t = _build_clean_padding(20)
        cues.append(_make_cue(t, t + 99, "Brief music."))  # 9.9s < 10.0s
        errs, warns = vt.validate(self._write("999-sparse-below", "\n\n".join(cues) + "\n"))
        self.assertEqual(errs, [])
        self.assertFalse(any("sparse cues" in w for w in warns))

    def test_sparse_at_duration_threshold_exact_one_wps_no_warning(self):
        cues, t = _build_clean_padding(20)
        cues.append(_make_cue(t, t + 100, "one two three four five six seven eight nine ten"))  # 10.0s, 10 words = 1.0 wps
        errs, warns = vt.validate(self._write("999-sparse-at-ok", "\n\n".join(cues) + "\n"))
        self.assertEqual(errs, [])
        self.assertFalse(any("sparse cues" in w for w in warns))

    def test_sparse_at_duration_threshold_below_one_wps_warns(self):
        cues, t = _build_clean_padding(20)
        cues.append(_make_cue(t, t + 100, "one two three four five six seven eight nine"))  # 10.0s, 9 words = 0.9 wps
        errs, warns = vt.validate(self._write("999-sparse-at-warn", "\n\n".join(cues) + "\n"))
        self.assertEqual(errs, [])
        sw = [w for w in warns if w.startswith("sparse cues:")]
        self.assertEqual(len(sw), 1)
        self.assertIn("1 cue(s)", sw[0])
        self.assertIn("block 21 at", sw[0])
        self.assertIn("music, silence, or language", sw[0])

    def test_sparse_above_duration_threshold_boundaries(self):
        cues, t = _build_clean_padding(20)
        cues_w = cues + [_make_cue(t, t + 101, "one two three four five six seven eight nine ten")]  # 10.1s, 10 words < 1.0 wps
        errs, warns = vt.validate(self._write("999-sparse-above-warn", "\n\n".join(cues_w) + "\n"))
        self.assertEqual(errs, [])
        self.assertEqual(len([w for w in warns if w.startswith("sparse cues:")]), 1)

        cues_ok = cues + [_make_cue(t, t + 101, "one two three four five six seven eight nine ten eleven")]  # 10.1s, 11 words >= 1.0 wps
        errs2, warns2 = vt.validate(self._write("999-sparse-above-ok", "\n\n".join(cues_ok) + "\n"))
        self.assertEqual(errs2, [])
        self.assertEqual([w for w in warns2 if w.startswith("sparse cues:")], [])

    def test_sparse_multiline_word_counting(self):
        cues, t = _build_clean_padding(20)
        ok_body = "one two three\nfour five six\nseven eight nine ten"
        errs, warns = vt.validate(self._write("999-sparse-multiline-ok", "\n\n".join(cues + [_make_cue(t, t + 100, ok_body)]) + "\n"))
        self.assertEqual(errs, [])
        self.assertFalse(any("sparse cues" in w for w in warns))

        warn_body = "one two three\nfour five six\nseven eight nine"
        errs2, warns2 = vt.validate(self._write("999-sparse-multiline-warn", "\n\n".join(cues + [_make_cue(t, t + 100, warn_body)]) + "\n"))
        self.assertEqual(errs2, [])
        self.assertEqual(len([w for w in warns2 if w.startswith("sparse cues:")]), 1)

    def test_sparse_float_rounding_exact_tenths(self):
        cues, _ = _build_clean_padding(20, start_ds=0, step_ds=5)
        # 0:00:10.1 --> 0:00:20.1 is exact 10.0s (in IEEE float, 20.1 - 10.1 == 9.999999999999998)
        cues.append("0:00:10.1 --> 0:00:20.1\nsecret transcript text nine words only here now please")
        errs, warns = vt.validate(self._write("999-sparse-float", "\n\n".join(cues) + "\n"))
        self.assertEqual(errs, [])
        sw = [w for w in warns if w.startswith("sparse cues:")]
        self.assertEqual(len(sw), 1)
        self.assertNotIn("secret transcript text", sw[0])

    def test_sparse_capped_at_one_warning_and_two_examples(self):
        cues, t = _build_clean_padding(20)
        for k in range(5):
            cues.append(_make_cue(t + k * 200, t + k * 200 + 150, f"unique secret phrase {k}"))
        errs, warns = vt.validate(self._write("999-sparse-multi", "\n\n".join(cues) + "\n"))
        self.assertEqual(errs, [])
        sw = [w for w in warns if w.startswith("sparse cues:")]
        self.assertEqual(len(sw), 1)
        self.assertIn("5 cue(s)", sw[0])
        self.assertEqual(sw[0].count("block "), 2)
        self.assertNotIn("unique secret phrase", sw[0])

    # --- Overlap boundary tests ---

    def test_overlap_touching_boundaries_not_counted(self):
        cues, _ = _build_clean_padding(30, start_ds=0, step_ds=50)
        errs, warns = vt.validate(self._write("999-ov-touching", "\n\n".join(cues) + "\n"))
        self.assertEqual(errs, [])
        self.assertFalse(any("high cue overlap" in w for w in warns))

    def test_overlap_below_count_threshold_no_warning(self):
        # 10 valid adjacent pairs, 9 overlapping (90% >= 20% but 9 < 10)
        cues = []
        for i in range(11):
            start = i * 20
            end = start + (30 if i < 9 else 20)
            cues.append(_make_cue(start, end, _distinct_text(i)))
        errs, warns = vt.validate(self._write("999-ov-count-below", "\n\n".join(cues) + "\n"))
        self.assertEqual(errs, [])
        self.assertFalse(any("high cue overlap" in w for w in warns))

    def test_overlap_below_ratio_threshold_no_warning(self):
        # 51 valid adjacent pairs, 10 overlapping (19.6% < 20%)
        cues = []
        for i in range(52):
            start = i * 30
            end = start + (40 if i < 10 else 30)
            cues.append(_make_cue(start, end, _distinct_text(i)))
        errs, warns = vt.validate(self._write("999-ov-ratio-below", "\n\n".join(cues) + "\n"))
        self.assertEqual(errs, [])
        self.assertFalse(any("high cue overlap" in w for w in warns))

    def test_overlap_at_exact_threshold_warns(self):
        # 50 valid adjacent pairs, 10 overlapping (20.0%)
        cues = []
        for i in range(51):
            start = i * 30
            end = start + (40 if i < 10 else 30)
            cues.append(_make_cue(start, end, _distinct_text(i)))
        errs, warns = vt.validate(self._write("999-ov-exact", "\n\n".join(cues) + "\n"))
        self.assertEqual(errs, [])
        ow = [w for w in warns if w.startswith("high cue overlap:")]
        self.assertEqual(len(ow), 1)
        self.assertIn("10/50 (20.0%)", ow[0])
        self.assertIn("rolling captions", ow[0])
        self.assertEqual(ow[0].count("block "), 2)

    def test_overlap_above_threshold_warns(self):
        # 50 valid adjacent pairs, 11 overlapping (22.0%)
        cues = []
        for i in range(51):
            start = i * 30
            end = start + (40 if i < 11 else 30)
            cues.append(_make_cue(start, end, _distinct_text(i)))
        errs, warns = vt.validate(self._write("999-ov-above", "\n\n".join(cues) + "\n"))
        self.assertEqual(errs, [])
        ow = [w for w in warns if w.startswith("high cue overlap:")]
        self.assertEqual(len(ow), 1)
        self.assertIn("11/50 (22.0%)", ow[0])

    def test_overlap_nested_intervals_counted(self):
        # 10 nested pairs out of 20 valid pairs (50%)
        cues = []
        t = 0
        for i in range(10):
            cues.append(_make_cue(t, t + 90, _distinct_text(2 * i)))
            cues.append(_make_cue(t + 10, t + 40, _distinct_text(2 * i + 1)))
            t += 100
        cues.append(_make_cue(t, t + 30, "Final closing segment with distinct wording for padding."))
        errs, warns = vt.validate(self._write("999-ov-nested", "\n\n".join(cues) + "\n"))
        self.assertEqual(errs, [])
        ow = [w for w in warns if w.startswith("high cue overlap:")]
        self.assertEqual(len(ow), 1)
        self.assertIn("10/20 (50.0%)", ow[0])

    def test_overlap_excludes_zero_duration_from_numerator_and_denominator(self):
        # 10 zero-duration cues interleaved with 15 normal non-overlapping cues -> 0 overlaps, no overlap warning
        cues = []
        t = 0
        for i in range(15):
            cues.append(_make_cue(t, t + 50, _distinct_text(i)))
            if i < 10:
                cues.append(_make_cue(t + 20, t + 20, f"Zero duration marker {i} inside interval."))
            t += 50
        errs, warns = vt.validate(self._write("999-ov-zero-excl", "\n\n".join(cues) + "\n"))
        self.assertEqual(errs, [])
        self.assertFalse(any("high cue overlap" in w for w in warns))
        zw = [w for w in warns if w.startswith("zero-duration cues:")]
        self.assertEqual(len(zw), 1)
        self.assertIn("10 cue(s)", zw[0])

    # --- Zero-duration & negative-duration tests ---

    def test_zero_duration_isolated_single_cue_warns(self):
        cues, t = _build_clean_padding(20)
        cues.append(_make_cue(t, t, "Isolated zero duration cue."))
        errs, warns = vt.validate(self._write("999-zero-one", "\n\n".join(cues) + "\n"))
        self.assertEqual(errs, [])
        zw = [w for w in warns if w.startswith("zero-duration cues:")]
        self.assertEqual(len(zw), 1)
        self.assertIn("1 cue(s)", zw[0])
        self.assertIn("block 21 at", zw[0])

    def test_zero_duration_multiple_summarized_to_one_warning(self):
        cues, t = _build_clean_padding(20)
        for k in range(4):
            cues.append(_make_cue(t + k * 10, t + k * 10, f"Zero cue {k}."))
        errs, warns = vt.validate(self._write("999-zero-many", "\n\n".join(cues) + "\n"))
        self.assertEqual(errs, [])
        zw = [w for w in warns if w.startswith("zero-duration cues:")]
        self.assertEqual(len(zw), 1)
        self.assertIn("4 cue(s)", zw[0])
        self.assertEqual(zw[0].count("block "), 2)

    def test_zero_duration_normalized_60_seconds(self):
        cues, _ = _build_clean_padding(20, start_ds=0, step_ds=20)
        cues.append("0:00:60.0 --> 0:01:00.0\nNormalized sixty seconds equals one minute zero.")
        errs, warns = vt.validate(self._write("999-zero-norm60", "\n\n".join(cues) + "\n"))
        self.assertEqual(errs, [])
        zw = [w for w in warns if w.startswith("zero-duration cues:")]
        self.assertEqual(len(zw), 1)
        self.assertIn("block 21 at 0:00:60.0", zw[0])

    def test_negative_duration_handling_preserved(self):
        cues, t = _build_clean_padding(20)
        cues_slack = cues + [_make_cue(t + 5, t, "Slight rounding slip within 1.0s.")]
        errs, warns = vt.validate(self._write("999-neg-slack", "\n\n".join(cues_slack) + "\n"))
        self.assertEqual(errs, [])
        self.assertTrue(any("end is slightly before start" in w for w in warns))
        self.assertFalse(any("zero-duration cues" in w for w in warns))

        cues_err = cues + [_make_cue(t + 50, t, "Large negative duration beyond slack.")]
        errs2, warns2 = vt.validate(self._write("999-neg-err", "\n\n".join(cues_err) + "\n"))
        self.assertTrue(any("end is before start" in e for e in errs2))
        self.assertFalse(any("zero-duration cues" in w for w in warns2))

    # --- Empty & tiny input tests ---

    def test_empty_and_tiny_inputs(self):
        errs0, _ = vt.validate(self._write("999-tiny-0", "   \n"))
        self.assertTrue(any("empty" in e for e in errs0))

        errs1, _ = vt.validate(self._write("999-tiny-1", _make_cue(0, 50, "Only one cue here.") + "\n"))
        self.assertTrue(any("too little content" in e for e in errs1))

        cues2 = [_make_cue(0, 50, "First short cue."), _make_cue(50, 100, "Second short cue.")]
        errs2, _ = vt.validate(self._write("999-tiny-2", "\n\n".join(cues2) + "\n"))
        self.assertTrue(any("too little content" in e for e in errs2))

    # --- Existing ANY_RUN = 30 boundary & existing checks ---

    def test_any_run_29_passes_and_30_fails(self):
        # 29 repeated ordinary cues + 35 distinct cues -> 64 total (29/64 = 45.3% <= 50% diversity)
        pad, t = _build_clean_padding(35)
        rep29 = [_make_cue(t + i * 20, t + (i + 1) * 20, "Bitcoin block interval.") for i in range(29)]
        errs29, _ = vt.validate(self._write("999-loop-29", "\n\n".join(pad + rep29) + "\n"))
        self.assertEqual(errs29, [])

        rep30 = [_make_cue(t + i * 20, t + (i + 1) * 20, "Bitcoin block interval.") for i in range(30)]
        errs30, _ = vt.validate(self._write("999-loop-30", "\n\n".join(pad + rep30) + "\n"))
        self.assertTrue(any("hallucination loop" in e and "30 times" in e for e in errs30))

    def test_existing_validator_checks_preserved(self):
        # Bad path
        errs, _ = vt.validate("wrong/path.txt")
        self.assertTrue(any("path must be" in e for e in errs))
        # Unknown show & missing from queue
        errs, _ = vt.validate("transcripts/888/888-abc.txt")
        self.assertTrue(any("unknown show_id" in e for e in errs))
        errs, _ = vt.validate("transcripts/999/999-not-in-queue.txt")
        self.assertTrue(any("not in queue" in e for e in errs))
        # HTML tag
        cues, _ = _build_clean_padding(20)
        errs, _ = vt.validate(self._write("999-html", "\n\n".join(cues) + "\n<script>alert(1)</script>\n"))
        self.assertTrue(any("HTML/markup" in e for e in errs))
        # NUL byte
        errs, _ = vt.validate(self._write("999-nul", ("\n\n".join(cues) + "\x00\n").encode("utf-8"), binary=True))
        self.assertTrue(any("NUL bytes" in e for e in errs))
        # BOM + control char (warnings only)
        errs, warns = vt.validate(self._write("999-bom-ctrl", "\ufeff" + "\n\n".join(cues) + "\x07\n"))
        self.assertEqual(errs, [])
        self.assertTrue(any("BOM" in w for w in warns))
        self.assertTrue(any("control character" in w for w in warns))
        # Backwards start
        errs, _ = vt.validate(self._write("999-backwards", "\n\n".join(cues + [_make_cue(10, 20, "Backwards cue.")]) + "\n"))
        self.assertTrue(any("goes backwards" in e for e in errs))
        # Missing text
        errs, _ = vt.validate(self._write("999-notext", "\n\n".join(cues) + "\n\n0:02:00.0 --> 0:02:05.0\n"))
        self.assertTrue(any("no transcript text" in e for e in errs))
        # Classic hallucination phrase run = 5
        pad, t = _build_clean_padding(20)
        ph5 = [_make_cue(t + i * 20, t + (i + 1) * 20, "Thank you.") for i in range(5)]
        errs, _ = vt.validate(self._write("999-phrase-5", "\n\n".join(pad + ph5) + "\n"))
        self.assertTrue(any("hallucination loop" in e for e in errs))
        # Low diversity (> 50%)
        div = []
        for i in range(22):
            txt = "Repeated ordinary phrase." if i % 2 == 0 or i < 14 else f"Other unique phrase number {i}."
            div.append(_make_cue(i * 20, (i + 1) * 20, txt))
        errs, _ = vt.validate(self._write("999-diversity", "\n\n".join(div) + "\n"))
        self.assertTrue(any("low diversity" in e for e in errs))
        # Short warning (< 20 cues, >= 3 cues and >= 10 words)
        short, _ = _build_clean_padding(5)
        errs, warns = vt.validate(self._write("999-short-warn", "\n\n".join(short) + "\n"))
        self.assertEqual(errs, [])
        self.assertTrue(any("little content" in w for w in warns))

    # --- CLI modes: explicit, --changed, --all ---

    def test_cli_modes_warnings_never_fail(self):
        script_copy = os.path.join(self.td.name, "scripts", "validate_transcripts.py")
        os.makedirs(os.path.dirname(script_copy), exist_ok=True)
        with open(os.path.join(REPO_ROOT, "scripts", "validate_transcripts.py"), "r", encoding="utf-8") as src:
            with open(script_copy, "w", encoding="utf-8") as dst:
                dst.write(src.read())

        # Build a file that triggers ALL 3 new warnings (sparse + high overlap + zero-duration) and 0 errors
        cues = []
        for i in range(15):
            start = i * 30
            end = start + 40  # overlaps next cue (14 overlapping pairs / 14 valid pairs = 100%)
            cues.append(_make_cue(start, end, _distinct_text(i)))
        cues.append(_make_cue(500, 650, "Pause."))           # 15.0s, 1 word -> sparse
        cues.append(_make_cue(700, 700, "Zero duration."))   # start == end -> zero-duration
        rel = self._write("999-warn-only", "\n\n".join(cues) + "\n")

        # 1. Explicit file mode -> exit 0, OK, all 3 warnings printed
        r_exp = subprocess.run([sys.executable, script_copy, rel], cwd=self.td.name, capture_output=True, text=True)
        self.assertEqual(r_exp.returncode, 0, r_exp.stdout + r_exp.stderr)
        self.assertIn("OK  ", r_exp.stdout)
        self.assertIn("sparse cues:", r_exp.stdout)
        self.assertIn("high cue overlap:", r_exp.stdout)
        self.assertIn("zero-duration cues:", r_exp.stdout)

        # 2. --all mode -> exit 0, OK
        r_all = subprocess.run([sys.executable, script_copy, "--all"], cwd=self.td.name, capture_output=True, text=True)
        self.assertEqual(r_all.returncode, 0, r_all.stdout + r_all.stderr)
        self.assertIn("0 failed.", r_all.stdout)

        # 3. --changed BASE HEAD mode in a temp git repo -> exit 0, OK
        subprocess.run(["git", "init", "-q"], cwd=self.td.name, check=True)
        subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=self.td.name, check=True)
        subprocess.run(["git", "config", "user.name", "Test"], cwd=self.td.name, check=True)
        subprocess.run(["git", "add", "queue", "scripts"], cwd=self.td.name, check=True)
        subprocess.run(["git", "commit", "-q", "-m", "base"], cwd=self.td.name, check=True)
        base_sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=self.td.name, text=True).strip()
        subprocess.run(["git", "add", rel], cwd=self.td.name, check=True)
        subprocess.run(["git", "commit", "-q", "-m", "add transcript"], cwd=self.td.name, check=True)
        head_sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=self.td.name, text=True).strip()

        r_chg = subprocess.run(
            [sys.executable, script_copy, "--changed", base_sha, head_sha],
            cwd=self.td.name, capture_output=True, text=True,
        )
        self.assertEqual(r_chg.returncode, 0, r_chg.stdout + r_chg.stderr)
        self.assertIn("1 file(s) checked, 0 failed.", r_chg.stdout)
        self.assertIn("sparse cues:", r_chg.stdout)
        self.assertIn("high cue overlap:", r_chg.stdout)
        self.assertIn("zero-duration cues:", r_chg.stdout)


if __name__ == "__main__":
    unittest.main()
