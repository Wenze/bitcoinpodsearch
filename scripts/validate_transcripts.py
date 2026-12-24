#!/usr/bin/env python3
"""Validate contributed Bitcoin Pod Search transcripts.

Usage:
  python3 scripts/validate_transcripts.py transcripts/209/209-b5bb1eec38c2.txt [...]
  python3 scripts/validate_transcripts.py --all          # every file under transcripts/
  python3 scripts/validate_transcripts.py --changed BASE HEAD   # files added/changed between two commits (CI)

Checks (errors fail the run, warnings do not):
  * path is transcripts/<show_id>/<episode_id>.txt and <episode_id> is listed in queue/shows/<show_id>.json
  * valid UTF-8 plain text, non-empty, no HTML/script tags, no control characters
  * every block is  H:MM:SS.d --> H:MM:SS.d  followed by the transcript text
  * start times never go backwards; end >= start (a tiny end-before-start rounding slip is a warning)
  * enough content: at least 3 cues and 10 words (error); fewer than 20 cues or 100 words is a warning only,
    because some real episodes on the site are short or mostly music/silence
  * no Whisper hallucination loops:
      - 5+ consecutive cues that are the same classic hallucination phrase ("Thank you.",
        "Thanks for watching.", "Subscribe.", ...), identical or near-identical after normalisation
      - 30+ consecutive identical or near-identical cues of any text (real episodes peak at 24)
      - low diversity: one normalised cue makes up more than 50% of all cues (files with >= 20 cues)
  * non-blocking quality warnings (Issue #88; proposed starting defaults, never fail CI):
      - sparse cues: duration >= 10s with < 1 word/s (may reflect music, silence, or language differences)
      - high cue overlap: >= 10 overlapping consecutive positive-duration pairs AND >= 20% of valid adjacent pairs
      - zero-duration cues: start == end after timestamp normalisation (summarised per file)
Exit code 0 = all files valid, 1 = at least one error.
"""
import argparse, difflib, json, os, re, subprocess, sys, unicodedata
from fractions import Fraction

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PATH_RE = re.compile(r'^transcripts/([^/]+)/([^/]+)\.txt$')
CUE_RE = re.compile(r'^(\d+):([0-5]\d):([0-6]\d)\.(\d) --> (\d+):([0-5]\d):([0-6]\d)\.(\d)$')  # site files can show :60.0 when 59.96 s rounds up
TAG_RE = re.compile(r'</?(?:script|style|html|body|head|div|span|p|br|i|b|u|em|strong|font|a|v|c|ruby|iframe|img)\b[^>\n]*>|<!--', re.I)
MIN_CUES, MIN_WORDS = 20, 100   # below this: warning (site has sparse episodes), see HARD_* for errors
HARD_MIN_CUES, HARD_MIN_WORDS = 3, 10
MAX_BYTES = 5_000_000
ROUNDING_SLACK = 1.0  # seconds; feed SRTs occasionally end a fraction of a second before they start

# Non-blocking quality warning thresholds (Issue #88; proposed starting defaults, warnings only)
SPARSE_MIN_SECONDS = 10.0     # long cue duration floor (seconds) for sparse-cue warning
SPARSE_MAX_WPS = 1.0          # word-rate ceiling (words/second); strictly below triggers warning
OVERLAP_MIN_PAIRS = 10        # minimum overlapping consecutive positive-duration pairs
OVERLAP_MIN_RATIO = 0.20      # minimum fraction of valid adjacent positive-duration pairs
QUALITY_WARN_MAX_EXAMPLES = 2 # max (block, timestamp) examples shown per warning category

# Whisper hallucination-loop detection (thresholds tuned on 1,664 real site transcripts: 0 false positives)
HALLUCINATION_PHRASES = {
    'thank you', 'thank you very much', 'thank you so much', 'thanks for watching', 'thank you for watching',
    'thanks for watching please subscribe', 'please subscribe', 'subscribe', 'like and subscribe',
    'please like and subscribe', 'thanks for listening', 'thank you for listening', 'subtitles by the amara org community',
    'transcription by castingwords', 'see you next time', 'thank you for watching please subscribe',
}
PHRASE_RUN = 5        # consecutive identical/near-identical classic hallucination phrases
ANY_RUN = 30          # consecutive identical/near-identical cues of any text (real max: 24)
DIVERSITY_MIN_CUES = 20
DIVERSITY_SHARE = 0.5
NEAR = 0.85


def norm_cue(s):
    s = unicodedata.normalize('NFKC', s).lower()
    s = re.sub(r'[^\w\s]', ' ', s)
    return ' '.join(s.split())


def near_same(a, b):
    if a == b:
        return True
    if not a or not b or min(len(a), len(b)) < 4:
        return False
    return difflib.SequenceMatcher(None, a, b, autojunk=False).ratio() >= NEAR


def hallucination_checks(texts):
    errors = []
    cues = [norm_cue(t) for t in texts]
    n = len(cues)
    # consecutive identical / near-identical runs
    i = 0
    while i < n:
        j = i + 1
        while j < n and cues[i] and near_same(cues[i], cues[j]):
            j += 1
        run = j - i
        if cues[i] in HALLUCINATION_PHRASES and run >= PHRASE_RUN:
            errors.append(f'hallucination loop: "{cues[i]}" repeated {run} times in a row (cues {i + 1}-{j})')
        elif run >= ANY_RUN:
            errors.append(f'hallucination loop: "{cues[i][:40]}" repeated {run} times in a row (cues {i + 1}-{j})')
        i = j if j > i + 1 else i + 1
    # alternating classic hallucination phrases, e.g. "Thank you." / "Thanks for watching."
    i = 0
    while i < n:
        j = i
        while j < n and cues[j] in HALLUCINATION_PHRASES:
            j += 1
        if j - i >= PHRASE_RUN and len(set(cues[i:j])) > 1:
            errors.append(f'hallucination loop: {j - i} classic hallucination phrases in a row ({sorted(set(cues[i:j]))}, cues {i + 1}-{j})')
        i = max(j, i + 1)
    # low diversity
    if n >= DIVERSITY_MIN_CUES:
        counts = {}
        for c in cues:
            if c:
                counts[c] = counts.get(c, 0) + 1
        if counts:
            top = max(counts, key=counts.get)
            share = counts[top] / n
            if share > DIVERSITY_SHARE:
                errors.append(f'low diversity: "{top[:40]}" is {counts[top]} of {n} cues ({share:.0%})')
    return errors


def _format_examples(items, limit=QUALITY_WARN_MAX_EXAMPLES):
    return ', '.join(f'block {block_no} at {ts}' for block_no, ts in items[:limit])


def quality_warnings(cue_meta):
    """Return non-blocking quality warnings (at most one per category per file).

    Each item in cue_meta is (block_no, start_ds, end_ds, start_str, word_count),
    where start_ds and end_ds are exact integer tenths of a second from CUE_RE.
    """
    warnings = []
    if not cue_meta:
        return warnings

    sparse_min_ds = int(round(SPARSE_MIN_SECONDS * 10))
    sparse_max_wps = Fraction(str(SPARSE_MAX_WPS))
    overlap_min_ratio = Fraction(str(OVERLAP_MIN_RATIO))

    sparse_hits = []
    zero_hits = []
    overlap_hits = []
    valid_pairs = 0

    for idx, (block_no, start_ds, end_ds, start_str, word_count) in enumerate(cue_meta):
        dur_ds = end_ds - start_ds
        if dur_ds == 0:
            zero_hits.append((block_no, start_str))
        elif dur_ds >= sparse_min_ds and Fraction(word_count * 10, dur_ds) < sparse_max_wps:
            sparse_hits.append((block_no, start_str))

        if idx > 0:
            _, prev_start_ds, prev_end_ds, _, _ = cue_meta[idx - 1]
            if prev_end_ds > prev_start_ds and end_ds > start_ds:
                valid_pairs += 1
                if min(prev_end_ds, end_ds) - max(prev_start_ds, start_ds) > 0:
                    overlap_hits.append((block_no, start_str))

    if sparse_hits:
        warnings.append(
            f'sparse cues: {len(sparse_hits)} cue(s) >= {SPARSE_MIN_SECONDS:g}s with < {SPARSE_MAX_WPS:g} word/s '
            f'(e.g. {_format_examples(sparse_hits)}); may reflect music, silence, or language differences'
        )
    if (
        valid_pairs > 0
        and len(overlap_hits) >= OVERLAP_MIN_PAIRS
        and Fraction(len(overlap_hits), valid_pairs) >= overlap_min_ratio
    ):
        pct = (len(overlap_hits) / valid_pairs) * 100.0
        warnings.append(
            f'high cue overlap: {len(overlap_hits)}/{valid_pairs} ({pct:.1f}%) consecutive cue pairs overlap '
            f'(e.g. {_format_examples(overlap_hits)}); rolling captions can explain this'
        )
    if zero_hits:
        warnings.append(
            f'zero-duration cues: {len(zero_hits)} cue(s) with start == end '
            f'(e.g. {_format_examples(zero_hits)})'
        )
    return warnings


_queue_cache = {}


def queue_ids(show_id):
    if show_id not in _queue_cache:
        p = os.path.join(ROOT, 'queue', 'shows', f'{show_id}.json')
        ids = None
        if os.path.exists(p):
            with open(p, encoding='utf-8') as f:
                ids = {e['episode_id'] for e in json.load(f)['episodes']}
        _queue_cache[show_id] = ids
    return _queue_cache[show_id]


def known_show(show_id):
    p = os.path.join(ROOT, 'queue', 'shows.json')
    with open(p, encoding='utf-8') as f:
        return any(s['show_id'] == show_id for s in json.load(f))



def find_replacement_chars(text):
    """Return (total_count, line_count, first_line_no, first_timestamp) for literal U+FFFD."""
    total = 0
    line_count = 0
    first_line = None
    first_ts = None
    current_ts = None
    for idx, line in enumerate(text.split('\n'), 1):
        cm = CUE_RE.match(line.strip())
        if cm:
            current_ts = line.strip().split(' -->')[0]
        if '\ufffd' in line:
            cnt = line.count('\ufffd')
            total += cnt
            line_count += 1
            if first_line is None:
                first_line = idx
                first_ts = current_ts
    return total, line_count, first_line, first_ts


def validate(rel, warn_on_replacement_char=False):
    errors, warnings = [], []
    rel = rel.replace(os.sep, '/')
    if rel.startswith('./'):
        rel = rel[2:]
    m = PATH_RE.match(rel)
    if not m:
        return [f'path must be transcripts/<show_id>/<episode_id>.txt'], warnings
    show_id, ep_id = m.groups()
    if not ep_id.startswith(show_id + '-'):
        errors.append(f'episode_id {ep_id} does not belong to show {show_id}')
    ids = queue_ids(show_id)
    if ids is None:
        if known_show(show_id):
            errors.append(f'show {show_id} has no untranscribed episodes left (no queue/shows/{show_id}.json)')
        else:
            errors.append(f'unknown show_id {show_id} (not in queue/shows.json)')
    elif ep_id not in ids:
        errors.append(f'{ep_id} is not in queue/shows/{show_id}.json (already transcribed, or wrong id)')

    full = os.path.join(ROOT, rel) if not os.path.isabs(rel) else rel
    if not os.path.isfile(full):
        return errors + ['file not found'], warnings
    raw = open(full, 'rb').read()
    if len(raw) > MAX_BYTES:
        errors.append(f'file too large ({len(raw)} bytes)')
    try:
        text = raw.decode('utf-8')
    except UnicodeDecodeError as ex:
        return errors + [f'not valid UTF-8 ({ex})'], warnings
    if text.startswith('\ufeff'):
        warnings.append('starts with a UTF-8 BOM')
        text = text[1:]
    text = text.replace('\r\n', '\n').replace('\r', '\n')
    if not text.strip():
        return errors + ['file is empty'], warnings
    if TAG_RE.search(text):
        errors.append(f'contains HTML/markup tag: {TAG_RE.search(text).group(0)[:40]!r}')
    ctrl = [c for c in text if (ord(c) < 32 and c not in '\n\t') or ord(c) == 127]
    if '\x00' in text:
        errors.append('contains NUL bytes (not a plain text file)')
    elif ctrl:
        warnings.append(f'contains {len(ctrl)} control character(s) (e.g. U+{ord(ctrl[0]):04X}); please strip them')
    if '\ufffd' in text:
        rc_total, rc_lines, rc_first_line, rc_ts = find_replacement_chars(text)
        loc = f'line {rc_first_line} ({rc_ts})' if rc_ts else f'line {rc_first_line}'
        msg = (
            f'contains {rc_total} Unicode replacement character(s) (U+FFFD) '
            f'across {rc_lines} line(s); first at {loc}'
        )
        if warn_on_replacement_char:
            warnings.append(msg)
        else:
            errors.append(msg)

    blocks = [b.strip('\n') for b in re.split(r'\n(?:[ \t]*\n)+', text.strip()) if b.strip()]
    cues = 0
    words = 0
    cue_texts = []
    cue_meta = []
    prev_start = -1.0
    last_end = 0.0
    for i, b in enumerate(blocks, 1):
        lines = b.split('\n')
        cm = CUE_RE.match(lines[0].strip())
        if not cm:
            errors.append(f'block {i}: bad timestamp line {lines[0][:60]!r} (expected "H:MM:SS.d --> H:MM:SS.d")')
            if len(errors) > 25:
                errors.append('too many errors, stopping')
                break
            continue
        g = [int(x) for x in cm.groups()]
        start_ds = (g[0] * 3600 + g[1] * 60 + g[2]) * 10 + g[3]
        end_ds = (g[4] * 3600 + g[5] * 60 + g[6]) * 10 + g[7]
        start = start_ds / 10
        end = end_ds / 10
        start_str = lines[0].strip().split(' -->')[0]
        body = '\n'.join(lines[1:]).strip()
        if not body:
            errors.append(f'block {i}: timestamp has no transcript text')
        if start < prev_start:
            errors.append(f'block {i}: start {lines[0].split(" -->")[0]} goes backwards')
        if end < start:
            if start - end <= ROUNDING_SLACK:
                warnings.append(f'block {i}: end is slightly before start')
            else:
                errors.append(f'block {i}: end is before start ({lines[0].strip()})')
        prev_start = max(prev_start, start)
        last_end = max(last_end, end)
        cues += 1
        cue_words = len(body.split())
        cue_texts.append(body)
        cue_meta.append((i, start_ds, end_ds, start_str, cue_words))
        words += cue_words

    if cues == 0:
        errors.append('no timestamped cues found')
    elif cues < HARD_MIN_CUES or words < HARD_MIN_WORDS:
        errors.append(f'too little content ({cues} cues, {words} words; need at least {HARD_MIN_CUES} cues and {HARD_MIN_WORDS} words)')
    elif cues < MIN_CUES or words < MIN_WORDS:
        warnings.append(f'little content ({cues} cues, {words} words); fine for a short or sparse episode, check it is complete')
    if cue_meta:
        warnings.extend(quality_warnings(cue_meta))
    if cue_texts:
        errors.extend(hallucination_checks(cue_texts))
    return errors, warnings


def changed_files(base, head):
    out = subprocess.check_output(['git', 'diff', '--name-only', '--diff-filter=AMR', base, head, '--', 'transcripts/'], cwd=ROOT, text=True)
    return [l for l in out.split('\n') if l.strip()]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('files', nargs='*')
    ap.add_argument('--all', action='store_true')
    ap.add_argument('--changed', nargs=2, metavar=('BASE', 'HEAD'))
    a = ap.parse_args()
    files = list(a.files)
    if a.all:
        for d, _, fs in os.walk(os.path.join(ROOT, 'transcripts')):
            files += [os.path.relpath(os.path.join(d, f), ROOT) for f in fs if f != '.gitkeep']
    if a.changed:
        files += changed_files(*a.changed)
    files = [os.path.relpath(os.path.abspath(f), ROOT) if os.path.isabs(f) or os.path.exists(f) else f for f in files]
    if not files:
        print('No transcript files to validate.')
        return 0
    failed = 0
    for f in sorted(set(files)):
        errs, warns = validate(f, warn_on_replacement_char=a.all)
        status = 'FAIL' if errs else 'OK  '
        print(f'{status} {f}')
        for w in warns[:5]:
            print(f'     warning: {w}')
        for e in errs:
            print(f'     error: {e}')
        failed += bool(errs)
    print(f'\n{len(set(files))} file(s) checked, {failed} failed.')
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
