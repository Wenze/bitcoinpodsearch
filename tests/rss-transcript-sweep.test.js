'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const C = require('../lib/core');
const S = require('../scripts/rss_transcript_sweep');

const makeCue = (idx, start, end, body = 'hello bitcoin world') =>
  idx + '\n' + start + ' --> ' + end + '\n' + body + '\n';

const makeFeed = (itemsXml) =>
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">' +
  '<channel><title>Test Show</title><link>https://example.org</link>' +
  itemsXml +
  '</channel></rss>';

const makeItem = ({ guid, title = 'Ep', pubDate = 'Tue, 23 Dec 2026 10:00:00 GMT', audio = 'https://example.org/audio.mp3', duration = '600', tags = '' }) =>
  '<item><title>' + title + '</title><pubDate>' + pubDate + '</pubDate>' +
  (guid ? '<guid>' + guid + '</guid>' : '') +
  (audio ? '<enclosure url="' + audio + '" type="audio/mpeg"/>' : '') +
  (duration !== null ? '<itunes:duration>' + duration + '</itunes:duration>' : '') +
  tags + '</item>';

const epId = (showId, key) =>
  String(showId) + '-' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 12);

// 1. Coverage & duration math (Requirement 1)
test('coverage: integer ms clipping, union, overrun, pre-rounding threshold, and invalid durations', () => {
  // Overlapping union inside [0, 600s]
  const ok = S.evaluateCoverage([[0, 360000], [240000, 600000]], 600);
  assert.equal(ok.coverage_status, 'coverage_ok');
  assert.equal(ok.in_range_covered_ms, 600000);
  assert.equal(ok.covered_seconds, 600);
  assert.equal(ok.overrun_ms, 0);

  // Pre-rounding threshold: 249.6s / 1000s = 0.2496 -> rounds to 0.250, must still fail < 25%
  const justBelow = S.evaluateCoverage([[0, 249600]], 1000);
  assert.equal(justBelow.coverage_ratio, 0.25);
  assert.equal(justBelow.coverage_status, 'suspected_incomplete');

  // Exact 25.0% passes screening threshold
  const exact25 = S.evaluateCoverage([[0, 250000]], 1000);
  assert.equal(exact25.coverage_status, 'coverage_ok');

  // Entirely shifted outside episode
  const shifted = S.evaluateCoverage([[1200000, 1800000]], 600);
  assert.equal(shifted.coverage_status, 'out_of_range');
  assert.equal(shifted.in_range_covered_ms, 0);
  assert.equal(shifted.entirely_outside_cue_count, 1);
  assert.equal(shifted.overrun_ms, 1200000);

  // Excessive overrun even with 100% in-range coverage
  const overrun = S.evaluateCoverage([[0, 1800000]], 600);
  assert.equal(overrun.coverage_status, 'excessive_overrun');
  assert.equal(overrun.in_range_covered_ms, 600000);
  assert.equal(overrun.outside_covered_ms, 1200000);
  assert.equal(overrun.overrun_ms, 1200000);

  // Missing duration -> coverage_unknown
  const unknown = S.evaluateCoverage([[0, 300000]], null);
  assert.equal(unknown.coverage_status, 'coverage_unknown');
  assert.equal(unknown.coverage_ratio, null);

  // Duration parsing rejects invalid fields
  assert.equal(S.parseItunesDuration('600'), 600);
  assert.equal(S.parseItunesDuration('01:02:03'), 3723);
  assert.equal(S.parseItunesDuration('10:30'), 630);
  assert.equal(S.parseItunesDuration('0'), null);
  assert.equal(S.parseItunesDuration('-60'), null);
  assert.equal(S.parseItunesDuration('10:99'), null);
  assert.equal(S.parseItunesDuration('01:65:00'), null);
  assert.equal(S.parseItunesDuration('not-a-duration'), null);
  assert.equal(S.parseItunesDuration('999999999'), null);
});

// 2. SRT block validation, decoding, and real lib/core.js readTranscript parity (Requirement 2)
test('SRT validation: multiline allowed, embedded reversed timestamp rejected, invisible/markup-only rejected, U+FFFD & invalid UTF-8 rejected', () => {
  const url = 'https://example.org/ep.srt';

  // Valid multiline cue
  const multi = makeCue(1, '00:00:00,000', '00:05:00,000', 'first spoken line\nsecond spoken line');
  const rMulti = S.analyzeSrtContent(multi, Buffer.byteLength(multi), 600, 'application/x-subrip', url);
  assert.equal(rMulti.content_status, 'valid_srt');
  assert.equal(rMulti.compatibility_status, 'compatible');
  assert.equal(rMulti.cue_count, 1);

  // Embedded second timestamp without blank separator (including reversed interval)
  const embedded = makeCue(1, '00:00:00,000', '00:05:00,000', 'hello') + '2\n00:03:00,000 --> 00:01:00,000\nworld\n';
  const rEmb = S.analyzeSrtContent(embedded, Buffer.byteLength(embedded), 600, 'application/x-subrip', url);
  assert.notEqual(rEmb.content_status, 'valid_srt');
  assert.equal(rEmb.invalid_block_count, 1);

  // Markup-only and invisible-only text rejected
  for (const badBody of ['<i>   </i>', '\u200b', '\uFEFF\u200C\u200D', '<b>\u00a0\u2060</b>']) {
    const s = makeCue(1, '00:00:00,000', '00:05:00,000', badBody);
    const r = S.analyzeSrtContent(s, Buffer.byteLength(s), 600, 'application/x-subrip', url);
    assert.notEqual(r.content_status, 'valid_srt');
  }

  // Literal U+FFFD rejected as encoding_error
  const badUfffd = makeCue(1, '00:00:00,000', '00:05:00,000', 'broken \uFFFD text');
  const rUfffd = S.analyzeSrtContent(badUfffd, Buffer.byteLength(badUfffd), 600, 'application/x-subrip', url);
  assert.equal(rUfffd.content_status, 'encoding_error');
  assert.equal(rUfffd.has_ufffd, true);
  assert.equal(rUfffd.ufffd_count, 1);

  // Missing URL -> compatibility_status unknown (never true)
  const rNoUrl = S.analyzeSrtContent(multi, Buffer.byteLength(multi), 600, 'application/x-subrip', null);
  assert.equal(rNoUrl.compatibility_status, 'unknown');
  assert.equal(rNoUrl.parser_compatible, false);
});

test('lib/core.js readTranscript parity: LF, CRLF, CR-only, mixed time notation, and .json URL with SRT body', async (t) => {
  const lf = makeCue(1, '00:00:00,000', '00:05:00,000', 'row one') + '\n' + makeCue(2, '00:05:00,000', '00:10:00,000', 'row two');
  const crlf = lf.replaceAll('\n', '\r\n');
  const cr = lf.replaceAll('\n', '\r');
  const mixed = makeCue(1, '00:00:00,000', '00:05:00,000', 'row one') + '\n' +
    makeCue(2, '00:05:00,000', '00:10:00,000', 'row two').replace(' --> ', '-->');

  const cases = [
    { path: '/lf.srt', body: lf, expectCompat: true, expectRows: 2 },
    { path: '/crlf.srt', body: crlf, expectCompat: true, expectRows: 2 },
    { path: '/cr.srt', body: cr, expectCompat: false, expectRows: 0 },
    { path: '/mixed.srt', body: mixed, expectCompat: false, expectRows: 1 },
    { path: '/srt-as.json', body: lf, expectCompat: false, expectReject: true },
  ];

  const byPath = new Map(cases.map(c => [c.path, c.body]));
  t.mock.method(globalThis, 'fetch', async (u) => {
    const p = new URL(u).pathname;
    return new Response(byPath.get(p), { status: 200, headers: { 'content-type': 'application/x-subrip' } });
  });

  for (const c of cases) {
    const url = 'https://example.org' + c.path;
    const analysis = S.analyzeSrtContent(c.body, Buffer.byteLength(c.body), 600, 'application/x-subrip', url);
    assert.equal(analysis.parser_compatible, c.expectCompat, 'parser_compatible mismatch for ' + c.path);
    if (c.expectReject) {
      await assert.rejects(() => C.readTranscript(url));
      assert.equal(analysis.core_parser_rows, 0);
    } else {
      const realRows = await C.readTranscript(url);
      assert.equal(realRows.length, c.expectRows, 'real readTranscript row count for ' + c.path);
      assert.equal(analysis.core_parser_rows, realRows.length, 'simulated vs real row count for ' + c.path);
    }
  }
});

// 3. Candidate selection, explicit cap, upstream pick diff, and ambiguity (Requirement 3)
test('candidate selection: full SRT beats 1s excerpt, respects maxCandidates cap, reports upstream diff', async (t) => {
  const guid = 'cand-ep';
  const id = epId('7', guid);
  const shortSrt = makeCue(1, '00:00:00,000', '00:00:01,000', 'preview');
  const fullSrt = makeCue(1, '00:00:00,000', '00:10:00,000', 'full episode transcript');

  t.mock.method(globalThis, 'fetch', async (u) => {
    const p = new URL(u).pathname;
    if (p === '/a.srt') return new Response(shortSrt, { status: 200 });
    if (p === '/b.srt') return new Response(fullSrt, { status: 200 });
    if (p === '/c.srt') return new Response(fullSrt, { status: 200 });
    return new Response('', { status: 404 });
  });

  const tags =
    '<podcast:transcript type="application/x-subrip" url="https://example.org/a.srt"/>' +
    '<podcast:transcript type="application/x-subrip" url="https://example.org/a.srt"/>' +
    '<podcast:transcript type="application/x-subrip" url="https://example.org/b.srt"/>' +
    '<podcast:transcript type="application/x-subrip" url="https://example.org/c.srt"/>';

  const res = await S.sweepShow({
    showId: '7',
    queueEpisodes: [{ episode_id: id }],
    feedUrl: 'https://example.org/rss',
    feedXml: makeFeed(makeItem({ guid, tags })),
    allowPrivateHosts: true,
    retries: 0,
    maxCandidates: 2,
  });

  const row = res.rows[0];
  assert.equal(row.outcome, 'valid_srt_coverage_ok');
  assert.equal(row.selected_url, 'https://example.org/b.srt');
  assert.equal(row.upstream_default_url, 'https://example.org/a.srt');
  assert.equal(row.differs_from_upstream_pick, true);
  assert.equal(row.skipped_duplicate_tag_count, 1);
  assert.equal(row.unique_candidate_count, 3);
  assert.equal(row.tags_checked, 2);
  assert.equal(row.selection_aborted, true);
  assert.match(row.selection_abort_reason, /candidate_limit_reached/);
});

// 4. Feed errors, inconclusive feeds, skipped items, unreadable tags, and CLI exit code (Requirement 4)
test('feed validation: empty/HTML/invalid/empty-items feeds never produce no_rss_match; unreadable tags distinguished', async () => {
  const id = epId('7', 'g1');
  for (const [label, badXml, expectedStatus] of [
    ['empty', '   ', 'feed_error'],
    ['html', '<!doctype html><html><body>503</body></html>', 'feed_error'],
    ['non-rss', '<note>hello</note>', 'feed_error'],
    ['no-items', '<rss><channel><title>Empty</title></channel></rss>', 'inconclusive'],
    ['all-skipped', makeFeed('<item><title>Missing Enclosure & Date</title><guid>g1</guid></item>'), 'inconclusive'],
  ]) {
    const r = await S.sweepShow({
      showId: '7',
      queueEpisodes: [{ episode_id: id }],
      feedUrl: 'https://example.org/rss',
      feedXml: badXml,
      allowPrivateHosts: true,
      retries: 0,
    });
    assert.equal(r.summary.feed_status, expectedStatus, label);
    assert.equal(r.summary.run_status, 'failed', label);
    assert.equal(r.rows[0].outcome, expectedStatus, label);
    assert.notEqual(r.rows[0].outcome, 'no_rss_match', label);
  }

  // Single-quoted <podcast:transcript url='...'> skipped by lib/core.js -> unreadable_transcript_tag
  const unreadableXml = makeFeed(makeItem({
    guid: 'g1',
    tags: "<podcast:transcript type='application/x-subrip' url='https://example.org/ep.srt'/>",
  }));
  const rUnreadable = await S.sweepShow({
    showId: '7',
    queueEpisodes: [{ episode_id: id }],
    feedUrl: 'https://example.org/rss',
    feedXml: unreadableXml,
    allowPrivateHosts: true,
    retries: 0,
  });
  assert.equal(rUnreadable.rows[0].outcome, 'unreadable_transcript_tag');
  assert.equal(rUnreadable.rows[0].unreadable_transcript_tag_count, 1);
  assert.equal(rUnreadable.summary.feed_diagnostics.items_with_unreadable_transcript_tags, 1);
});

// 5. Safety: exclusive output dir, input validation, CSV formula escaping, Retry-After, audio blocking, SSRF & pinned DNS (Requirement 5)
test('safety: input validation, CSV formula injection, and exclusive output directory before download', async (t) => {
  assert.throws(() => S.parseArgs(['--show', '../7', '--out', '/tmp/x']), /showId/i);
  assert.throws(() => S.parseArgs(['--show', '7', '--out', '/tmp/x', '--concurrency', '99']), /concurrency/i);
  assert.throws(() => S.parseArgs(['--show', '7', '--out', '/tmp/x', '--retries', '10']), /retries/i);
  assert.throws(() => S.parseArgs(['--show', '7', '--out', '/tmp/x', '--timeout-ms', 'abc']), /timeout-ms/i);
  assert.throws(() => S.parseArgs(['--show', '7', '--out', '/tmp/x', '--allow-proxy-dns']), /Unknown argument/i);

  assert.equal(S.csvEscape('=CMD("calc")'), "\"'=CMD(\"\"calc\"\")\"");
  assert.ok(S.csvEscape('=1+1').startsWith("'=1+1"));
  assert.ok(S.csvEscape('+1+1').startsWith("'+1+1"));
  assert.ok(S.csvEscape('-1+1').startsWith("'-1+1"));
  assert.ok(S.csvEscape('@SUM(A1)').startsWith("'@SUM(A1)"));
  assert.equal(S.csvEscape(42), '42');

  // Existing output dir fails BEFORE any fetch is called
  const existingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bps-exists-'));
  t.after(() => fs.rmSync(existingDir, { recursive: true, force: true }));
  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => { fetchCalls++; return new Response(''); });
  await assert.rejects(
    () => S.sweepShow({
      showId: '7',
      queueEpisodes: [{ episode_id: epId('7', 'g') }],
      feedUrl: 'https://example.org/rss',
      outDir: existingDir,
      allowPrivateHosts: true,
      retries: 0,
    }),
    /already exists|overwrite/i
  );
  assert.equal(fetchCalls, 0);
});

test('safety: audio redirect & audio Content-Type cancelled before reading body; Retry-After respected/deferred', async (t) => {
  // Audio redirect rejected without fetching target
  let fetchedAudioTarget = false;
  t.mock.method(globalThis, 'fetch', async (u) => {
    const p = new URL(u).pathname;
    if (p === '/redir.srt') return new Response('', { status: 302, headers: { location: 'https://example.org/ep.mp3' } });
    if (p === '/ep.mp3') { fetchedAudioTarget = true; return new Response('audio'); }
    if (p === '/audio-ct.srt') return new Response('binary audio', { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    if (p === '/rate-limit.srt') return new Response('', { status: 429, headers: { 'retry-after': '120' } });
    return new Response('', { status: 404 });
  });

  const rRedir = await S.fetchSafeText('https://example.org/redir.srt', { allowPrivateHosts: true, rejectAudio: true, retries: 0 });
  assert.equal(rRedir.ok, false);
  assert.equal(rRedir.reachability, 'audio_redirect_rejected');
  assert.equal(fetchedAudioTarget, false);

  const rAudioCt = await S.fetchSafeText('https://example.org/audio-ct.srt', { allowPrivateHosts: true, rejectAudio: true, retries: 0 });
  assert.equal(rAudioCt.ok, false);
  assert.equal(rAudioCt.reachability, 'audio_response_rejected');

  // Retry-After 120s > maxRetryAfterMs (1000ms) -> deferred immediately after 1 attempt
  const rDeferred = await S.fetchSafeText('https://example.org/rate-limit.srt', {
    allowPrivateHosts: true,
    retries: 2,
    maxRetryAfterMs: 1000,
  });
  assert.equal(rDeferred.ok, false);
  assert.equal(rDeferred.reachability, 'rate_limited_deferred');
  assert.equal(rDeferred.attempts, 1);
  assert.equal(rDeferred.retryAfterSec, 120);
});

test('safety: IPv4/IPv6/IPv4-mapped private IP blocking and pinned DNS lookup at connection & redirect', async () => {
  // IPv4 & IPv6 & IPv4-mapped checks (no real network calls)
  for (const priv of [
    '127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254',
    '100.64.0.1', '198.18.0.1', '0.0.0.0', '224.0.0.1',
    '::', '::1', 'fc00::1', 'fd12::1', 'fe80::1', 'ff02::1', '2001:db8::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '::ffff:198.18.0.1',
    '0:0:0:0:0:ffff:a00:1', '64:ff9b::127.0.0.1', '2002:7f00:1::1', 'fe80::1%eth0',
  ]) {
    assert.equal(S.isPrivateIp(priv), true, 'expected private: ' + priv);
  }
  for (const pub of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:4700:4700::1111', '::ffff:1.1.1.1']) {
    assert.equal(S.isPrivateIp(pub), false, 'expected public: ' + pub);
  }

  // Pinned lookup blocks private resolution BEFORE socket creation (mocked dnsLookup + mocked httpModule)
  let socketOpened = false;
  const mockHttp = {
    request(_url, opts, _cb) {
      const EventEmitter = require('node:events');
      const req = new EventEmitter();
      req.end = () => {
        opts.lookup('rebind.example', { all: false }, (err) => {
          if (err) { req.emit('error', err); return; }
          socketOpened = true;
        });
      };
      return req;
    },
  };

  const blocked = await S.fetchSafeText('http://rebind.example/ep.srt', {
    allowPrivateHosts: false,
    retries: 0,
    dnsLookup: async () => [{ address: '::ffff:7f00:1', family: 6 }],
    httpModule: mockHttp,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reachability, 'ssrf_blocked');
  assert.equal(socketOpened, false);

  // Redirect to private IP is also blocked before opening second connection
  let hopCount = 0;
  const mockRedirectHttp = {
    request(urlObj, opts, cb) {
      const EventEmitter = require('node:events');
      const req = new EventEmitter();
      req.end = () => {
        hopCount++;
        opts.lookup(urlObj.hostname, { all: false }, (err, addr) => {
          if (err) { req.emit('error', err); return; }
          assert.equal(addr, '93.184.216.34');
          const res = new EventEmitter();
          res.statusCode = 302;
          res.headers = { location: 'http://internal.example/secret.srt' };
          res.destroy = () => {};
          cb(res);
        });
      };
      return req;
    },
  };
  const redirBlocked = await S.fetchSafeText('http://public.example/start.srt', {
    allowPrivateHosts: false,
    retries: 0,
    dnsLookup: async (host) =>
      host === 'public.example'
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '169.254.169.254', family: 4 }],
    httpModule: mockRedirectHttp,
  });
  assert.equal(redirBlocked.ok, false);
  assert.equal(redirBlocked.reachability, 'ssrf_blocked');
  assert.equal(hopCount, 2);
});

// 6. CLI exit code non-zero on invalid args / failed run
test('CLI returns non-zero exit code on invalid flags and missing required args', () => {
  const scriptPath = path.resolve(__dirname, '../scripts/rss_transcript_sweep.js');
  const r1 = spawnSync(process.execPath, [scriptPath, '--show', 'abc', '--out', '/tmp/nope'], { encoding: 'utf8' });
  assert.notEqual(r1.status, 0);
  const r2 = spawnSync(process.execPath, [scriptPath, '--show', '7', '--out', '/tmp/nope', '--retries', '99'], { encoding: 'utf8' });
  assert.notEqual(r2.status, 0);
});

// 7. Invalid UTF-8 byte sequence, ambiguous RSS match, and end-to-end exclusive output files
test('decoding invalid UTF-8 bytes, ambiguous RSS match, and exclusive output file creation', async (t) => {
  const gAmb = 'amb-guid';
  const gBad = 'bad-utf8';
  const gGood = 'good-ep';
  const idAmb = epId('7', gAmb);
  const idBad = epId('7', gBad);
  const idGood = epId('7', gGood);

  const badBuf = Buffer.concat([
    Buffer.from('1\n00:00:00,000 --> 00:05:00,000\nhello '),
    Buffer.from([0xff, 0xfe]),
    Buffer.from(' world\n'),
  ]);
  const goodSrt = makeCue(1, '00:00:00,000', '00:05:00,000', 'valid bitcoin cue');

  t.mock.method(globalThis, 'fetch', async (u) => {
    const p = new URL(u).pathname;
    if (p === '/bad.srt') return new Response(badBuf, { status: 200, headers: { 'content-type': 'application/x-subrip' } });
    if (p === '/good.srt') return new Response(goodSrt, { status: 200, headers: { 'content-type': 'application/x-subrip' } });
    return new Response('', { status: 404 });
  });

  const xml = makeFeed(
    makeItem({ guid: gAmb, tags: '<podcast:transcript type="application/x-subrip" url="https://example.org/good.srt"/>' }) +
    makeItem({ guid: gAmb, tags: '<podcast:transcript type="application/x-subrip" url="https://example.org/good.srt"/>' }) +
    makeItem({ guid: gBad, tags: '<podcast:transcript type="application/x-subrip" url="https://example.org/bad.srt"/>' }) +
    makeItem({ guid: gGood, tags: '<podcast:transcript type="application/x-subrip" url="https://example.org/good.srt"/>' })
  );

  const parentTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bps-out-parent-'));
  const freshOut = path.join(parentTmp, 'run-1');
  t.after(() => fs.rmSync(parentTmp, { recursive: true, force: true }));

  const res = await S.sweepShow({
    showId: '7',
    queueEpisodes: [{ episode_id: idAmb }, { episode_id: idBad }, { episode_id: idGood }],
    feedUrl: 'https://example.org/rss?token=secret123',
    feedXml: xml,
    allowPrivateHosts: true,
    retries: 0,
    outDir: freshOut,
  });

  const byId = new Map(res.rows.map(r => [r.episode_id, r]));
  assert.equal(byId.get(idAmb).outcome, 'ambiguous_rss_match');
  assert.equal(byId.get(idBad).outcome, 'encoding_error');
  assert.equal(byId.get(idBad).has_invalid_utf8, true);
  assert.equal(byId.get(idGood).outcome, 'valid_srt_coverage_ok');
  assert.equal(res.summary.feed_url, 'https://example.org/rss?[redacted]');

  assert.ok(fs.existsSync(path.join(freshOut, 'show-7-results.jsonl')));
  assert.ok(fs.existsSync(path.join(freshOut, 'show-7-results.csv')));
  assert.ok(fs.existsSync(path.join(freshOut, 'show-7-summary.json')));
  const summaryDisk = fs.readFileSync(path.join(freshOut, 'show-7-summary.json'), 'utf8');
  assert.ok(!summaryDisk.includes('secret123'), 'query secret must not be saved');
});

// 11. v3 Production-path SSRF: literal IPs, invalid IP literals, redirects, and hostname DNS lookup on simulated Node-faithful transport
test('v3 production transport: blocks private/invalid IP literals & redirects BEFORE request; allows public IP & hostname', async () => {
  const { EventEmitter } = require('node:events');
  const net = require('node:net');

  function makeNodeFaithfulTransport({ dnsMap, responder }) {
    const requestLog = [];
    const mod = {
      request(urlObj, options, cb) {
        requestLog.push(urlObj.toString());
        const req = new EventEmitter();
        req.destroy = () => {};
        req.end = () => {
          const host = String(urlObj.hostname || '').replace(/^\[|\]$/g, '');
          const finish = () => {
            const spec = responder(urlObj);
            const res = new EventEmitter();
            res.statusCode = spec.status || 200;
            res.headers = spec.headers || {};
            res.destroy = () => {};
            cb(res);
            if (spec.body !== undefined) res.emit('data', Buffer.from(spec.body));
            res.emit('end');
          };
          // Model real Node 24 net.Socket.connect: IP literals bypass options.lookup!
          if (net.isIP(host)) {
            process.nextTick(finish);
          } else {
            options.lookup(host, { all: true }, err => {
              if (err) {
                process.nextTick(() => req.emit('error', err));
                return;
              }
              process.nextTick(finish);
            });
          }
        };
        return req;
      },
    };
    const dnsLookup = async host => {
      if (!dnsMap[host]) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      return dnsMap[host];
    };
    return { mod, dnsLookup, requestLog };
  }

  const dnsMap = {
    'public.example': [{ address: '93.184.216.34', family: 4 }],
    'private-dns.example': [{ address: '10.0.0.5', family: 4 }],
    'proxy-bench.example': [{ address: '198.18.128.24', family: 4 }],
    'v6-loopback.example': [{ address: '::1', family: 6 }],
  };
  const { mod, dnsLookup, requestLog } = makeNodeFaithfulTransport({
    dnsMap,
    responder: u => {
      if (u.pathname === '/redir-to-loopback') {
        return { status: 302, headers: { location: 'http://127.0.0.1/secret.srt' } };
      }
      if (u.pathname === '/redir-to-v6-mapped') {
        return { status: 302, headers: { location: 'https://[::ffff:127.0.0.1]/secret.srt' } };
      }
      return { status: 200, headers: { 'content-type': 'text/plain' }, body: '1\n00:00:00,000 --> 00:05:00,000\nHello\n' };
    },
  });

  const blockedLiterals = [
    'http://127.0.0.1/a.srt',
    'https://10.0.0.1/a.srt',
    'http://169.254.169.254/latest/meta-data/',
    'http://198.18.128.24/a.srt',
    'http://[::1]/a.srt',
    'https://[::ffff:127.0.0.1]/a.srt',
    'http://[::ffff:7f00:1]/a.srt',
    'http://[fe80::1]/a.srt',
    'http://localhost/a.srt',
    'http://sub.localhost./a.srt',
    'http://host.local/a.srt',
    'http://host.internal/a.srt',
    'http://0x7f000001/a.srt',
    'http://2130706433/a.srt',
    'http://0177.0.0.1/a.srt',
    'http://127.0.0.1./a.srt',
    'http://999.999.999.999/a.srt',
  ];

  for (const badUrl of blockedLiterals) {
    const before = requestLog.length;
    const r = await S.fetchSafeText(badUrl, {
      retries: 0,
      timeoutMs: 2000,
      allowPrivateHosts: false,
      dnsLookup,
      httpModule: mod,
      httpsModule: mod,
    });
    assert.equal(r.ok, false, 'must block ' + badUrl);
    assert.equal(r.reachability, 'ssrf_blocked', 'reachability for ' + badUrl);
    assert.equal(requestLog.length, before, 'transport must NOT be invoked for ' + badUrl);
  }

  // Redirects from public host to private IP literals must stop BEFORE the redirect target is requested
  for (const pathName of ['/redir-to-loopback', '/redir-to-v6-mapped']) {
    const before = requestLog.length;
    const r = await S.fetchSafeText('https://public.example' + pathName, {
      retries: 0,
      timeoutMs: 2000,
      allowPrivateHosts: false,
      dnsLookup,
      httpModule: mod,
      httpsModule: mod,
    });
    assert.equal(r.ok, false);
    assert.equal(r.reachability, 'ssrf_blocked');
    assert.equal(requestLog.length, before + 1, 'only initial public URL may be requested before redirect block');
  }

  // Hostnames resolving to private IPs are blocked via pinned DNS lookup at connect time
  for (const host of ['private-dns.example', 'proxy-bench.example', 'v6-loopback.example']) {
    const r = await S.fetchSafeText('https://' + host + '/a.srt', {
      retries: 0,
      timeoutMs: 2000,
      allowPrivateHosts: false,
      dnsLookup,
      httpModule: mod,
      httpsModule: mod,
    });
    assert.equal(r.ok, false, 'must block DNS->private for ' + host);
    assert.equal(r.reachability, 'ssrf_blocked');
  }

  // Public IPv4 literal, public IPv6 literal, and public hostname all work through production transport
  for (const goodUrl of [
    'https://93.184.216.34/ep.srt',
    'https://[2606:2800:220:1:248:1893:25c8:1946]/ep.srt',
    'https://public.example/ep.srt',
  ]) {
    const r = await S.fetchSafeText(goodUrl, {
      retries: 0,
      timeoutMs: 2000,
      allowPrivateHosts: false,
      dnsLookup,
      httpModule: mod,
      httpsModule: mod,
    });
    assert.equal(r.ok, true, 'must allow public destination ' + goodUrl);
    assert.equal(r.reachability, 'ok');
  }
});

// 12. v3 RSS XML fidelity: comments, CDATA descriptions, CDATA GUIDs, truncated feeds, mixed feeds with skipped & unidentifiable items
test('v3 RSS XML fidelity: ignores comments/CDATA tags, preserves CDATA GUIDs, flags truncated/skipped/unidentifiable items', async (t) => {
  const fullSrt = '1\n00:00:00,000 --> 00:08:00,000\nValid caption text.\n';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async u => {
    calls.push(String(u));
    return new Response(fullSrt, { status: 200 });
  });

  // CDATA GUID preserved; comments & CDATA/nested description tags ignored
  const cdataGuid = 'guid-in-cdata-123';
  const idCdata = epId('7', cdataGuid);
  const xmlCdata = makeFeed(
    '<item>' +
    '<title><![CDATA[Episode & Title]]></title>' +
    '<pubDate>Wed, 23 Dec 2026 10:00:00 GMT</pubDate>' +
    '<guid><![CDATA[' + cdataGuid + ']]></guid>' +
    '<enclosure url="https://example.org/ep.mp3" type="audio/mpeg"/>' +
    '<itunes:duration>600</itunes:duration>' +
    '<!-- <podcast:transcript type="application/x-subrip" url="https://example.org/commented.srt"/> -->' +
    '<description><![CDATA[See <podcast:transcript type="application/x-subrip" url="https://example.org/cdata.srt"/>]]></description>' +
    '<content:encoded><podcast:transcript type="application/x-subrip" url="https://example.org/nested.srt"/></content:encoded>' +
    '</item>'
  );
  const rCdata = await S.sweepShow({
    showId: '7',
    queueEpisodes: [{ episode_id: idCdata }],
    feedUrl: 'https://example.org/rss',
    feedXml: xmlCdata,
    allowPrivateHosts: true,
    retries: 0,
  });
  assert.equal(calls.length, 0);
  assert.equal(rCdata.rows[0].outcome, 'matched_no_transcript_tag');

  // Truncated feed variants must be inconclusive + failed, never no_rss_match
  const truncatedFeeds = [
    makeFeed(makeItem({ guid: 'b' })).split('</channel>')[0] + '<item><title>cut',
    '<rss><channel><title>Cut</title><!-- unclosed comment',
    '<rss><channel><title>Cut</title><item><description><![CDATA[unclosed',
    '<rss><channel><title>Cut</title><item><podcast:transcript url="https://example.org/a.srt',
  ];
  for (const tf of truncatedFeeds) {
    const rt = await S.sweepShow({
      showId: '7',
      queueEpisodes: [{ episode_id: epId('7', 'a') }],
      feedUrl: 'https://example.org/rss',
      feedXml: tf,
      allowPrivateHosts: true,
      retries: 0,
    });
    assert.equal(rt.summary.feed_status, 'inconclusive');
    assert.equal(rt.summary.run_status, 'failed');
    assert.equal(rt.rows[0].outcome, 'inconclusive');
  }

  // Mixed feed: valid episode + skipped item (missing pubDate) + absent episode
  const idGood = epId('7', 'good');
  const idSkipped = epId('7', 'skipped');
  const idAbsent = epId('7', 'absent');
  const skippedItemXml = makeItem({
    guid: 'skipped',
    tags: '<podcast:transcript type="application/x-subrip" url="https://example.org/skip.srt"/>',
  }).replace(/<pubDate>.*?<\/pubDate>/, '');
  const mixedXml = makeFeed(
    makeItem({ guid: 'good', tags: '<podcast:transcript type="application/x-subrip" url="https://example.org/good.srt"/>' }) +
    skippedItemXml
  );
  const rMixed = await S.sweepShow({
    showId: '7',
    queueEpisodes: [{ episode_id: idGood }, { episode_id: idSkipped }, { episode_id: idAbsent }],
    feedUrl: 'https://example.org/rss',
    feedXml: mixedXml,
    allowPrivateHosts: true,
    retries: 0,
  });
  const byId = new Map(rMixed.rows.map(r => [r.episode_id, r]));
  assert.equal(byId.get(idGood).outcome, 'valid_srt_coverage_ok');
  assert.equal(byId.get(idGood).upstream_parser_matched, true);
  assert.equal(byId.get(idSkipped).outcome, 'rss_item_skipped_missing_metadata');
  assert.equal(byId.get(idSkipped).upstream_parser_matched, false);
  assert.equal(byId.get(idAbsent).outcome, 'no_rss_match');
  assert.equal(rMixed.summary.feed_diagnostics.upstream_parsed_item_count, 1);
  assert.equal(rMixed.summary.feed_diagnostics.skipped_item_count, 1);

  // Mixed feed with unidentifiable item (no guid, no enclosure): reliable match kept, unmatched -> inconclusive
  const mixedUnident = makeFeed(
    makeItem({ guid: 'good' }) +
    '<item><title>No ID at all</title><pubDate>Wed, 23 Dec 2026 10:00:00 GMT</pubDate></item>'
  );
  const rUnident = await S.sweepShow({
    showId: '7',
    queueEpisodes: [{ episode_id: idGood }, { episode_id: idAbsent }],
    feedUrl: 'https://example.org/rss',
    feedXml: mixedUnident,
    allowPrivateHosts: true,
    retries: 0,
  });
  const byId2 = new Map(rUnident.rows.map(r => [r.episode_id, r]));
  assert.equal(byId2.get(idGood).outcome, 'matched_no_transcript_tag');
  assert.equal(byId2.get(idAbsent).outcome, 'inconclusive');
  assert.equal(rUnident.summary.feed_diagnostics.unidentifiable_item_count, 1);
});

// 13. v3 reporting: pre-redaction upstream diff, fractional duration ms boundaries, queue validation & empty queue
test('v3 reporting: pre-redaction query diff, fractional duration ms boundaries (below/at/above 25%), and queue validation', async (t) => {
  // Fractional duration 600.4 s = 600400 ms -> 25% threshold is exactly 150100 ms
  assert.equal(S.parseItunesDurationMs('600.4'), 600400);
  assert.equal(S.parseItunesDuration('600.4'), 600.4);
  assert.equal(S.parseItunesDurationMs('00:10:00.4'), 600400);
  assert.equal(S.evaluateCoverage([[0, 150099]], 600.4, 600400).coverage_status, 'suspected_incomplete');
  assert.equal(S.evaluateCoverage([[0, 150100]], 600.4, 600400).coverage_status, 'coverage_ok');
  assert.equal(S.evaluateCoverage([[0, 150101]], 600.4, 600400).coverage_status, 'coverage_ok');

  // Pre-redaction query parameter comparison without leaking query values
  const id = epId('7', 'qdiff');
  const fullSrt = '1\n00:00:00,000 --> 00:08:00,000\nFull transcript text.\n';
  const shortSrt = '1\n00:00:00,000 --> 00:00:01,000\nShort.\n';
  t.mock.method(globalThis, 'fetch', async u => {
    return new Response(String(u).includes('secret=two') ? fullSrt : shortSrt, { status: 200 });
  });
  const rDiff = await S.sweepShow({
    showId: '7',
    queueEpisodes: [{ episode_id: id }],
    feedUrl: 'https://example.org/rss',
    feedXml: makeFeed(makeItem({
      guid: 'qdiff',
      tags: '<podcast:transcript type="application/x-subrip" url="https://example.org/cc.srt?secret=one"/>' +
            '<podcast:transcript type="application/x-subrip" url="https://example.org/cc.srt?secret=two"/>',
    })),
    allowPrivateHosts: true,
    retries: 0,
  });
  assert.equal(rDiff.rows[0].differs_from_upstream_pick, true);
  assert.equal(rDiff.summary.differs_from_upstream_pick_episodes, 1);
  assert.doesNotMatch(JSON.stringify(rDiff), /secret=one|secret=two/);

  // Valid empty queue recognized separately
  const rEmpty = await S.sweepShow({
    showId: '7',
    queueEpisodes: [],
    feedUrl: 'https://example.org/rss',
    feedXml: makeFeed(makeItem({ guid: 'any' })),
    allowPrivateHosts: true,
    retries: 0,
  });
  assert.equal(rEmpty.summary.queue_status, 'empty');
  assert.equal(rEmpty.summary.run_status, 'ok');
  assert.equal(rEmpty.summary.queue_input_rows, 0);
  assert.equal(rEmpty.summary.invalid_queue_rows, 0);

  // Invalid queue rows & duplicates reported explicitly, run_status !== ok
  const rInvalidQ = await S.sweepShow({
    showId: '7',
    queueEpisodes: [{}, { episode_id: 'bad-id' }, { episode_id: '8-000000000000' }, { episode_id: id }, { episode_id: id }],
    feedUrl: 'https://example.org/rss',
    feedXml: makeFeed(makeItem({ guid: 'qdiff' })),
    allowPrivateHosts: true,
    retries: 0,
  });
  assert.equal(rInvalidQ.summary.queue_status, 'invalid_rows');
  assert.equal(rInvalidQ.summary.run_status, 'incomplete');
  assert.equal(rInvalidQ.summary.invalid_queue_rows, 3);
  assert.deepEqual(rInvalidQ.summary.invalid_queue_row_indices, [0, 1, 2]);
  assert.equal(rInvalidQ.summary.duplicate_queue_count, 1);
  assert.equal(rInvalidQ.summary.queue_unique_episodes, 1);

  // CLI rejects malformed queue JSON structure with non-zero exit code
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bps-cli-q-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmpRoot, 'queue', 'shows'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'queue', 'shows', '7.json'), JSON.stringify({ not_episodes: [] }));
  fs.writeFileSync(path.join(tmpRoot, 'feeds.json'), JSON.stringify({ '7': { feed: 'https://example.org/rss' } }));
  const cliBadQ = spawnSync(
    process.execPath,
    [path.resolve('scripts/rss_transcript_sweep.js'), '--show', '7', '--root', tmpRoot, '--out', path.join(tmpRoot, 'out1')],
    { encoding: 'utf8' }
  );
  assert.notEqual(cliBadQ.status, 0);
  assert.match(cliBadQ.stderr, /Invalid queue structure/i);
});

// 14. v4 XML attribute parsing: quoted values, both attribute orders, post-delimiting entity decoding, contradictory/unclear attributes
test('v4 XML attributes: ignores embedded url/type in other values in both orders, decodes after delimiting, rejects contradictory/unclear attributes', async t => {
  const fullSrt = '1\n00:00:00,000 --> 00:10:00,000\nActive transcript cue\n';
  const active = 'https://example.org/active.srt';
  const idA = epId('7', 'attr-order-a');
  const idB = epId('7', 'attr-order-b');
  const idEnt = epId('7', 'attr-entity');
  const idDup = epId('7', 'attr-dup');
  const idBad = epId('7', 'attr-bad');

  const calls = [];
  t.mock.method(globalThis, 'fetch', async u => {
    calls.push(String(u));
    return new Response(fullSrt, { status: 200 });
  });

  // Both attribute orders: title before url, and url before title
  const xmlOrders = makeFeed(
    makeItem({
      guid: 'attr-order-a',
      tags: '<podcast:transcript title=\'Example url="https://example.org/fake.srt" type="text/vtt"\' url="' + active + '" type="application/x-subrip"/>',
    }) +
    makeItem({
      guid: 'attr-order-b',
      tags: '<podcast:transcript url="' + active + '" type="application/x-subrip" title=\'Example url="https://example.org/fake2.srt" type="text/vtt"\'/>',
    }) +
    makeItem({
      guid: 'attr-entity',
      tags: '<podcast:transcript title="Example url=&quot;https://example.org/fake3.srt&quot;" url="' + active + '?k=1&amp;m=2" type="application/x-subrip"/>',
    })
  );

  const rOrders = await S.sweepShow({
    showId: '7',
    queueEpisodes: [{ episode_id: idA }, { episode_id: idB }, { episode_id: idEnt }],
    feedUrl: 'https://example.org/rss',
    feedXml: xmlOrders,
    allowPrivateHosts: true,
    retries: 0,
  });
  assert.equal(rOrders.summary.run_status, 'ok');
  const byId = new Map(rOrders.rows.map(r => [r.episode_id, r]));
  assert.equal(byId.get(idA).outcome, 'valid_srt_coverage_ok');
  assert.equal(byId.get(idA).selected_url, active);
  assert.equal(byId.get(idB).outcome, 'valid_srt_coverage_ok');
  assert.equal(byId.get(idB).selected_url, active);
  assert.equal(byId.get(idEnt).outcome, 'valid_srt_coverage_ok');
  assert.equal(byId.get(idEnt).selected_url, active + '?[redacted]');
  assert.ok(!calls.some(u => u.includes('fake')), 'embedded example URLs must never be fetched');
  assert.ok(calls.includes(active + '?k=1&m=2'), 'XML entity inside real url must be decoded after delimiting');

  // Contradictory (duplicate) and unclear (unquoted / malformed) attributes -> unreadable_transcript_tag, 0 requests
  calls.length = 0;
  const xmlBadAttrs = makeFeed(
    makeItem({
      guid: 'attr-dup',
      tags: '<podcast:transcript url="https://example.org/one.srt" URL="https://example.org/two.srt" type="application/x-subrip"/>',
    }) +
    makeItem({
      guid: 'attr-bad',
      tags: '<podcast:transcript url=https://example.org/unquoted.srt type="application/x-subrip"/>' +
            '<podcast:transcript title="x"url="https://example.org/nospace.srt" type="application/x-subrip"/>',
    })
  );
  const rBad = await S.sweepShow({
    showId: '7',
    queueEpisodes: [{ episode_id: idDup }, { episode_id: idBad }],
    feedUrl: 'https://example.org/rss',
    feedXml: xmlBadAttrs,
    allowPrivateHosts: true,
    retries: 0,
  });
  assert.equal(calls.length, 0, 'contradictory or unclear attributes must not trigger HTTP requests');
  const badById = new Map(rBad.rows.map(r => [r.episode_id, r]));
  assert.equal(badById.get(idDup).outcome, 'unreadable_transcript_tag');
  assert.equal(badById.get(idDup).unreadable_transcript_tag_count, 1);
  assert.equal(badById.get(idBad).outcome, 'unreadable_transcript_tag');
  assert.equal(badById.get(idBad).unreadable_transcript_tag_count, 2);
});

// 15. v4 upstream default pick separation: comment/CDATA/spaces/pre-redaction/unknown/ambiguous + JSONL/CSV/summary consistency
test('v4 upstream comparison: uses unchanged C.parseFeed tags, never fetches comment/CDATA URLs, reports unknown/ambiguous consistently', async t => {
  const fullSrt = '1\n00:00:00,000 --> 00:10:00,000\nActive transcript cue\n';
  const active = 'https://example.org/active.srt';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async u => {
    calls.push(String(u));
    return new Response(fullSrt, { status: 200 });
  });

  // Case A: comment URL differs only in query param -> pre-redaction diff is true, no query persisted, comment URL never fetched
  const idQ = epId('7', 'up-q');
  // Case B: spaces around = in url -> upstream picks nothing (''), diff is true
  const idSp = epId('7', 'up-sp');
  // Case C: unknown upstream match (comment <guid> causes C.parseFeed to compute a different key)
  const idUnk = epId('7', 'up-unk');
  // Case D: ambiguous upstream match (two items produce key 'up-amb' in C.parseFeed via comment <guid>)
  const idAmb = epId('7', 'up-amb');

  const xml = makeFeed(
    makeItem({
      guid: 'up-q',
      tags: '<!-- <podcast:transcript type="application/x-subrip" url="' + active + '?tok=old"/> -->' +
            '<podcast:transcript type="application/x-subrip" url="' + active + '?tok=new"/>',
    }) +
    makeItem({
      guid: 'up-sp',
      tags: '<podcast:transcript type="application/x-subrip" url = "' + active + '"/>',
    }) +
    '<item><title>Unknown Upstream</title><!-- <guid>comment-guid</guid> --><guid>up-unk</guid>' +
      '<pubDate>23 Dec 2026 10:00:00 GMT</pubDate><enclosure url="https://example.org/unk.mp3"/><itunes:duration>600</itunes:duration>' +
      '<podcast:transcript type="application/x-subrip" url="' + active + '"/></item>' +
    '<item><title>Ambiguous Upstream 1</title><guid>up-amb</guid>' +
      '<pubDate>23 Dec 2026 10:00:00 GMT</pubDate><enclosure url="https://example.org/amb1.mp3"/><itunes:duration>600</itunes:duration>' +
      '<podcast:transcript type="application/x-subrip" url="' + active + '"/></item>' +
    '<item><title>Ambiguous Upstream 2</title><!-- <guid>up-amb</guid> --><guid>up-amb-other</guid>' +
      '<pubDate>23 Dec 2026 10:00:00 GMT</pubDate><enclosure url="https://example.org/amb2.mp3"/><itunes:duration>600</itunes:duration>' +
      '<podcast:transcript type="application/x-subrip" url="' + active + '"/></item>'
  );

  const tmpOut = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bps-v4-up-')), 'out');
  t.after(() => fs.rmSync(path.dirname(tmpOut), { recursive: true, force: true }));

  const res = await S.sweepShow({
    showId: '7',
    queueEpisodes: [{ episode_id: idQ }, { episode_id: idSp }, { episode_id: idUnk }, { episode_id: idAmb }],
    feedUrl: 'https://example.org/rss',
    feedXml: xml,
    outDir: tmpOut,
    allowPrivateHosts: true,
    retries: 0,
  });

  assert.ok(!calls.some(u => u.includes('tok=old')), 'comment URL must never be fetched');
  const byId = new Map(res.rows.map(r => [r.episode_id, r]));

  assert.equal(byId.get(idQ).upstream_pick_status, 'compared');
  assert.equal(byId.get(idQ).upstream_default_url, active + '?[redacted]');
  assert.equal(byId.get(idQ).differs_from_upstream_pick, true);

  assert.equal(byId.get(idSp).upstream_pick_status, 'upstream_no_pick');
  assert.equal(byId.get(idSp).upstream_default_url, '');
  assert.equal(byId.get(idSp).differs_from_upstream_pick, true);

  assert.equal(byId.get(idUnk).upstream_pick_status, 'unknown');
  assert.equal(byId.get(idUnk).upstream_default_url, '');
  assert.equal(byId.get(idUnk).differs_from_upstream_pick, null);

  assert.equal(byId.get(idAmb).upstream_pick_status, 'ambiguous');
  assert.equal(byId.get(idAmb).upstream_default_url, '');
  assert.equal(byId.get(idAmb).differs_from_upstream_pick, null);

  assert.equal(res.summary.differs_from_upstream_pick_episodes, 2);
  assert.equal(res.summary.upstream_pick_uncertain_episodes, 2);

  // Check JSONL, CSV, and summary files contain no query values and remain mutually consistent
  const jsonlText = fs.readFileSync(path.join(tmpOut, 'show-7-results.jsonl'), 'utf8');
  const csvText = fs.readFileSync(path.join(tmpOut, 'show-7-results.csv'), 'utf8');
  const summaryText = fs.readFileSync(path.join(tmpOut, 'show-7-summary.json'), 'utf8');
  assert.doesNotMatch(jsonlText + csvText + summaryText, /tok=old|tok=new/);

  const jsonlRows = jsonlText.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(jsonlRows.filter(r => r.differs_from_upstream_pick === true).length, res.summary.differs_from_upstream_pick_episodes);
  assert.equal(jsonlRows.filter(r => r.upstream_pick_status === 'unknown' || r.upstream_pick_status === 'ambiguous').length, res.summary.upstream_pick_uncertain_episodes);
  assert.match(csvText, /upstream_pick_status,differs_from_upstream_pick/);
});

// 16. v4 XML element nesting validation: crossed/mismatched/extra tags fail safely with 0 requests; valid feeds with PIs/CDATA/comments/missing item metadata stay handleable
test('v4 XML nesting: rejects crossed/mismatched/extra closing tags with 0 requests and non-zero CLI exit; keeps valid feeds with missing metadata handleable', async t => {
  const fullSrt = '1\n00:00:00,000 --> 00:10:00,000\nActive transcript cue\n';
  const active = 'https://example.org/active.srt';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async u => {
    calls.push(String(u));
    return new Response(fullSrt, { status: 200 });
  });

  const validBase = makeFeed(makeItem({
    guid: 'nest-a',
    tags: '<podcast:transcript type="application/x-subrip" url="' + active + '"/>',
  }));
  const badFeeds = [
    validBase.replace('</channel></rss>', '</rss></channel>'),
    validBase.replace('</title><pubDate>', '</wrong><pubDate>'),
    validBase + '</extra>',
    validBase.replace('</title><pubDate>', '<pubDate>'),
  ];

  for (const xml of badFeeds) {
    calls.length = 0;
    const res = await S.sweepShow({
      showId: '7',
      queueEpisodes: [{ episode_id: epId('7', 'nest-a') }, { episode_id: epId('7', 'absent-id') }],
      feedUrl: 'https://example.org/rss',
      feedXml: xml,
      allowPrivateHosts: true,
      retries: 0,
    });
    assert.equal(calls.length, 0, 'malformed XML must not start transcript requests');
    assert.notEqual(res.summary.run_status, 'ok');
    assert.ok(res.summary.feed_status === 'inconclusive' || res.summary.feed_status === 'feed_error');
    for (const row of res.rows) {
      assert.notEqual(row.outcome, 'valid_srt_coverage_ok');
      assert.notEqual(row.outcome, 'no_rss_match');
    }
  }

  // Valid feed with PI, comments/CDATA containing fake mismatched tags, self-closing tags, and a validly nested item missing pubDate
  calls.length = 0;
  const idOk = epId('7', 'nest-valid');
  const idSkip = epId('7', 'nest-skip');
  const validComplex =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<?xml-stylesheet type="text/xsl" href="style.xsl"?>' +
    '<!-- </rss><unclosed> -->' +
    '<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>' +
    '<title>Complex Valid</title>' +
    '<item><title>Valid Ep</title><description><![CDATA[</wrong><unclosed>]]></description><guid>nest-valid</guid>' +
    '<pubDate>23 Dec 2026 10:00:00 GMT</pubDate><enclosure url="https://example.org/ok.mp3"/><itunes:duration>600</itunes:duration>' +
    '<podcast:transcript type="application/x-subrip" url="' + active + '"/></item>' +
    '<item><title>Missing Date</title><guid>nest-skip</guid><enclosure url="https://example.org/skip.mp3"/></item>' +
    '</channel></rss>';

  const rComplex = await S.sweepShow({
    showId: '7',
    queueEpisodes: [{ episode_id: idOk }, { episode_id: idSkip }],
    feedUrl: 'https://example.org/rss',
    feedXml: validComplex,
    allowPrivateHosts: true,
    retries: 0,
  });
  assert.equal(rComplex.summary.run_status, 'ok');
  const cById = new Map(rComplex.rows.map(r => [r.episode_id, r]));
  assert.equal(cById.get(idOk).outcome, 'valid_srt_coverage_ok');
  assert.equal(cById.get(idSkip).outcome, 'rss_item_skipped_missing_metadata');
  assert.deepEqual(calls, [active]);
});
