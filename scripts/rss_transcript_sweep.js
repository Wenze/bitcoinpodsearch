#!/usr/bin/env node
'use strict';

/**
 * Dry-run RSS transcript sweep CLI (Issue #87).
 *
 * Read-only diagnostic tool that checks an explicit show's open transcription queue
 * against its public RSS feed and verifies whether advertised <podcast:transcript>
 * SRT files are reachable, valid timed SRTs, compatible with lib/core.js, and meet
 * a low-coverage screening threshold. Never downloads audio, never modifies
 * queue/index/state, and never stores downloaded subtitle text on disk.
 *
 * Note: MIN_COVERAGE_RATIO (25%) is strictly a low-coverage screening/warning
 * threshold, never proof of completeness, and technical readability never grants
 * republication rights or implies automatic importability.
 */

const crypto = require('crypto');
const dns = require('dns').promises;
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const C = require('../lib/core');

const ROOT = path.resolve(__dirname, '..');

// Named bounded defaults
const DEFAULT_CONCURRENCY = 4;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 8;
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_FEED_TIMEOUT_MS = 15000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 60000;
const DEFAULT_RETRIES = 2;
const MAX_RETRIES = 5;
const DEFAULT_RETRY_BASE_MS = 400;
const MAX_RETRY_BASE_MS = 10000;
const DEFAULT_MAX_RETRY_AFTER_MS = 15000;
const MAX_RETRY_AFTER_CAP_MS = 60000;
const DEFAULT_MAX_CANDIDATES = 10;
const MAX_CANDIDATES_LIMIT = 50;
const MAX_REDIRECTS = 5;
const MAX_FEED_BYTES = 20 * 1024 * 1024;       // 20 MiB cap on RSS XML
const MAX_TRANSCRIPT_BYTES = 5 * 1024 * 1024;  // 5 MiB cap on transcript file
const MAX_EPISODE_DURATION_SEC = 360000;       // 100 hours sanity cap

// Screening threshold (signaleringsdrempel): < 25% in-range coverage flags
// suspected_incomplete; >= 25% is NEVER proof of completeness.
// Note: the earlier 60s rule on >= 300s episodes was removed because 25% of >= 300s
// is already >= 75s (> 60s), making the 60s rule strictly redundant.
const MIN_COVERAGE_RATIO_NUM = 25;
const MIN_COVERAGE_RATIO_DEN = 100;
const MIN_COVERAGE_RATIO = 0.25;
const MIN_OVERRUN_TOLERANCE_MS = 15000;
const MAX_OVERRUN_TOLERANCE_MS = 120000;
const OVERRUN_TOLERANCE_PCT = 0.05;

const SRT_TS_RE = /^(\d{1,3}):([0-5]\d):([0-5]\d)[,.](\d{1,3})\s*-->\s*(\d{1,3}):([0-5]\d):([0-5]\d)[,.](\d{1,3})(?:\s+.*)?$/;
const EMBEDDED_TS_RE = /(?:\d{1,3}:)?\d{1,2}:\d{2}[,.]\d{1,3}\s*-->/;
const HTML_START_RE = /^\s*(?:<!doctype\s+html\b|<html\b|<head\b|<body\b|<title\b|<script\b)/i;
const HTML_PAGE_RE = /<(?:html|head|body|title|meta|script|style|iframe|div|h1)\b[^>]*>/i;
const CORE_ROW_RE = /(?:(\d+):)?(\d\d):(\d\d)[,.]\d+\s+-->[^\n]*\n([\s\S]+)/;
const INVISIBLE_OR_SPACE_RE = /[\p{Cf}\p{Cc}\p{Cs}\p{Cn}\p{Z}\s\u2800\u3164\uFFA0]+/gu;
const AUDIO_EXT_RE = /\.(?:mp3|m4a|aac|ogg|oga|opus|wav|flac|wma|aif|aiff|mp4|m4v|webm|mov|mkv)(?:$)/i;
const AUDIO_MIME_RE = /^(?:audio|video)\//i;
const SHOW_ID_RE = /^[1-9]\d{0,5}$/;
const EPISODE_ID_RE = /^[1-9]\d{0,5}-[0-9a-f]{12}$/i;
const PROTECTED_REPO_DIRS = new Set(['queue', 'lib', 'scripts', 'tests', 'transcripts', '.git', '.github']);

function sanitizeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '[non-http-url]';
    const hasQuery = Boolean(u.search && u.search.length > 1);
    const cleanPath = u.pathname.replace(/[\r\n\t\x00-\x1f\x7f]/g, '');
    return u.protocol + '//' + u.host + cleanPath + (hasQuery ? '?[redacted]' : '');
  } catch {
    return '[invalid-url]';
  }
}

function sanitizeReason(msg) {
  if (!msg) return '';
  return String(msg)
    .replace(/https?:\/\/[^\s'"<>]+/gi, m => sanitizeUrl(m))
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .slice(0, 180);
}

function normalizeUrlForCompare(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const u = new URL(rawUrl);
    return (u.protocol + '//' + u.host + u.pathname).toLowerCase();
  } catch {
    return C.audioKey(rawUrl).trim().toLowerCase();
  }
}

function isAudioDestination(rawUrl, declaredType = '') {
  if (declaredType && AUDIO_MIME_RE.test(String(declaredType).split(';')[0].trim())) {
    return 'audio_mime_type';
  }
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const u = new URL(rawUrl);
    if (AUDIO_EXT_RE.test(u.pathname)) return 'audio_extension';
  } catch {
    const base = rawUrl.split('?')[0].split('#')[0];
    if (AUDIO_EXT_RE.test(base)) return 'audio_extension';
  }
  return null;
}

function matchesKnownAudio(rawUrl, audioSet) {
  if (!rawUrl || !audioSet || audioSet.size === 0) return false;
  if (audioSet.has(rawUrl)) return true;
  const norm = normalizeUrlForCompare(rawUrl);
  if (norm && audioSet.has(norm)) return true;
  const key = C.audioKey(rawUrl).trim().toLowerCase();
  return Boolean(key && audioSet.has(key));
}

function validateBoundedInt(name, val, min, max) {
  if (typeof val !== 'number' || !Number.isFinite(val) || !Number.isInteger(val) || val < min || val > max) {
    throw new Error('Invalid ' + name + ': expected integer in [' + min + ', ' + max + ']');
  }
  return val;
}

function validateShowId(showId) {
  const s = String(showId ?? '').trim();
  if (!SHOW_ID_RE.test(s)) {
    throw new Error('Invalid showId: expected positive integer (1..999999)');
  }
  return s;
}

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;               // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true;                         // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;                // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;   // IETF / TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true;              // 6to4 relay anycast
  if (a === 192 && b === 168) return true;                         // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true;            // Benchmarking 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true;             // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true;              // TEST-NET-3
  if (a >= 224) return true;                                       // Multicast / reserved
  return false;
}

function parseIpv6Groups(ip) {
  if (typeof ip !== 'string' || ip.includes('%')) return null;
  const low = ip.toLowerCase();
  const halves = low.split('::');
  if (halves.length > 2) return null;

  const parsePart = part => {
    if (!part) return [];
    const tokens = part.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = tok.split('.').map(Number);
        if (v4.length !== 4 || v4.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parsePart(halves[0]);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parsePart(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

function ipv4FromTwoGroups(hi, lo) {
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff].join('.');
}

function isPrivateIp(ip) {
  if (typeof ip !== 'string') return true;
  const clean = ip.trim().replace(/^\[|\]$/g, '');
  if (clean.includes('%')) return true;
  const kind = net.isIP(clean);
  if (kind === 4) return isPrivateIpv4(clean);
  if (kind === 6) {
    const g = parseIpv6Groups(clean);
    if (!g) return true;
    // Unspecified ::, Loopback ::1, deprecated IPv4-compatible ::/96
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return true;
    // IPv4-mapped ::ffff:0:0/96
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return isPrivateIpv4(ipv4FromTwoGroups(g[6], g[7]));
    }
    // IPv4-translated ::ffff:0:0:0/96
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
      return isPrivateIpv4(ipv4FromTwoGroups(g[6], g[7]));
    }
    // NAT64 well-known 64:ff9b::/96
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return isPrivateIpv4(ipv4FromTwoGroups(g[6], g[7]));
    }
    // NAT64 local-use 64:ff9b:1::/48
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true;
    // Discard 100::/64
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
    // Teredo 2001:0000::/32, Benchmarking 2001:2::/48, Documentation 2001:db8::/32
    if (g[0] === 0x2001 && (g[1] === 0x0000 || (g[1] === 0x0002 && g[2] === 0) || g[1] === 0x0db8)) return true;
    // 6to4 2002::/16 (check embedded IPv4)
    if (g[0] === 0x2002) return isPrivateIpv4(ipv4FromTwoGroups(g[1], g[2]));
    // Unique local fc00::/7
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10 and deprecated site-local fec0::/10
    if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true;
    // Multicast ff00::/8
    if ((g[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

function makeCodedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function assertValidHttpUrlSyntax(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw makeCodedError('SSRF_BLOCKED', 'invalid URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw makeCodedError('SSRF_BLOCKED', 'blocked non-HTTP(S) protocol');
  }
  if (u.username || u.password) {
    throw makeCodedError('SSRF_BLOCKED', 'blocked URL containing embedded credentials');
  }
  return u;
}

function assertPublicDestinationBeforeRequest(urlObj) {
  const u = urlObj instanceof URL ? urlObj : assertValidHttpUrlSyntax(urlObj);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw makeCodedError('SSRF_BLOCKED', 'blocked non-HTTP(S) protocol');
  }
  if (u.username || u.password) {
    throw makeCodedError('SSRF_BLOCKED', 'blocked URL containing embedded credentials');
  }
  const rawHost = String(u.hostname || '').toLowerCase();
  if (!rawHost || rawHost.includes('%')) {
    throw makeCodedError('SSRF_BLOCKED', 'blocked invalid or scoped hostname');
  }
  const isBracketed = rawHost.startsWith('[') || rawHost.endsWith(']');
  const host = rawHost.replace(/^\[|\]$/g, '');
  const hostNoDot = host.replace(/\.+$/, '');
  if (!hostNoDot || hostNoDot === 'localhost' || hostNoDot.endsWith('.localhost') || hostNoDot.endsWith('.local') || hostNoDot.endsWith('.internal')) {
    throw makeCodedError('SSRF_BLOCKED', 'blocked private/local hostname');
  }
  if (isBracketed) {
    if (net.isIP(host) !== 6) {
      throw makeCodedError('SSRF_BLOCKED', 'blocked invalid IPv6 literal');
    }
    if (isPrivateIp(host)) {
      throw makeCodedError('SSRF_BLOCKED', 'blocked private/reserved IPv6 address');
    }
    return { isIpLiteral: true, ip: host, family: 6 };
  }
  const ipKind = net.isIP(host);
  if (ipKind) {
    if (isPrivateIp(host)) {
      throw makeCodedError('SSRF_BLOCKED', 'blocked private/reserved IP address');
    }
    return { isIpLiteral: true, ip: host, family: ipKind };
  }
  if (host.includes(':') || /^(?:\d+|0x[0-9a-f]+)(?:\.(?:\d+|0x[0-9a-f]+))*\.?$/i.test(host)) {
    throw makeCodedError('SSRF_BLOCKED', 'blocked invalid IP literal');
  }
  return { isIpLiteral: false, hostname: hostNoDot };
}

async function resolvePublicAddresses(hostname, dnsLookup = dns.lookup) {
  const rawHost = String(hostname || '').toLowerCase();
  if (!rawHost || rawHost.includes('%')) {
    throw makeCodedError('SSRF_BLOCKED', 'blocked invalid or scoped hostname');
  }
  const host = rawHost.replace(/^\[|\]$/g, '');
  const hostNoDot = host.replace(/\.+$/, '');
  if (!hostNoDot || hostNoDot === 'localhost' || hostNoDot.endsWith('.localhost') || hostNoDot.endsWith('.local') || hostNoDot.endsWith('.internal')) {
    throw makeCodedError('SSRF_BLOCKED', 'blocked private/local hostname');
  }
  const ipKind = net.isIP(host);
  if (ipKind) {
    if (isPrivateIp(host)) {
      throw makeCodedError('SSRF_BLOCKED', 'blocked private/reserved IP address');
    }
    return [{ address: host, family: ipKind }];
  }
  if (host.includes(':') || /^(?:\d+|0x[0-9a-f]+)(?:\.(?:\d+|0x[0-9a-f]+))*\.?$/i.test(host)) {
    throw makeCodedError('SSRF_BLOCKED', 'blocked invalid IP literal');
  }
  const addrs = await dnsLookup(host, { all: true, verbatim: true });
  if (!addrs || !addrs.length) {
    throw makeCodedError('NETWORK_ERROR', 'DNS lookup returned no addresses');
  }
  for (const a of addrs) {
    if (isPrivateIp(a.address)) {
      throw makeCodedError('SSRF_BLOCKED', 'blocked hostname resolving to private/reserved IP');
    }
  }
  return addrs;
}

async function assertPublicHttpUrl(rawUrl, opts = {}) {
  const u = assertValidHttpUrlSyntax(rawUrl);
  if (opts.allowPrivateHosts) return u;
  await resolvePublicAddresses(u.hostname, opts.dnsLookup || dns.lookup);
  return u;
}

function createPinnedLookup(dnsLookup = dns.lookup) {
  return (hostname, options, cb) => {
    const callback = typeof options === 'function' ? options : cb;
    const wantAll = typeof options === 'object' && options !== null && Boolean(options.all);
    resolvePublicAddresses(hostname, dnsLookup).then(
      addrs => {
        if (wantAll) {
          callback(null, addrs.map(a => ({ address: a.address, family: a.family })));
        } else {
          callback(null, addrs[0].address, addrs[0].family);
        }
      },
      err => callback(err)
    );
  };
}

function parseRetryAfterMs(headerVal, nowMs = Date.now()) {
  if (!headerVal || typeof headerVal !== 'string') return null;
  const trimmed = headerVal.trim();
  if (/^\d+$/.test(trimmed)) {
    const sec = Number(trimmed);
    return Number.isFinite(sec) && sec >= 0 ? sec * 1000 : null;
  }
  const ts = Date.parse(trimmed);
  if (Number.isFinite(ts)) {
    return Math.max(0, ts - nowMs);
  }
  return null;
}

async function cancelResponseBody(res) {
  if (!res) return;
  try {
    if (res.body && typeof res.body.cancel === 'function') {
      await res.body.cancel();
    } else if (typeof res.destroy === 'function') {
      res.destroy();
    } else if (typeof res.resume === 'function') {
      res.resume();
    }
  } catch {
    // ignore cleanup errors
  }
}

async function readFetchBodyWithLimit(res, maxBytes) {
  const cl = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : null;
  if (cl && /^\d+$/.test(cl.trim()) && Number(cl.trim()) > maxBytes) {
    await cancelResponseBody(res);
    throw makeCodedError('RESPONSE_TOO_LARGE', 'response Content-Length exceeds byte limit');
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw makeCodedError('RESPONSE_TOO_LARGE', 'response exceeds byte limit');
    }
    return buf;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += b.length;
    if (total > maxBytes) {
      await cancelResponseBody(res);
      throw makeCodedError('RESPONSE_TOO_LARGE', 'response exceeds byte limit');
    }
    chunks.push(b);
  }
  return Buffer.concat(chunks, total);
}

function requestPinnedOnce(urlObj, {
  timeoutMs,
  maxBytes,
  rejectAudioResponse,
  dnsLookup = dns.lookup,
  httpModule = http,
  httpsModule = https,
}) {
  return new Promise((resolve, reject) => {
    try {
      assertPublicDestinationBeforeRequest(urlObj);
    } catch (err) {
      reject(err);
      return;
    }
    const mod = urlObj.protocol === 'https:' ? httpsModule : httpModule;
    const signal = AbortSignal.timeout(timeoutMs);
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };

    const req = mod.request(urlObj, {
      method: 'GET',
      headers: { 'user-agent': C.UA, accept: '*/*' },
      lookup: createPinnedLookup(dnsLookup),
      signal,
    }, res => {
      const status = res.statusCode || 0;
      const headers = res.headers || {};
      const location = typeof headers.location === 'string' ? headers.location : null;
      const retryAfter = typeof headers['retry-after'] === 'string' ? headers['retry-after'] : null;
      const contentType = String(headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const contentLength = typeof headers['content-length'] === 'string' ? headers['content-length'].trim() : '';

      if (status >= 300 && status < 400) {
        res.destroy();
        return done(resolve, { status, location, retryAfter, contentType, buf: null });
      }
      if (status === 429 || (status >= 500 && status <= 599) || status < 200 || status >= 300) {
        res.destroy();
        return done(resolve, { status, location: null, retryAfter, contentType, buf: null });
      }
      if (rejectAudioResponse && AUDIO_MIME_RE.test(contentType)) {
        res.destroy();
        return done(reject, makeCodedError('AUDIO_RESPONSE_REJECTED', 'rejected audio/video response Content-Type'));
      }
      if (/^\d+$/.test(contentLength) && Number(contentLength) > maxBytes) {
        res.destroy();
        return done(reject, makeCodedError('RESPONSE_TOO_LARGE', 'response Content-Length exceeds byte limit'));
      }

      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += b.length;
        if (total > maxBytes) {
          res.destroy();
          return done(reject, makeCodedError('RESPONSE_TOO_LARGE', 'response exceeds byte limit'));
        }
        chunks.push(b);
      });
      res.on('end', () => done(resolve, { status, location: null, retryAfter, contentType, buf: Buffer.concat(chunks, total) }));
      res.on('error', err => done(reject, err));
    });

    req.on('error', err => done(reject, err));
    req.end();
  });
}

function decodeUtf8Buffer(buf) {
  let hasInvalidUtf8 = false;
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    hasInvalidUtf8 = true;
    text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
  }
  let ufffdCount = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0xfffd) ufffdCount++;
  }
  return {
    text,
    hasInvalidUtf8,
    hasUfffd: ufffdCount > 0,
    ufffdCount,
    decodingIssue: hasInvalidUtf8 || ufffdCount > 0,
  };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchSafeText(rawUrl, {
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = MAX_TRANSCRIPT_BYTES,
  retries = DEFAULT_RETRIES,
  retryBaseMs = DEFAULT_RETRY_BASE_MS,
  maxRetryAfterMs = DEFAULT_MAX_RETRY_AFTER_MS,
  retryEmpty200 = true,
  allowPrivateHosts = false,
  rejectAudio = false,
  knownAudioUrls = null,
  dnsLookup = dns.lookup,
  httpModule = http,
  httpsModule = https,
} = {}) {
  validateBoundedInt('timeoutMs', timeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
  validateBoundedInt('retries', retries, 0, MAX_RETRIES);
  validateBoundedInt('retryBaseMs', retryBaseMs, 0, MAX_RETRY_BASE_MS);
  validateBoundedInt('maxRetryAfterMs', maxRetryAfterMs, 0, MAX_RETRY_AFTER_CAP_MS);

  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      let currentUrl = rawUrl;
      let redirects = 0;
      while (true) {
        const u = assertValidHttpUrlSyntax(currentUrl);
        if (rejectAudio) {
          if (matchesKnownAudio(currentUrl, knownAudioUrls)) {
            return {
              ok: false,
              status: null,
              reachability: redirects > 0 ? 'audio_redirect_rejected' : 'audio_enclosure_rejected',
              error: redirects > 0 ? 'redirect points to known audio enclosure' : 'transcript URL matches audio enclosure',
              attempts: attempt + 1,
            };
          }
          const audioReason = isAudioDestination(currentUrl);
          if (audioReason) {
            return {
              ok: false,
              status: null,
              reachability: redirects > 0 ? 'audio_redirect_rejected' : 'audio_enclosure_rejected',
              error: redirects > 0 ? 'redirect points to audio destination' : 'transcript URL has audio/video extension',
              attempts: attempt + 1,
            };
          }
        }

        let status, location, retryAfter, contentType, buf;

        if (allowPrivateHosts) {
          // Offline test fixture path (uses globalThis.fetch; never enabled via production CLI)
          const res = await fetch(currentUrl, {
            headers: { 'user-agent': C.UA, accept: '*/*' },
            signal: AbortSignal.timeout(timeoutMs),
            redirect: 'manual',
          });
          status = res.status;
          location = res.headers.get('location');
          retryAfter = res.headers.get('retry-after');
          contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
          if (status >= 300 && status < 400) {
            await cancelResponseBody(res);
          } else if (status === 429 || (status >= 500 && status <= 599) || !res.ok) {
            await cancelResponseBody(res);
          } else if (rejectAudio && AUDIO_MIME_RE.test(contentType)) {
            await cancelResponseBody(res);
            return {
              ok: false,
              status,
              contentType,
              reachability: 'audio_response_rejected',
              error: 'rejected audio/video response Content-Type',
              attempts: attempt + 1,
            };
          } else {
            buf = await readFetchBodyWithLimit(res, maxBytes);
          }
        } else {
          // Default production path: validate literal IPs/hostnames BEFORE request, plus pinned DNS at connect time
          assertPublicDestinationBeforeRequest(u);
          const r = await requestPinnedOnce(u, {
            timeoutMs,
            maxBytes,
            rejectAudioResponse: rejectAudio,
            dnsLookup,
            httpModule,
            httpsModule,
          });
          ({ status, location, retryAfter, contentType, buf } = r);
        }

        if (status >= 300 && status < 400) {
          if (!location) {
            return { ok: false, status, reachability: 'http_error', error: 'redirect without Location', attempts: attempt + 1 };
          }
          if (redirects >= MAX_REDIRECTS) {
            return { ok: false, status, reachability: 'too_many_redirects', error: 'exceeded max redirects', attempts: attempt + 1 };
          }
          currentUrl = new URL(location, currentUrl).toString();
          redirects++;
          continue;
        }

        if (status === 429 || (status >= 500 && status <= 599)) {
          const raMs = parseRetryAfterMs(retryAfter);
          if (raMs !== null && raMs > maxRetryAfterMs) {
            return {
              ok: false,
              status,
              contentType,
              reachability: 'rate_limited_deferred',
              retryAfterSec: Math.ceil(raMs / 1000),
              error: 'HTTP ' + status + ' deferred (Retry-After ' + Math.ceil(raMs / 1000) + 's exceeds budget)',
              attempts: attempt + 1,
            };
          }
          if (attempt < retries) {
            const backoffMs = retryBaseMs * (2 ** attempt);
            const waitMs = raMs !== null ? Math.max(backoffMs, raMs) : backoffMs;
            await sleep(waitMs);
            break;
          }
          return { ok: false, status, contentType, reachability: 'http_error', error: 'HTTP ' + status, attempts: attempt + 1 };
        }

        if (status < 200 || status >= 300) {
          return { ok: false, status, contentType, reachability: 'http_error', error: 'HTTP ' + status, attempts: attempt + 1 };
        }

        if (retryEmpty200 && buf.length === 0 && attempt < retries) {
          await sleep(retryBaseMs * (2 ** attempt));
          break;
        }

        const decoded = decodeUtf8Buffer(buf);
        return {
          ok: true,
          status,
          contentType,
          bytes: buf.length,
          text: decoded.text,
          decoding: decoded,
          finalUrl: currentUrl,
          reachability: 'ok',
          attempts: attempt + 1,
        };
      }
    } catch (err) {
      lastErr = err;
      if (err && err.code === 'SSRF_BLOCKED') {
        return { ok: false, status: null, reachability: 'ssrf_blocked', error: sanitizeReason(err.message), attempts: attempt + 1 };
      }
      if (err && err.code === 'AUDIO_RESPONSE_REJECTED') {
        return { ok: false, status: null, reachability: 'audio_response_rejected', error: 'rejected audio/video response Content-Type', attempts: attempt + 1 };
      }
      if (err && err.code === 'RESPONSE_TOO_LARGE') {
        return { ok: false, status: null, reachability: 'response_too_large', error: 'response exceeds byte limit', attempts: attempt + 1 };
      }
      if (attempt < retries) {
        await sleep(retryBaseMs * (2 ** attempt));
        continue;
      }
      const isTimeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError' || err.code === 'ABORT_ERR');
      return {
        ok: false,
        status: null,
        reachability: isTimeout ? 'timeout' : 'network_error',
        error: isTimeout ? 'request timed out' : 'network error',
        attempts: attempt + 1,
      };
    }
  }
  return {
    ok: false,
    status: null,
    reachability: 'network_error',
    error: lastErr ? sanitizeReason(lastErr.code || 'network error') : 'network error',
    attempts: retries + 1,
  };
}

function parseDecimalSecToMs(wholeSec, fracStr) {
  if (!Number.isFinite(wholeSec) || wholeSec < 0) return null;
  let ms = wholeSec * 1000;
  if (fracStr) {
    const msStr = (fracStr + '000').slice(0, 3);
    ms += Number(msStr);
    if (fracStr.length > 3 && Number(fracStr[3]) >= 5) ms += 1;
  }
  return ms;
}

function parseItunesDurationMs(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  let totalMs = null;
  const secOnly = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (secOnly) {
    totalMs = parseDecimalSecToMs(Number(secOnly[1]), secOnly[2] || '');
  } else {
    const hms = /^(\d{1,3}):([0-5]\d):([0-5]\d)(?:\.(\d+))?$/.exec(s);
    if (hms) {
      const whole = Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3]);
      totalMs = parseDecimalSecToMs(whole, hms[4] || '');
    } else {
      const mmss = /^(\d{1,3}):([0-5]\d)(?:\.(\d+))?$/.exec(s);
      if (mmss) {
        const whole = Number(mmss[1]) * 60 + Number(mmss[2]);
        totalMs = parseDecimalSecToMs(whole, mmss[3] || '');
      }
    }
  }
  if (totalMs === null || !Number.isFinite(totalMs) || totalMs <= 0 || totalMs > MAX_EPISODE_DURATION_SEC * 1000) return null;
  return totalMs;
}

function parseItunesDuration(raw) {
  const ms = parseItunesDurationMs(raw);
  return ms === null ? null : ms / 1000;
}

const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeXmlEntities(s) {
  return String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      try {
        return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
      } catch {
        return m;
      }
    }
    return XML_ENTITIES[e.toLowerCase()] ?? m;
  });
}

function parseXmlAttributes(attrStr, { requireLeadingSpace = false } = {}) {
  const src = String(attrStr || '');
  const attrs = new Map();
  let i = 0;
  const len = src.length;
  let count = 0;

  while (i < len) {
    const wsStart = i;
    while (i < len && (src[i] === ' ' || src[i] === '\t' || src[i] === '\r' || src[i] === '\n')) i++;
    if (i >= len) break;

    if ((count > 0 || requireLeadingSpace) && i === wsStart) {
      return { ok: false, attrs, count, error: 'missing whitespace before attribute' };
    }

    const nameStart = i;
    if (!/[A-Za-z_:]/.test(src[i])) {
      return { ok: false, attrs, count, error: 'invalid attribute name' };
    }
    i++;
    while (i < len && /[A-Za-z0-9_.:-]/.test(src[i])) i++;
    const rawName = src.slice(nameStart, i);
    const key = rawName.toLowerCase();

    while (i < len && (src[i] === ' ' || src[i] === '\t' || src[i] === '\r' || src[i] === '\n')) i++;
    if (i >= len || src[i] !== '=') {
      return { ok: false, attrs, count, error: 'missing "=" after attribute ' + rawName };
    }
    i++;

    while (i < len && (src[i] === ' ' || src[i] === '\t' || src[i] === '\r' || src[i] === '\n')) i++;
    if (i >= len || (src[i] !== '"' && src[i] !== "'")) {
      return { ok: false, attrs, count, error: 'unquoted or missing value for attribute ' + rawName };
    }
    const quote = src[i++];
    const valStart = i;
    const valEnd = src.indexOf(quote, valStart);
    if (valEnd === -1) {
      return { ok: false, attrs, count, error: 'unclosed quote for attribute ' + rawName };
    }
    const rawVal = src.slice(valStart, valEnd);
    i = valEnd + 1;

    if (attrs.has(key)) {
      return { ok: false, attrs, count, error: 'duplicate attribute ' + rawName };
    }
    attrs.set(key, {
      name: rawName,
      value: decodeXmlEntities(rawVal),
      quote,
    });
    count++;
  }

  return { ok: true, attrs, count, error: null };
}

function parseXmlAttr(attrStr, name, doubleQuoteOnly = false) {
  const parsed = parseXmlAttributes(attrStr);
  if (!parsed.ok) return '';
  const entry = parsed.attrs.get(String(name || '').toLowerCase());
  if (!entry) return '';
  if (doubleQuoteOnly && entry.quote !== '"') return '';
  return entry.value;
}

function parseRssPubDateYmd(s) {
  const d = new Date(String(s || '').trim());
  if (Number.isNaN(d.getTime())) return '';
  return d.getUTCFullYear() + String(d.getUTCMonth() + 1).padStart(2, '0') + String(d.getUTCDate()).padStart(2, '0');
}

function findTagClose(src, startIdx) {
  let quote = null;
  for (let i = startIdx; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function scanRssFeed(xml) {
  if (typeof xml !== 'string' || !xml.trim()) {
    return { feed_status: 'feed_error', reason: 'empty RSS feed', items: [], truncationReason: null };
  }
  const src = xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml;
  const hasRssHint = /<(?:rss|channel|feed)\b/i.test(src);
  if (HTML_START_RE.test(src) || (/<html\b/i.test(src) && !hasRssHint)) {
    return { feed_status: 'feed_error', reason: 'HTML document returned instead of RSS/XML feed', items: [], truncationReason: null };
  }

  let hasRssRoot = false;
  let sawRssOpen = false, sawRssClose = false;
  let sawChannelOpen = false, sawChannelClose = false;
  let sawFeedOpen = false, sawFeedClose = false;
  let truncationReason = null;
  const tagStack = [];

  let inItem = false;
  let itemDepth = 0;
  let currentItem = null;
  let currentField = null;
  let currentFieldParts = [];
  const items = [];

  const finalizeField = (item, field, parts) => {
    const text = parts.join('').replace(/\s+/g, ' ').trim();
    if (field === 'guid' && !item.hasGuid) { item.guid = text; item.hasGuid = true; }
    else if (field === 'title' && !item.hasTitle) { item.title = text; item.hasTitle = true; }
    else if (field === 'pubdate' && !item.hasPubDate) { item.pubDateRaw = text; item.hasPubDate = true; }
    else if (field === 'itunes:duration' && !item.hasDuration) { item.durationRaw = text; item.hasDuration = true; }
    else if (field === 'link' && !item.hasLink) { item.link = text; item.hasLink = true; }
  };

  let pos = 0;
  const len = src.length;
  while (pos < len) {
    const lt = src.indexOf('<', pos);
    if (lt === -1) {
      if (inItem && currentField && itemDepth === 1) {
        currentFieldParts.push(decodeXmlEntities(src.slice(pos)));
      }
      break;
    }
    if (lt > pos && inItem && currentField && itemDepth === 1) {
      currentFieldParts.push(decodeXmlEntities(src.slice(pos, lt)));
    }

    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      if (end === -1) { truncationReason = 'unclosed XML comment'; break; }
      pos = end + 3;
      continue;
    }
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      if (end === -1) { truncationReason = 'unclosed CDATA section'; break; }
      if (inItem && currentField && itemDepth === 1) {
        currentFieldParts.push(src.slice(lt + 9, end));
      }
      pos = end + 3;
      continue;
    }
    if (src.startsWith('<?', lt)) {
      const end = src.indexOf('?>', lt + 2);
      if (end === -1) { truncationReason = 'unclosed XML processing instruction'; break; }
      pos = end + 2;
      continue;
    }
    if (src.startsWith('<!', lt)) {
      const gt = findTagClose(src, lt + 2);
      if (gt === -1) { truncationReason = 'unclosed XML declaration'; break; }
      pos = gt + 1;
      continue;
    }
    if (src.startsWith('</', lt)) {
      const gt = src.indexOf('>', lt + 2);
      if (gt === -1) { truncationReason = 'unclosed closing tag'; break; }
      const rawClose = src.slice(lt + 2, gt).trim();
      if (!/^[A-Za-z_:][A-Za-z0-9_.:-]*$/.test(rawClose)) {
        truncationReason = 'invalid closing tag </' + rawClose + '>';
        break;
      }
      const tagName = rawClose.toLowerCase();
      if (tagStack.length === 0) {
        truncationReason = 'unexpected closing tag </' + rawClose + '> without matching opening tag';
        break;
      }
      const expected = tagStack[tagStack.length - 1];
      if (tagName !== expected) {
        truncationReason = 'mismatched closing tag </' + rawClose + '> (expected </' + expected + '>)';
        break;
      }
      tagStack.pop();

      if (tagName === 'rss') sawRssClose = true;
      else if (tagName === 'channel') sawChannelClose = true;
      else if (tagName === 'feed') sawFeedClose = true;

      if (inItem) {
        if (tagName === 'item' && itemDepth === 0) {
          items.push(currentItem);
          inItem = false;
          currentItem = null;
          currentField = null;
          currentFieldParts = [];
        } else if (itemDepth > 0) {
          if (currentField && itemDepth === 1 && tagName === currentField) {
            finalizeField(currentItem, currentField, currentFieldParts);
            currentField = null;
            currentFieldParts = [];
          }
          itemDepth--;
        }
      }
      pos = gt + 1;
      continue;
    }

    const gt = findTagClose(src, lt + 1);
    if (gt === -1) { truncationReason = 'unclosed opening tag'; break; }
    const rawTag = src.slice(lt + 1, gt);
    const selfClosing = /\/\s*$/.test(rawTag);
    const inner = selfClosing ? rawTag.replace(/\/\s*$/, '') : rawTag;
    const nm = /^([A-Za-z_:][A-Za-z0-9_.:-]*)/.exec(inner);
    if (!nm) {
      truncationReason = 'invalid opening tag';
      break;
    }
    const tagName = nm[1].toLowerCase();
    const attrStr = inner.slice(nm[0].length);

    if (!selfClosing) {
      tagStack.push(tagName);
    }

    if (tagName === 'rss') { hasRssRoot = true; if (!selfClosing) sawRssOpen = true; }
    else if (tagName === 'channel') { hasRssRoot = true; if (!selfClosing) sawChannelOpen = true; }
    else if (tagName === 'feed') { hasRssRoot = true; if (!selfClosing) sawFeedOpen = true; }

    if (!inItem && tagName === 'item') {
      const freshItem = {
        guid: '', hasGuid: false,
        title: '', hasTitle: false,
        pubDateRaw: '', hasPubDate: false, date: '',
        audio: '', hasEnclosure: false, hasCoreEnclosure: false,
        link: '', hasLink: false,
        durationRaw: '', hasDuration: false,
        durationMs: null, durationSec: null, durationStatus: 'missing',
        tr: [], rawTranscriptTagCount: 0, unreadableTranscriptTagCount: 0,
      };
      if (selfClosing) {
        items.push(freshItem);
      } else {
        inItem = true;
        itemDepth = 0;
        currentItem = freshItem;
        currentField = null;
        currentFieldParts = [];
      }
    } else if (inItem) {
      if (itemDepth === 0) {
        if (tagName === 'enclosure' && !currentItem.hasEnclosure) {
          currentItem.hasEnclosure = true;
          const parsedAttrs = parseXmlAttributes(attrStr, { requireLeadingSpace: true });
          if (parsedAttrs.ok) {
            const urlAttr = parsedAttrs.attrs.get('url');
            currentItem.audio = urlAttr ? urlAttr.value.trim() : '';
            currentItem.hasCoreEnclosure = Boolean(urlAttr && urlAttr.quote === '"' && urlAttr.value.trim());
          }
        } else if (tagName === 'podcast:transcript') {
          currentItem.rawTranscriptTagCount++;
          const parsedAttrs = parseXmlAttributes(attrStr, { requireLeadingSpace: true });
          if (!parsedAttrs.ok) {
            currentItem.unreadableTranscriptTagCount++;
          } else {
            const urlAttr = parsedAttrs.attrs.get('url');
            const typeAttr = parsedAttrs.attrs.get('type');
            const coreUrl = (urlAttr && urlAttr.quote === '"') ? urlAttr.value.trim() : '';
            const coreType = (typeAttr && typeAttr.quote === '"') ? typeAttr.value.trim() : '';
            if (coreUrl) {
              currentItem.tr.push({ url: coreUrl, type: coreType });
            } else {
              currentItem.unreadableTranscriptTagCount++;
            }
          }
        } else if (!selfClosing && (tagName === 'guid' || tagName === 'title' || tagName === 'pubdate' || tagName === 'itunes:duration' || tagName === 'link')) {
          currentField = tagName;
          currentFieldParts = [];
        }
      }
      if (!selfClosing) itemDepth++;
    }

    pos = gt + 1;
  }

  if (!hasRssRoot) {
    return { feed_status: 'feed_error', reason: 'invalid XML/RSS feed: missing <rss>/<channel> structure', items: [], truncationReason };
  }
  if (truncationReason) {
    return { feed_status: 'inconclusive', reason: 'truncated or malformed XML/RSS feed: ' + truncationReason, items: [], truncationReason };
  }
  if (inItem) {
    return { feed_status: 'inconclusive', reason: 'truncated RSS feed: unclosed <item> element', items: [], truncationReason: 'unclosed <item>' };
  }
  if ((sawChannelOpen && !sawChannelClose) || (sawRssOpen && !sawRssClose) || (sawFeedOpen && !sawFeedClose)) {
    return { feed_status: 'inconclusive', reason: 'truncated RSS feed: missing closing </channel> or </rss> tag', items: [], truncationReason: 'unclosed root/channel' };
  }
  if (tagStack.length > 0) {
    const unclosed = tagStack[tagStack.length - 1];
    return { feed_status: 'inconclusive', reason: 'truncated or malformed XML/RSS feed: unclosed <' + unclosed + '> element', items: [], truncationReason: 'unclosed <' + unclosed + '>' };
  }
  return { feed_status: 'ok', reason: '', items, truncationReason: null };
}

function inspectFeedValidity(xml, queueCount) {
  const scan = scanRssFeed(xml);
  if (scan.feed_status !== 'ok') {
    return { feed_status: scan.feed_status, reason: scan.reason };
  }
  if (scan.items.length === 0 && queueCount > 0) {
    return { feed_status: 'inconclusive', reason: 'RSS feed contains 0 <item> elements' };
  }
  return { feed_status: 'ok', reason: '' };
}

function parseFeedWithDurations(xml) {
  const scan = scanRssFeed(xml);
  const upstreamParsed = C.parseFeed(xml);
  const upstreamByKey = new Map();
  for (const uit of upstreamParsed.items) {
    const key = uit.guid || uit.audio || '';
    if (!key) continue;
    if (!upstreamByKey.has(key)) upstreamByKey.set(key, []);
    upstreamByKey.get(key).push(uit);
  }

  const validItems = [];
  const skippedItems = [];
  let unidentifiableItemCount = 0;
  let itemsWithInvalidDuration = 0;

  for (const it of scan.items) {
    it.date = parseRssPubDateYmd(it.pubDateRaw);
    if (it.durationRaw) {
      const ms = parseItunesDurationMs(it.durationRaw);
      if (ms === null) {
        it.durationMs = null;
        it.durationSec = null;
        it.durationStatus = 'invalid';
        itemsWithInvalidDuration++;
      } else {
        it.durationMs = ms;
        it.durationSec = ms / 1000;
        it.durationStatus = 'valid';
      }
    }

    const missingFields = [];
    if (!it.hasEnclosure) missingFields.push('enclosure');
    if (!it.title) missingFields.push('title');
    if (!it.date) missingFields.push('pubDate');

    const key = it.guid || it.audio || '';
    if (!key) unidentifiableItemCount++;

    const upstreamMatches = key ? (upstreamByKey.get(key) || []) : [];
    if (upstreamMatches.length === 1) {
      it.upstreamMatchStatus = 'matched';
      it.upstreamMatched = true;
      it.upstreamTr = Array.isArray(upstreamMatches[0].tr) ? upstreamMatches[0].tr : [];
    } else if (upstreamMatches.length > 1) {
      it.upstreamMatchStatus = 'ambiguous';
      it.upstreamMatched = false;
      it.upstreamTr = [];
    } else {
      it.upstreamMatchStatus = 'unknown';
      it.upstreamMatched = false;
      it.upstreamTr = [];
    }
    it.missingUpstreamFields = missingFields;

    if (missingFields.length > 0) {
      it.upstreamSkipped = true;
      skippedItems.push(it);
    } else {
      it.upstreamSkipped = false;
      validItems.push(it);
    }
  }

  return {
    link: upstreamParsed.link,
    items: validItems,
    skippedItems,
    diagnostics: {
      raw_item_count: scan.items.length,
      parsed_item_count: validItems.length,
      upstream_parsed_item_count: upstreamParsed.items.length,
      skipped_item_count: skippedItems.length,
      unidentifiable_item_count: unidentifiableItemCount,
      items_with_invalid_duration: itemsWithInvalidDuration,
    },
  };
}

function computeEpisodeId(showId, item) {
  const key = item.guid || item.audio;
  if (!key) return null;
  return String(showId) + '-' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 12);
}

function parseSrtTimeMs(h, m, s, msStr) {
  const ms = Number(msStr.padEnd(3, '0'));
  return ((Number(h) * 3600 + Number(m) * 60 + Number(s)) * 1000) + ms;
}

function unionDurationMs(intervals) {
  if (!intervals.length) return 0;
  const sorted = intervals.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let totalMs = 0;
  let [curS, curE] = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i];
    if (s <= curE) {
      if (e > curE) curE = e;
    } else {
      totalMs += (curE - curS);
      curS = s;
      curE = e;
    }
  }
  totalMs += (curE - curS);
  return totalMs;
}

function unionDurationSeconds(intervals) {
  return Math.round((unionDurationMs(intervals) / 1000) * 10) / 10;
}

function simulateCoreReadTranscript(rawText, requestUrl) {
  if (typeof rawText !== 'string' || !requestUrl || typeof requestUrl !== 'string') {
    return { ok: false, unknown: true, rows: [], reason: 'insufficient evidence (missing URL or raw body)' };
  }
  if (requestUrl.split('?')[0].endsWith('.json')) {
    try {
      const parsed = JSON.parse(rawText);
      if (!parsed || !Array.isArray(parsed.segments)) {
        return { ok: false, unknown: false, rows: [], reason: '.json URL triggers JSON parser in lib/core.js (missing segments array)' };
      }
      const rows = parsed.segments.map(s => [Math.floor(s.start), s.text]);
      return { ok: true, unknown: false, rows, reason: '' };
    } catch {
      return { ok: false, unknown: false, rows: [], reason: '.json URL triggers JSON parser in lib/core.js (body is not valid JSON)' };
    }
  }
  const rows = [];
  for (const block of rawText.replaceAll('\r', '').split(/\n\s*\n/)) {
    const m = block.match(CORE_ROW_RE);
    if (m) {
      rows.push([
        3600 * (+m[1] || 0) + 60 * m[2] + Number(m[3]),
        m[4].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
      ]);
    }
  }
  return { ok: true, unknown: false, rows, reason: '' };
}

function checkCoreParserCompatibility(rawText, requestUrl, expectedRows) {
  if (!requestUrl || typeof rawText !== 'string' || !Array.isArray(expectedRows) || expectedRows.length === 0) {
    return {
      compatibility_status: 'unknown',
      parser_compatible: false,
      core_parser_rows: 0,
      compatibility_reason: 'insufficient evidence to verify lib/core.js compatibility',
    };
  }
  const sim = simulateCoreReadTranscript(rawText, requestUrl);
  if (sim.unknown) {
    return {
      compatibility_status: 'unknown',
      parser_compatible: false,
      core_parser_rows: 0,
      compatibility_reason: sim.reason,
    };
  }
  if (!sim.ok) {
    return {
      compatibility_status: 'incompatible',
      parser_compatible: false,
      core_parser_rows: 0,
      compatibility_reason: sim.reason,
    };
  }
  const coreRows = sim.rows;
  if (coreRows.length !== expectedRows.length) {
    return {
      compatibility_status: 'incompatible',
      parser_compatible: false,
      core_parser_rows: coreRows.length,
      compatibility_reason: 'lib/core.js parsed ' + coreRows.length + ' of ' + expectedRows.length + ' expected SRT rows',
    };
  }
  for (let i = 0; i < expectedRows.length; i++) {
    if (coreRows[i][0] !== expectedRows[i][0]) {
      return {
        compatibility_status: 'incompatible',
        parser_compatible: false,
        core_parser_rows: coreRows.length,
        compatibility_reason: 'start time mismatch in lib/core.js at row ' + (i + 1),
      };
    }
    if (coreRows[i][1] !== expectedRows[i][1]) {
      return {
        compatibility_status: 'incompatible',
        parser_compatible: false,
        core_parser_rows: coreRows.length,
        compatibility_reason: 'normalized text mismatch in lib/core.js at row ' + (i + 1),
      };
    }
  }
  return {
    compatibility_status: 'compatible',
    parser_compatible: true,
    core_parser_rows: coreRows.length,
    compatibility_reason: 'all ' + coreRows.length + ' rows, start times, and normalized text preserved by lib/core.js',
  };
}

function coreParserRowCount(rawText, requestUrl = 'https://example.invalid/transcript.srt') {
  const sim = simulateCoreReadTranscript(rawText, requestUrl);
  return sim.ok ? sim.rows.filter(r => r[1]).length : 0;
}

function evaluateCoverage(validIntervals, episodeDurationSec, episodeDurationMs = null) {
  const firstStartMs = validIntervals[0][0];
  const lastEndMs = validIntervals.reduce((mx, iv) => (iv[1] > mx ? iv[1] : mx), 0);
  const firstStartS = Math.round((firstStartMs / 1000) * 10) / 10;
  const lastEndS = Math.round((lastEndMs / 1000) * 10) / 10;
  const rawCoveredMs = unionDurationMs(validIntervals);

  const durationMs = Number.isInteger(episodeDurationMs) && episodeDurationMs > 0
    ? episodeDurationMs
    : (Number.isFinite(episodeDurationSec) && episodeDurationSec > 0 ? Math.round(episodeDurationSec * 1000) : null);

  if (durationMs === null || durationMs <= 0) {
    return {
      coverage_status: 'coverage_unknown',
      first_start_ms: firstStartMs,
      last_end_ms: lastEndMs,
      first_start_s: firstStartS,
      last_end_s: lastEndS,
      raw_covered_ms: rawCoveredMs,
      in_range_covered_ms: null,
      outside_covered_ms: null,
      covered_seconds: Math.round((rawCoveredMs / 1000) * 10) / 10,
      episode_duration_ms: null,
      episode_duration_s: null,
      coverage_ratio: null,
      overrun_ms: null,
      overrun_seconds: null,
      out_of_range_cue_count: 0,
      entirely_outside_cue_count: 0,
    };
  }

  const clippedIntervals = [];
  let outOfRangeCueCount = 0;
  let entirelyOutsideCueCount = 0;

  for (const [s, e] of validIntervals) {
    if (s < 0 || e > durationMs) outOfRangeCueCount++;
    if (e <= 0 || s >= durationMs) {
      entirelyOutsideCueCount++;
      continue;
    }
    const cs = Math.max(0, s);
    const ce = Math.min(durationMs, e);
    if (ce > cs) clippedIntervals.push([cs, ce]);
  }

  const inRangeCoveredMs = unionDurationMs(clippedIntervals);
  const outsideCoveredMs = Math.max(0, rawCoveredMs - inRangeCoveredMs);
  const overrunMs = Math.max(0, lastEndMs - durationMs);
  const maxAllowedOverrunMs = Math.min(
    MAX_OVERRUN_TOLERANCE_MS,
    Math.max(MIN_OVERRUN_TOLERANCE_MS, Math.floor(durationMs * OVERRUN_TOLERANCE_PCT))
  );

  // Threshold comparison in exact integer milliseconds BEFORE rounding
  let coverageStatus;
  if (inRangeCoveredMs === 0) {
    coverageStatus = 'out_of_range';
  } else if (overrunMs > maxAllowedOverrunMs) {
    coverageStatus = 'excessive_overrun';
  } else if (inRangeCoveredMs * MIN_COVERAGE_RATIO_DEN < durationMs * MIN_COVERAGE_RATIO_NUM) {
    coverageStatus = 'suspected_incomplete';
  } else {
    coverageStatus = 'coverage_ok';
  }

  return {
    coverage_status: coverageStatus,
    first_start_ms: firstStartMs,
    last_end_ms: lastEndMs,
    first_start_s: firstStartS,
    last_end_s: lastEndS,
    raw_covered_ms: rawCoveredMs,
    in_range_covered_ms: inRangeCoveredMs,
    outside_covered_ms: outsideCoveredMs,
    covered_seconds: Math.round((inRangeCoveredMs / 1000) * 10) / 10,
    episode_duration_ms: durationMs,
    episode_duration_s: durationMs / 1000,
    coverage_ratio: Math.round((inRangeCoveredMs / durationMs) * 1000) / 1000,
    overrun_ms: overrunMs,
    overrun_seconds: Math.round((overrunMs / 1000) * 10) / 10,
    out_of_range_cue_count: outOfRangeCueCount,
    entirely_outside_cue_count: entirelyOutsideCueCount,
  };
}

function analyzeSrtContent(rawText, byteLength, episodeDurationSec, declaredType, requestUrl = null, decoding = null, episodeDurationMs = null) {
  const emptyResult = (content_status, reason) => ({
    content_status,
    coverage_status: 'not_applicable',
    compatibility_status: 'unknown',
    parser_compatible: false,
    core_parser_rows: 0,
    cue_count: 0,
    invalid_block_count: 0,
    decoding_issue: Boolean(decoding && decoding.decodingIssue),
    has_invalid_utf8: Boolean(decoding && decoding.hasInvalidUtf8),
    has_ufffd: Boolean(decoding && decoding.hasUfffd),
    ufffd_count: decoding ? (decoding.ufffdCount || 0) : 0,
    first_start_ms: null,
    last_end_ms: null,
    first_start_s: null,
    last_end_s: null,
    raw_covered_ms: 0,
    in_range_covered_ms: null,
    outside_covered_ms: null,
    covered_seconds: 0,
    episode_duration_s: episodeDurationSec || null,
    coverage_ratio: null,
    overrun_ms: null,
    overrun_seconds: null,
    out_of_range_cue_count: 0,
    entirely_outside_cue_count: 0,
    reason,
  });

  if (byteLength === 0) return emptyResult('empty_response', 'zero-byte response body');

  // Detect literal U+FFFD even when caller passes rawText directly without decoding metadata
  const literalUfffdCount = decoding ? decoding.ufffdCount : (rawText.match(/\uFFFD/g) || []).length;
  const hasInvalidUtf8 = Boolean(decoding && decoding.hasInvalidUtf8);
  const hasUfffd = literalUfffdCount > 0;
  const decodingIssue = hasInvalidUtf8 || hasUfffd;

  let text = rawText;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!text.trim()) return emptyResult('empty_response', 'whitespace-only response body');
  if (HTML_START_RE.test(text) || (HTML_PAGE_RE.test(text) && !text.includes('-->'))) {
    return emptyResult('html_error_page', 'HTML page returned instead of SRT');
  }
  const trimmed = text.trim();
  if (/^WEBVTT\b/.test(trimmed)) return emptyResult('unsupported_format', 'WebVTT format (not SRT)');
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    return emptyResult('unsupported_format', 'JSON format (not SRT)');
  }

  const blocks = trimmed.split(/\n(?:[ \t]*\n)+/).filter(b => b.trim());
  const validIntervals = [];
  const expectedCoreRows = [];
  let prevStartMs = -1;
  let invalidBlocks = 0;
  let badTimeCount = 0;
  let nonPositiveDurCount = 0;
  let backwardsStartCount = 0;
  let emptyTextCount = 0;
  let embeddedTsCount = 0;
  let sawAnyArrow = false;

  for (const b of blocks) {
    const lines = b.split('\n').map(l => l.trimEnd());
    let tsIdx = 0;
    if (lines.length >= 2 && /^\d+$/.test(lines[0].trim())) tsIdx = 1;
    const tsLine = (lines[tsIdx] || '').trim();
    if (tsLine.includes('-->')) sawAnyArrow = true;
    const m = SRT_TS_RE.exec(tsLine);
    if (!m) { invalidBlocks++; badTimeCount++; continue; }

    const startMs = parseSrtTimeMs(m[1], m[2], m[3], m[4]);
    const endMs = parseSrtTimeMs(m[5], m[6], m[7], m[8]);
    const bodyLines = lines.slice(tsIdx + 1);

    // Detect embedded second timestamp line without blank-line separator (even if reversed)
    if (bodyLines.some(line => EMBEDDED_TS_RE.test(line))) {
      invalidBlocks++;
      embeddedTsCount++;
      continue;
    }

    const strippedMarkup = bodyLines.join('\n').replace(/<[^>]+>/g, ' ');
    const visibleOnly = strippedMarkup.replace(INVISIBLE_OR_SPACE_RE, '');
    if (!visibleOnly) {
      invalidBlocks++;
      emptyTextCount++;
      continue;
    }
    if (endMs <= startMs) { invalidBlocks++; nonPositiveDurCount++; continue; }
    if (startMs < prevStartMs) { invalidBlocks++; backwardsStartCount++; continue; }

    prevStartMs = startMs;
    validIntervals.push([startMs, endMs]);
    expectedCoreRows.push([
      Math.floor(startMs / 1000),
      strippedMarkup.replace(/\s+/g, ' ').trim(),
    ]);
  }

  if (!sawAnyArrow && validIntervals.length === 0) {
    const r = emptyResult('unsupported_format', 'plain text or non-SRT content without SRT timestamps');
    r.invalid_block_count = invalidBlocks;
    r.decoding_issue = decodingIssue;
    r.has_invalid_utf8 = hasInvalidUtf8;
    r.has_ufffd = hasUfffd;
    r.ufffd_count = literalUfffdCount;
    return r;
  }

  const compat = checkCoreParserCompatibility(rawText, requestUrl, expectedCoreRows);

  if (validIntervals.length === 0) {
    const r = emptyResult(
      decodingIssue ? 'encoding_error' : 'invalid_srt',
      'no valid SRT cues (' + invalidBlocks + ' invalid block(s): bad_ts=' + badTimeCount +
      ', embedded_ts=' + embeddedTsCount + ', non_positive=' + nonPositiveDurCount +
      ', backwards=' + backwardsStartCount + ', empty_text=' + emptyTextCount + ')'
    );
    r.compatibility_status = compat.compatibility_status;
    r.parser_compatible = compat.parser_compatible;
    r.core_parser_rows = compat.core_parser_rows;
    r.invalid_block_count = invalidBlocks;
    r.decoding_issue = decodingIssue;
    r.has_invalid_utf8 = hasInvalidUtf8;
    r.has_ufffd = hasUfffd;
    r.ufffd_count = literalUfffdCount;
    return r;
  }

  const cov = evaluateCoverage(validIntervals, episodeDurationSec, episodeDurationMs);

  if (decodingIssue) {
    return {
      content_status: 'encoding_error',
      ...cov,
      compatibility_status: compat.compatibility_status,
      parser_compatible: compat.parser_compatible,
      core_parser_rows: compat.core_parser_rows,
      cue_count: validIntervals.length,
      invalid_block_count: invalidBlocks,
      decoding_issue: true,
      has_invalid_utf8: hasInvalidUtf8,
      has_ufffd: hasUfffd,
      ufffd_count: literalUfffdCount,
      reason: 'UTF-8 decoding issue detected (invalid_utf8=' + hasInvalidUtf8 + ', ufffd=' + literalUfffdCount + ')',
    };
  }

  if (invalidBlocks > 0) {
    return {
      content_status: 'partially_broken_srt',
      ...cov,
      compatibility_status: compat.compatibility_status,
      parser_compatible: compat.parser_compatible,
      core_parser_rows: compat.core_parser_rows,
      cue_count: validIntervals.length,
      invalid_block_count: invalidBlocks,
      decoding_issue: false,
      has_invalid_utf8: false,
      has_ufffd: false,
      ufffd_count: 0,
      reason: validIntervals.length + ' valid cue(s) but ' + invalidBlocks +
        ' broken block(s) (bad_ts=' + badTimeCount + ', embedded_ts=' + embeddedTsCount +
        ', non_positive=' + nonPositiveDurCount + ', backwards=' + backwardsStartCount +
        ', empty_text=' + emptyTextCount + ')',
    };
  }

  const reason = compat.compatibility_status === 'compatible'
    ? 'valid timed SRT compatible with lib/core.js (' + cov.coverage_status + ')'
    : compat.compatibility_reason;

  return {
    content_status: 'valid_srt',
    ...cov,
    compatibility_status: compat.compatibility_status,
    parser_compatible: compat.parser_compatible,
    core_parser_rows: compat.core_parser_rows,
    cue_count: validIntervals.length,
    invalid_block_count: 0,
    decoding_issue: false,
    has_invalid_utf8: false,
    has_ufffd: false,
    ufffd_count: 0,
    reason,
  };
}

function rankTranscriptTags(tags) {
  const score = t => {
    const type = (t.type || '').toLowerCase();
    const url = (t.url || '').split('?')[0].toLowerCase();
    if (type.includes('srt') || type.includes('subrip') || url.endsWith('.srt')) return 0;
    if (type.includes('vtt') || url.endsWith('.vtt')) return 1;
    if (type.includes('json') || url.endsWith('.json')) return 2;
    return 3;
  };
  return tags
    .map((t, idx) => ({ ...t, _origIdx: idx }))
    .sort((a, b) => score(a) - score(b) || a._origIdx - b._origIdx);
}

function candidateTier(c) {
  if (c.reachability !== 'ok') return 0;
  if (c.content_status === 'valid_srt' && c.parser_compatible) {
    if (c.coverage_status === 'coverage_ok') return 7;
    if (c.coverage_status === 'coverage_unknown') return 6;
    if (c.coverage_status === 'suspected_incomplete') return 5;
    return 4;
  }
  if (c.content_status === 'valid_srt') return 3;
  if (c.content_status === 'partially_broken_srt') return 2;
  return 1;
}

function isBetterCandidate(a, b) {
  if (!b) return true;
  const ta = candidateTier(a);
  const tb = candidateTier(b);
  if (ta !== tb) return ta > tb;
  const covA = a.in_range_covered_ms !== null ? a.in_range_covered_ms : (a.raw_covered_ms || 0);
  const covB = b.in_range_covered_ms !== null ? b.in_range_covered_ms : (b.raw_covered_ms || 0);
  if (covA !== covB) return covA > covB;
  const ovA = a.overrun_ms !== null ? a.overrun_ms : Number.MAX_SAFE_INTEGER;
  const ovB = b.overrun_ms !== null ? b.overrun_ms : Number.MAX_SAFE_INTEGER;
  if (ovA !== ovB) return ovA < ovB;
  if ((a.invalid_block_count || 0) !== (b.invalid_block_count || 0)) {
    return (a.invalid_block_count || 0) < (b.invalid_block_count || 0);
  }
  return (a._origIdx ?? 0) < (b._origIdx ?? 0);
}

function classifyOutcome(row) {
  if (row.match_status === 'feed_error') return 'feed_error';
  if (row.match_status === 'inconclusive') return 'inconclusive';
  if (row.match_status === 'no_rss_match') return 'no_rss_match';
  if (row.match_status === 'rss_item_skipped_missing_metadata') return 'rss_item_skipped_missing_metadata';
  if (row.match_status === 'ambiguous_rss_match') return 'ambiguous_rss_match';
  if (row.match_status === 'matched_no_transcript_tag') return 'matched_no_transcript_tag';
  if (row.match_status === 'matched_unreadable_transcript_tag') return 'unreadable_transcript_tag';
  if (row.reachability === 'audio_enclosure_rejected' || row.reachability === 'audio_redirect_rejected') {
    return 'audio_enclosure_rejected';
  }
  if (row.reachability !== 'ok') return 'transcript_unreachable';
  if (row.content_status === 'valid_srt' && row.compatibility_status === 'compatible') {
    if (row.coverage_status === 'coverage_ok') return 'valid_srt_coverage_ok';
    if (row.coverage_status === 'suspected_incomplete') return 'valid_srt_suspected_incomplete';
    if (row.coverage_status === 'out_of_range') return 'valid_srt_out_of_range';
    if (row.coverage_status === 'excessive_overrun') return 'valid_srt_excessive_overrun';
    return 'valid_srt_coverage_unknown';
  }
  if (row.content_status === 'valid_srt' && row.compatibility_status === 'unknown') {
    return 'parser_compatibility_unknown';
  }
  if (row.content_status === 'valid_srt' && !row.parser_compatible) return 'parser_incompatible';
  return row.content_status;
}

function prepareExclusiveOutDir(outDir, repoRoot = ROOT) {
  const resolved = path.resolve(outDir);
  const resolvedRoot = path.resolve(repoRoot);
  if (resolved === resolvedRoot) {
    throw new Error('Refusing to use repository root as output directory');
  }
  const rel = path.relative(resolvedRoot, resolved);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    const firstSeg = rel.split(path.sep)[0];
    if (PROTECTED_REPO_DIRS.has(firstSeg)) {
      throw new Error('Refusing to write output inside protected repository directory: ' + firstSeg);
    }
  }
  try {
    fs.mkdirSync(resolved, { recursive: false });
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      throw new Error('Output directory already exists (refusing to overwrite previous results): ' + path.basename(resolved));
    }
    throw new Error('Cannot create new output directory: ' + sanitizeReason(err ? err.code || err.message : 'unknown error'));
  }
  return resolved;
}

function csvEscape(v) {
  let s = Array.isArray(v) ? v.join(';') : (v === null || v === undefined ? '' : String(v));
  // Neutralize spreadsheet formula injection on string cells
  if (typeof v !== 'number' && /^[ \t]*[=+\-@\t\r]/.test(s)) {
    s = "'" + s;
  }
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

async function runPool(items, concurrency, fn) {
  let idx = 0;
  const results = new Array(items.length);
  const workers = Array.from({ length: Math.min(concurrency, items.length || 1) }, async () => {
    while (idx < items.length) {
      const cur = idx++;
      results[cur] = await fn(items[cur], cur);
    }
  });
  await Promise.all(workers);
  return results;
}

async function sweepShow({
  showId,
  queueEpisodes,
  feedUrl,
  feedXml = null,
  overlapMap = null,
  concurrency = DEFAULT_CONCURRENCY,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  feedTimeoutMs = DEFAULT_FEED_TIMEOUT_MS,
  retries = DEFAULT_RETRIES,
  retryBaseMs = DEFAULT_RETRY_BASE_MS,
  maxRetryAfterMs = DEFAULT_MAX_RETRY_AFTER_MS,
  maxCandidates = DEFAULT_MAX_CANDIDATES,
  allowPrivateHosts = false,
  dnsLookup = dns.lookup,
  httpModule = http,
  httpsModule = https,
  outDir = null,
  repoRoot = ROOT,
  sourceMeta = {},
} = {}) {
  const sid = validateShowId(showId);
  validateBoundedInt('concurrency', concurrency, MIN_CONCURRENCY, MAX_CONCURRENCY);
  validateBoundedInt('timeoutMs', timeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
  validateBoundedInt('feedTimeoutMs', feedTimeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
  validateBoundedInt('retries', retries, 0, MAX_RETRIES);
  validateBoundedInt('retryBaseMs', retryBaseMs, 0, MAX_RETRY_BASE_MS);
  validateBoundedInt('maxRetryAfterMs', maxRetryAfterMs, 0, MAX_RETRY_AFTER_CAP_MS);
  validateBoundedInt('maxCandidates', maxCandidates, 1, MAX_CANDIDATES_LIMIT);
  if (!Array.isArray(queueEpisodes)) {
    throw new Error('Invalid queueEpisodes: expected array');
  }

  // Enforce exclusive output directory creation BEFORE any network download
  const resolvedOutDir = outDir ? prepareExclusiveOutDir(outDir, repoRoot) : null;
  const startedAt = new Date().toISOString();

  const seenQueue = new Set();
  const duplicateQueueIds = [];
  const invalidQueueRowIndices = [];
  const uniqueQueue = [];
  for (let i = 0; i < queueEpisodes.length; i++) {
    const ep = queueEpisodes[i];
    const eid = ep && typeof ep === 'object' && !Array.isArray(ep) && typeof ep.episode_id === 'string'
      ? ep.episode_id.trim()
      : '';
    if (!eid || !EPISODE_ID_RE.test(eid) || !eid.startsWith(sid + '-')) {
      invalidQueueRowIndices.push(i);
      continue;
    }
    if (seenQueue.has(eid)) { duplicateQueueIds.push(eid); continue; }
    seenQueue.add(eid);
    uniqueQueue.push({ ...ep, episode_id: eid });
  }
  const invalidQueueRows = invalidQueueRowIndices.length;
  const queueStatus = invalidQueueRows > 0 ? 'invalid_rows' : (queueEpisodes.length === 0 ? 'empty' : 'ok');

  const getOverlap = eid => {
    if (!overlapMap) return { overlap_status: 'unknown', open_prs: [], active_claims: [] };
    const entry = overlapMap instanceof Map ? overlapMap.get(eid) : overlapMap[eid];
    if (!entry) return { overlap_status: 'none_known', open_prs: [], active_claims: [] };
    const prs = entry.open_prs || [];
    const claims = entry.active_claims || [];
    return {
      overlap_status: (prs.length || claims.length) ? 'overlap_detected' : 'none_known',
      open_prs: prs,
      active_claims: claims,
    };
  };

  const makeBaseRow = (ep, match_status, rss_match_count, rawTagCount, content_status, reason, durationSec, durationStatus = 'missing') => {
    const eid = ep.episode_id;
    const ov = getOverlap(eid);
    const row = {
      episode_id: eid,
      show_id: sid,
      date: ep.date || '',
      match_status,
      rss_match_count,
      transcript_tag_count: rawTagCount,
      unique_candidate_count: 0,
      tags_checked: 0,
      skipped_duplicate_tag_count: 0,
      skipped_audio_tag_count: 0,
      unreadable_transcript_tag_count: 0,
      selection_aborted: false,
      selection_abort_reason: '',
      upstream_pick_status: 'not_applicable',
      upstream_default_url: '',
      differs_from_upstream_pick: false,
      selected_url: '',
      selected_type: '',
      reachability: 'not_checked',
      http_status: null,
      attempts: 0,
      content_status,
      coverage_status: 'not_applicable',
      compatibility_status: 'unknown',
      parser_compatible: false,
      core_parser_rows: 0,
      cue_count: 0,
      invalid_block_count: 0,
      decoding_issue: false,
      has_invalid_utf8: false,
      has_ufffd: false,
      ufffd_count: 0,
      first_start_ms: null,
      last_end_ms: null,
      first_start_s: null,
      last_end_s: null,
      raw_covered_ms: 0,
      in_range_covered_ms: null,
      outside_covered_ms: null,
      covered_seconds: 0,
      episode_duration_s: durationSec || null,
      duration_status: durationStatus,
      coverage_ratio: null,
      overrun_ms: null,
      overrun_seconds: null,
      out_of_range_cue_count: 0,
      entirely_outside_cue_count: 0,
      overlap_status: ov.overlap_status,
      open_prs: ov.open_prs,
      active_claims: ov.active_claims,
      reason: sanitizeReason(reason),
    };
    row.outcome = classifyOutcome(row);
    return row;
  };

  let xml = feedXml;
  let feedStatus = 'ok';
  let feedErrorReason = '';

  if (xml === null) {
    const feedFetchInfo = await fetchSafeText(feedUrl, {
      timeoutMs: feedTimeoutMs,
      maxBytes: MAX_FEED_BYTES,
      retries,
      retryBaseMs,
      maxRetryAfterMs,
      retryEmpty200: true,
      allowPrivateHosts,
      rejectAudio: true,
      dnsLookup,
      httpModule,
      httpsModule,
    });
    if (!feedFetchInfo.ok) {
      feedStatus = 'feed_error';
      feedErrorReason = 'failed to fetch RSS feed (' + feedFetchInfo.reachability + '): ' + feedFetchInfo.error;
    } else {
      xml = feedFetchInfo.text;
    }
  }

  let parsedFeed = {
    link: '',
    items: [],
    skippedItems: [],
    diagnostics: {
      raw_item_count: 0,
      parsed_item_count: 0,
      upstream_parsed_item_count: 0,
      skipped_item_count: 0,
      unidentifiable_item_count: 0,
      items_with_invalid_duration: 0,
    },
  };
  if (feedStatus === 'ok') {
    const validity = inspectFeedValidity(xml, uniqueQueue.length);
    if (validity.feed_status !== 'ok') {
      feedStatus = validity.feed_status;
      feedErrorReason = validity.reason;
    } else {
      parsedFeed = parseFeedWithDurations(xml);
      if (parsedFeed.diagnostics.raw_item_count > 0 && parsedFeed.items.length === 0 && uniqueQueue.length > 0) {
        feedStatus = 'inconclusive';
        feedErrorReason = 'feed parser skipped all ' + parsedFeed.diagnostics.raw_item_count + ' raw <item> elements (missing required title/enclosure/pubDate)';
      }
    }
  }

  const rssById = new Map();
  const skippedById = new Map();
  if (feedStatus === 'ok') {
    for (const it of parsedFeed.items) {
      const eid = computeEpisodeId(sid, it);
      if (!eid) continue;
      if (!rssById.has(eid)) rssById.set(eid, []);
      rssById.get(eid).push(it);
    }
    for (const it of parsedFeed.skippedItems) {
      const eid = computeEpisodeId(sid, it);
      if (!eid) continue;
      if (!skippedById.has(eid)) skippedById.set(eid, []);
      skippedById.get(eid).push(it);
    }
  }

  let rows;
  if (feedStatus !== 'ok') {
    rows = uniqueQueue.map(ep => makeBaseRow(ep, feedStatus, 0, 0, 'not_checked', feedErrorReason, null, 'missing'));
  } else {
    rows = await runPool(uniqueQueue, concurrency, async ep => {
      const eid = ep.episode_id;
      const ov = getOverlap(eid);
      const matches = rssById.get(eid) || [];
      const skippedMatches = skippedById.get(eid) || [];

      if (matches.length === 0) {
        if (skippedMatches.length > 0) {
          const totalTags = skippedMatches.reduce((s, m) => s + (m.rawTranscriptTagCount || 0), 0);
          const missingSet = new Set();
          for (const sm of skippedMatches) {
            for (const f of (sm.missingUpstreamFields || [])) missingSet.add(f);
          }
          const r = makeBaseRow(
            ep,
            'rss_item_skipped_missing_metadata',
            skippedMatches.length,
            totalTags,
            'not_checked',
            'RSS item matched by GUID/enclosure hash but skipped by lib/core.js (missing ' + [...missingSet].join(', ') + ')',
            skippedMatches.length === 1 ? skippedMatches[0].durationSec : null,
            skippedMatches.length === 1 ? skippedMatches[0].durationStatus : 'missing'
          );
          r.upstream_parser_matched = false;
          return r;
        }
        if (parsedFeed.diagnostics.unidentifiable_item_count > 0) {
          return makeBaseRow(
            ep,
            'inconclusive',
            0,
            0,
            'not_checked',
            'episode_id not found in identifiable RSS items and feed has ' + parsedFeed.diagnostics.unidentifiable_item_count + ' unidentifiable item(s) missing guid and enclosure',
            null,
            'missing'
          );
        }
        return makeBaseRow(ep, 'no_rss_match', 0, 0, 'not_checked', 'episode_id not found in RSS feed by GUID/enclosure hash', null, 'missing');
      }
      if (matches.length + skippedMatches.length > 1) {
        const allM = [...matches, ...skippedMatches];
        const totalTags = allM.reduce((s, m) => s + (m.rawTranscriptTagCount || 0), 0);
        return makeBaseRow(ep, 'ambiguous_rss_match', allM.length, totalTags, 'not_checked', 'ambiguous: ' + allM.length + ' RSS items hashed to the same episode_id', null, 'missing');
      }

      const item = matches[0];
      const rawTagCount = item.rawTranscriptTagCount || 0;
      const unreadableCount = item.unreadableTranscriptTagCount || 0;
      const parsedTags = item.tr || [];

      if (rawTagCount === 0 && parsedTags.length === 0) {
        return makeBaseRow(ep, 'matched_no_transcript_tag', 1, 0, 'no_transcript_tag', 'matched in RSS but item has no <podcast:transcript> tag', item.durationSec, item.durationStatus);
      }
      if (parsedTags.length === 0 && rawTagCount > 0) {
        const r = makeBaseRow(ep, 'matched_unreadable_transcript_tag', 1, rawTagCount, 'unreadable_transcript_tag', 'item has ' + rawTagCount + ' <podcast:transcript> tag(s) unreadable by lib/core.js (e.g. non-standard XML attributes or missing url)', item.durationSec, item.durationStatus);
        r.unreadable_transcript_tag_count = unreadableCount;
        return r;
      }

      const knownAudioUrls = new Set();
      if (item.audio) {
        knownAudioUrls.add(item.audio);
        knownAudioUrls.add(normalizeUrlForCompare(item.audio));
        knownAudioUrls.add(C.audioKey(item.audio).trim().toLowerCase());
      }

      const upstreamStatus = item.upstreamMatchStatus || (item.upstreamMatched ? 'matched' : 'unknown');
      const upstreamUncertain = upstreamStatus !== 'matched';
      const upstreamPickRaw = upstreamUncertain ? '' : (C.pickTranscript(item.upstreamTr || []) || '');
      const upstreamDefaultUrl = sanitizeUrl(upstreamPickRaw);
      const upstreamPickStatus = upstreamUncertain
        ? (upstreamStatus === 'ambiguous' ? 'ambiguous' : 'unknown')
        : (upstreamPickRaw ? 'compared' : 'upstream_no_pick');

      // Deduplicate & rank candidates while filtering known audio enclosures before fetching
      const ranked = rankTranscriptTags(parsedTags);
      const seenUrls = new Set();
      let skippedDuplicates = 0;
      let skippedAudio = 0;
      const uniqueCandidates = [];
      let firstAudioCandidate = null;

      for (const tag of ranked) {
        if (seenUrls.has(tag.url)) {
          skippedDuplicates++;
          continue;
        }
        seenUrls.add(tag.url);

        const isKnownAudio = matchesKnownAudio(tag.url, knownAudioUrls);
        const audioDest = isAudioDestination(tag.url, tag.type);
        if (isKnownAudio || audioDest) {
          skippedAudio++;
          if (!firstAudioCandidate) {
            firstAudioCandidate = {
              _rawUrl: tag.url,
              selected_url: sanitizeUrl(tag.url),
              selected_type: tag.type || '',
              reachability: 'audio_enclosure_rejected',
              http_status: null,
              attempts: 0,
              content_status: 'not_checked',
              coverage_status: 'not_applicable',
              compatibility_status: 'unknown',
              parser_compatible: false,
              core_parser_rows: 0,
              cue_count: 0,
              invalid_block_count: 0,
              decoding_issue: false,
              has_invalid_utf8: false,
              has_ufffd: false,
              ufffd_count: 0,
              first_start_ms: null,
              last_end_ms: null,
              first_start_s: null,
              last_end_s: null,
              raw_covered_ms: 0,
              in_range_covered_ms: null,
              outside_covered_ms: null,
              covered_seconds: 0,
              episode_duration_s: item.durationSec,
              coverage_ratio: null,
              overrun_ms: null,
              overrun_seconds: null,
              out_of_range_cue_count: 0,
              entirely_outside_cue_count: 0,
              reason: isKnownAudio ? 'transcript URL matches audio enclosure (not fetched)' : 'transcript tag points to audio/video destination (not fetched)',
              _origIdx: tag._origIdx,
            };
          }
          continue;
        }
        uniqueCandidates.push(tag);
      }

      if (uniqueCandidates.length === 0 && firstAudioCandidate) {
        const { _origIdx, _rawUrl, ...chosen } = firstAudioCandidate;
        const row = {
          episode_id: eid,
          show_id: sid,
          date: ep.date || item.date || '',
          match_status: 'matched_with_transcript',
          rss_match_count: 1,
          transcript_tag_count: rawTagCount,
          unique_candidate_count: 0,
          tags_checked: 0,
          skipped_duplicate_tag_count: skippedDuplicates,
          skipped_audio_tag_count: skippedAudio,
          unreadable_transcript_tag_count: unreadableCount,
          selection_aborted: false,
          selection_abort_reason: '',
          upstream_parser_matched: !upstreamUncertain,
          upstream_pick_status: upstreamPickStatus,
          upstream_default_url: upstreamDefaultUrl,
          differs_from_upstream_pick: upstreamUncertain ? null : (_rawUrl !== upstreamPickRaw),
          ...chosen,
          duration_status: item.durationStatus,
          overlap_status: ov.overlap_status,
          open_prs: ov.open_prs,
          active_claims: ov.active_claims,
        };
        row.outcome = classifyOutcome(row);
        return row;
      }

      const selectionAborted = uniqueCandidates.length > maxCandidates;
      const toCheck = selectionAborted ? uniqueCandidates.slice(0, maxCandidates) : uniqueCandidates;
      let best = null;
      let checked = 0;

      for (const tag of toCheck) {
        checked++;
        const f = await fetchSafeText(tag.url, {
          timeoutMs,
          maxBytes: MAX_TRANSCRIPT_BYTES,
          retries,
          retryBaseMs,
          maxRetryAfterMs,
          retryEmpty200: true,
          allowPrivateHosts,
          rejectAudio: true,
          knownAudioUrls,
          dnsLookup,
          httpModule,
          httpsModule,
        });

        let candidate;
        if (!f.ok) {
          candidate = {
            _rawUrl: tag.url,
            selected_url: sanitizeUrl(tag.url),
            selected_type: tag.type || '',
            reachability: f.reachability,
            http_status: f.status,
            attempts: f.attempts,
            content_status: 'not_checked',
            coverage_status: 'not_applicable',
            compatibility_status: 'unknown',
            parser_compatible: false,
            core_parser_rows: 0,
            cue_count: 0,
            invalid_block_count: 0,
            decoding_issue: false,
            has_invalid_utf8: false,
            has_ufffd: false,
            ufffd_count: 0,
            first_start_ms: null,
            last_end_ms: null,
            first_start_s: null,
            last_end_s: null,
            raw_covered_ms: 0,
            in_range_covered_ms: null,
            outside_covered_ms: null,
            covered_seconds: 0,
            episode_duration_s: item.durationSec,
            coverage_ratio: null,
            overrun_ms: null,
            overrun_seconds: null,
            out_of_range_cue_count: 0,
            entirely_outside_cue_count: 0,
            reason: sanitizeReason(f.error),
            _origIdx: tag._origIdx,
          };
        } else {
          // Verify compatibility against the exact tag.url as lib/core.js sees it
          const analysis = analyzeSrtContent(
            f.text,
            f.bytes,
            item.durationSec,
            tag.type || f.contentType,
            tag.url,
            f.decoding,
            item.durationMs
          );
          candidate = {
            _rawUrl: tag.url,
            selected_url: sanitizeUrl(tag.url),
            selected_type: tag.type || f.contentType || '',
            reachability: 'ok',
            http_status: f.status,
            attempts: f.attempts,
            ...analysis,
            reason: sanitizeReason(analysis.reason),
            _origIdx: tag._origIdx,
          };
        }

        if (isBetterCandidate(candidate, best)) {
          best = candidate;
        }
      }

      const { _origIdx, _rawUrl, ...chosen } = best;
      const row = {
        episode_id: eid,
        show_id: sid,
        date: ep.date || item.date || '',
        match_status: 'matched_with_transcript',
        rss_match_count: 1,
        transcript_tag_count: rawTagCount,
        unique_candidate_count: uniqueCandidates.length,
        tags_checked: checked,
        skipped_duplicate_tag_count: skippedDuplicates,
        skipped_audio_tag_count: skippedAudio,
        unreadable_transcript_tag_count: unreadableCount,
        selection_aborted: selectionAborted,
        selection_abort_reason: selectionAborted ? 'candidate_limit_reached (' + maxCandidates + ')' : '',
        upstream_parser_matched: !upstreamUncertain,
        upstream_pick_status: upstreamPickStatus,
        upstream_default_url: upstreamDefaultUrl,
        differs_from_upstream_pick: upstreamUncertain ? null : (_rawUrl !== upstreamPickRaw),
        ...chosen,
        duration_status: item.durationStatus,
        overlap_status: ov.overlap_status,
        open_prs: ov.open_prs,
        active_claims: ov.active_claims,
      };
      row.outcome = classifyOutcome(row);
      return row;
    });
  }

  rows.sort((a, b) => a.episode_id.localeCompare(b.episode_id));

  const countsByOutcome = {};
  const countsByReachability = {};
  const countsByContent = {};
  const countsByCoverage = {};
  const countsByCompatibility = {};
  let overlapCount = 0;
  let parserCompatibleCount = 0;
  let differsFromUpstreamCount = 0;
  let upstreamPickUncertainCount = 0;
  let selectionAbortedCount = 0;
  let itemsWithUnreadableTags = 0;

  for (const r of rows) {
    countsByOutcome[r.outcome] = (countsByOutcome[r.outcome] || 0) + 1;
    countsByReachability[r.reachability] = (countsByReachability[r.reachability] || 0) + 1;
    countsByContent[r.content_status] = (countsByContent[r.content_status] || 0) + 1;
    countsByCoverage[r.coverage_status] = (countsByCoverage[r.coverage_status] || 0) + 1;
    countsByCompatibility[r.compatibility_status] = (countsByCompatibility[r.compatibility_status] || 0) + 1;
    if (r.overlap_status === 'overlap_detected') overlapCount++;
    if (r.parser_compatible) parserCompatibleCount++;
    if (r.differs_from_upstream_pick === true) differsFromUpstreamCount++;
    if (r.upstream_pick_status === 'unknown' || r.upstream_pick_status === 'ambiguous') upstreamPickUncertainCount++;
    if (r.selection_aborted) selectionAbortedCount++;
    if (r.unreadable_transcript_tag_count > 0) itemsWithUnreadableTags++;
  }

  const summary = {
    show_id: sid,
    feed_url: sanitizeUrl(feedUrl || ''),
    run_status: feedStatus !== 'ok' ? 'failed' : (invalidQueueRows > 0 ? 'incomplete' : 'ok'),
    queue_status: queueStatus,
    feed_status: feedStatus,
    feed_error_reason: sanitizeReason(feedErrorReason),
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    source_meta: sourceMeta,
    queue_input_rows: queueEpisodes.length,
    queue_unique_episodes: uniqueQueue.length,
    invalid_queue_rows: invalidQueueRows,
    invalid_queue_row_indices: invalidQueueRowIndices,
    duplicate_queue_count: duplicateQueueIds.length,
    duplicate_queue_ids: duplicateQueueIds,
    rss_total_items: parsedFeed.items.length,
    rss_unique_episode_ids: rssById.size,
    feed_diagnostics: {
      ...parsedFeed.diagnostics,
      items_with_unreadable_transcript_tags: itemsWithUnreadableTags,
    },
    parser_compatible_episodes: parserCompatibleCount,
    differs_from_upstream_pick_episodes: differsFromUpstreamCount,
    upstream_pick_uncertain_episodes: upstreamPickUncertainCount,
    selection_aborted_episodes: selectionAbortedCount,
    overlap_detected_episodes: overlapCount,
    overlap_data_available: Boolean(overlapMap),
    coverage_screening_threshold: MIN_COVERAGE_RATIO,
    counts_by_outcome: countsByOutcome,
    counts_by_reachability: countsByReachability,
    counts_by_content_status: countsByContent,
    counts_by_coverage_status: countsByCoverage,
    counts_by_compatibility_status: countsByCompatibility,
    note: 'Dry-run only. The 25% coverage threshold is a low-coverage screening signal, not proof of completeness. Technical readability and parser compatibility do not grant republication rights or imply automatic importability.',
  };

  if (resolvedOutDir) {
    const jsonlPath = path.join(resolvedOutDir, 'show-' + sid + '-results.jsonl');
    const csvPath = path.join(resolvedOutDir, 'show-' + sid + '-results.csv');
    const summaryPath = path.join(resolvedOutDir, 'show-' + sid + '-summary.json');
    fs.writeFileSync(jsonlPath, rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), { encoding: 'utf8', flag: 'wx' });
    const cols = [
      'episode_id', 'show_id', 'date', 'outcome', 'match_status', 'rss_match_count',
      'transcript_tag_count', 'unique_candidate_count', 'tags_checked',
      'skipped_duplicate_tag_count', 'skipped_audio_tag_count', 'unreadable_transcript_tag_count',
      'selection_aborted', 'selection_abort_reason', 'upstream_pick_status', 'differs_from_upstream_pick',
      'reachability', 'http_status', 'attempts', 'content_status', 'coverage_status',
      'compatibility_status', 'parser_compatible', 'core_parser_rows',
      'cue_count', 'invalid_block_count', 'decoding_issue', 'ufffd_count',
      'first_start_s', 'last_end_s', 'covered_seconds', 'episode_duration_s', 'duration_status',
      'coverage_ratio', 'overrun_seconds', 'out_of_range_cue_count',
      'overlap_status', 'open_prs', 'active_claims',
      'selected_type', 'selected_url', 'upstream_default_url', 'reason',
    ];
    const csvLines = [cols.join(','), ...rows.map(r => cols.map(c => csvEscape(r[c])).join(','))];
    fs.writeFileSync(csvPath, csvLines.join('\n') + '\n', { encoding: 'utf8', flag: 'wx' });
    fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  }

  return { summary, rows };
}

function parseIntArg(flag, raw, min, max) {
  if (raw === undefined || raw.startsWith('--')) {
    throw new Error('Missing value for ' + flag);
  }
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new Error('Invalid integer for ' + flag + ': ' + raw);
  }
  const n = Number(raw.trim());
  return validateBoundedInt(flag, n, min, max);
}

function parseArgs(argv) {
  const args = {
    show: null,
    out: null,
    overlapFile: null,
    concurrency: DEFAULT_CONCURRENCY,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    retries: DEFAULT_RETRIES,
    maxCandidates: DEFAULT_MAX_CANDIDATES,
    root: ROOT,
  };
  const takeVal = (flag, idx) => {
    const v = argv[idx + 1];
    if (v === undefined || v.startsWith('--')) throw new Error('Missing value for ' + flag);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--show') { args.show = validateShowId(takeVal('--show', i)); i++; }
    else if (a === '--out') { args.out = takeVal('--out', i); i++; }
    else if (a === '--overlap-file') { args.overlapFile = takeVal('--overlap-file', i); i++; }
    else if (a === '--concurrency') { args.concurrency = parseIntArg('--concurrency', argv[++i], MIN_CONCURRENCY, MAX_CONCURRENCY); }
    else if (a === '--timeout-ms') { args.timeoutMs = parseIntArg('--timeout-ms', argv[++i], MIN_TIMEOUT_MS, MAX_TIMEOUT_MS); }
    else if (a === '--retries') { args.retries = parseIntArg('--retries', argv[++i], 0, MAX_RETRIES); }
    else if (a === '--max-candidates') { args.maxCandidates = parseIntArg('--max-candidates', argv[++i], 1, MAX_CANDIDATES_LIMIT); }
    else if (a === '--root') { args.root = path.resolve(takeVal('--root', i)); i++; }
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error('Unknown argument: ' + a);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.show || !args.out) {
    console.log(
      'Usage: node scripts/rss_transcript_sweep.js --show <SHOW_ID> --out <NEW_OUT_DIR>\n' +
      'Optional flags: --overlap-file <JSON> --concurrency <1-8> --timeout-ms <100-60000> --retries <0-5> --max-candidates <1-50>'
    );
    process.exit(args.help ? 0 : 1);
  }
  const sid = validateShowId(args.show);
  const queuePath = path.join(args.root, 'queue', 'shows', sid + '.json');
  const feedsPath = path.join(args.root, 'feeds.json');
  if (!fs.existsSync(queuePath)) throw new Error('Queue file not found for show ' + sid);
  if (!fs.existsSync(feedsPath)) throw new Error('Feeds file not found');

  const queueJson = JSON.parse(fs.readFileSync(queuePath, 'utf8'));
  if (!queueJson || typeof queueJson !== 'object' || Array.isArray(queueJson) || !Array.isArray(queueJson.episodes)) {
    throw new Error('Invalid queue structure: expected JSON object with an episodes array');
  }
  const feedsJson = JSON.parse(fs.readFileSync(feedsPath, 'utf8'));
  const feedEntry = feedsJson[sid];
  if (!feedEntry || !feedEntry.feed) throw new Error('Show ' + sid + ' not found in feeds.json');

  let overlapMap = null;
  if (args.overlapFile) {
    overlapMap = JSON.parse(fs.readFileSync(args.overlapFile, 'utf8'));
  }

  const { summary } = await sweepShow({
    showId: sid,
    queueEpisodes: queueJson.episodes,
    feedUrl: feedEntry.feed,
    overlapMap,
    concurrency: args.concurrency,
    timeoutMs: args.timeoutMs,
    retries: args.retries,
    maxCandidates: args.maxCandidates,
    outDir: path.resolve(args.out),
    repoRoot: args.root,
    sourceMeta: { queue_file: 'queue/shows/' + sid + '.json', feeds_file: 'feeds.json' },
  });

  console.log(JSON.stringify(summary, null, 2));
  if (summary.run_status !== 'ok') {
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error('Error:', sanitizeReason(err ? err.message : 'unknown error'));
    process.exit(1);
  });
}

module.exports = {
  DEFAULT_CONCURRENCY,
  MAX_CONCURRENCY,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_RETRIES,
  MAX_RETRIES,
  DEFAULT_MAX_CANDIDATES,
  MAX_CANDIDATES_LIMIT,
  MAX_FEED_BYTES,
  MAX_TRANSCRIPT_BYTES,
  MIN_COVERAGE_RATIO,
  sanitizeUrl,
  sanitizeReason,
  csvEscape,
  isAudioDestination,
  isPrivateIp,
  parseIpv6Groups,
  assertPublicDestinationBeforeRequest,
  assertPublicHttpUrl,
  createPinnedLookup,
  requestPinnedOnce,
  parseRetryAfterMs,
  fetchSafeText,
  parseItunesDurationMs,
  parseItunesDuration,
  parseXmlAttributes,
  parseXmlAttr,
  scanRssFeed,
  inspectFeedValidity,
  parseFeedWithDurations,
  computeEpisodeId,
  unionDurationMs,
  unionDurationSeconds,
  simulateCoreReadTranscript,
  checkCoreParserCompatibility,
  coreParserRowCount,
  evaluateCoverage,
  analyzeSrtContent,
  prepareExclusiveOutDir,
  parseArgs,
  sweepShow,
};
