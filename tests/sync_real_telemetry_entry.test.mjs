import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const SCRIPT = resolve(ROOT, 'scripts/sync-real-telemetry.mjs');
const SNAPSHOT = resolve(ROOT, 'data/real-snapshot.json');

function runWithPreload(preloadCode) {
  let stdout = '';
  let exitCode = 0;
  try {
    stdout = execFileSync(
      process.execPath,
      [`--import=data:text/javascript,${encodeURIComponent(preloadCode)}`, SCRIPT, '--registry-read-only'],
      { encoding: 'utf8', cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] }
    );
  } catch (err) {
    exitCode = err.status ?? -1;
    stdout = String(err.stdout || '');
  }
  return { exitCode, stdout, parsed: JSON.parse(stdout) };
}

function computeFullPayloadHash(parsed) {
  const copy = { ...parsed };
  delete copy.evidence_sha256;
  return createHash('sha256').update(JSON.stringify(copy), 'utf8').digest('hex');
}

test('TOWER-BACKEND-ENTRY-01: --registry-read-only fail-closed returns non-zero exit, full-payload hash, and zero file writes when fetch fails', () => {
  const beforeSnapshot = readFileSync(SNAPSHOT, 'utf8');
  const { exitCode, parsed } = runWithPreload(
    'globalThis.fetch = async () => ({ ok: false, status: 503, redirected: false, url: "", json: async () => ({}) });'
  );

  assert.equal(exitCode, 1, 'fail-closed must exit non-zero when public GET fails');
  assert.equal(parsed.schema, 'tower-registry-readonly-evidence/v1');
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, 'GITHUB_READ_FAILED');
  assert.equal(parsed.candidate_only, true);
  assert.equal(parsed.dot_formal_acceptance, false);
  assert.equal(parsed.actualDispatchPerformed, false);
  assert.equal(parsed.executorWired, false);
  assert.equal(parsed.published, false);
  assert.equal(parsed.callerIdentityAuthenticated, false);
  assert.equal(parsed.evidence_hash_scope, 'full_sanitized_payload_excluding_evidence_sha256');
  assert.equal(parsed.evidence_hash_is_signature, false);
  assert.equal(parsed.get_requests_count <= 6, true);
  assert.equal(parsed.records.length, 0);
  assert.equal(parsed.real_external_dispatch_status, 'NOT RUN');
  assert.equal(parsed.evidence_sha256, computeFullPayloadHash(parsed));
  assert.equal(readFileSync(SNAPSHOT, 'utf8'), beforeSnapshot, 'opt-in mode must NEVER touch data/real-snapshot.json');
});

test('TOWER-BACKEND-ENTRY-01: --registry-read-only rejects disallowed URLs and keeps opt-in before default telemetry writes', () => {
  const src = readFileSync(SCRIPT, 'utf8');
  const optInIdx = src.indexOf("if (process.argv.includes('--registry-read-only'))");
  const writeIdx = src.indexOf('writeFileSync(');
  const ghApiIdx = src.indexOf('ghApiJson(`repos/');
  assert.ok(optInIdx > 0 && optInIdx < ghApiIdx && optInIdx < writeIdx, 'opt-in MUST execute before any ghApiJson or writeFileSync');
  assert.match(src, /const MAX_REGISTRY_GETS = 6;/);
  assert.match(src, /const REGISTRY_GET_TIMEOUT_MS = 10_000;/);
  assert.match(src, /redirect:\s*'error'/);
  assert.match(src, /if \(method !== 'GET'\)/);
  assert.match(src, /if \(!REGISTRY_ALLOWED_URLS\.has\(url\)\)/);
});

test('TOWER-BACKEND-ENTRY-01-R2 (synthetic): rejects redirected responses and unexpected response URLs with redirect:error and AbortSignal', () => {
  const preloadRedirected = `
    globalThis.fetch = async (url, init) => {
      if (init.redirect !== 'error') throw new Error('MISSING_REDIRECT_ERROR');
      if (!(init.signal instanceof AbortSignal)) throw new Error('MISSING_ABORT_SIGNAL');
      return { ok: true, status: 200, redirected: true, url: 'https://example.invalid/redirected', json: async () => ({}) };
    };
  `;
  const r1 = runWithPreload(preloadRedirected);
  assert.equal(r1.exitCode, 1);
  assert.equal(r1.parsed.ok, false);
  assert.equal(r1.parsed.code, 'GITHUB_READ_FAILED');
  assert.equal(r1.parsed.get_requests_count, 0, 'redirected response must not be accepted into get_requests');

  const preloadWrongUrl = `
    globalThis.fetch = async (url, init) => {
      if (init.redirect !== 'error') throw new Error('MISSING_REDIRECT_ERROR');
      if (!(init.signal instanceof AbortSignal)) throw new Error('MISSING_ABORT_SIGNAL');
      return { ok: true, status: 200, redirected: false, url: 'https://api.github.com/repos/other/repo/branches/main', json: async () => ({}) };
    };
  `;
  const r2 = runWithPreload(preloadWrongUrl);
  assert.equal(r2.exitCode, 1);
  assert.equal(r2.parsed.ok, false);
  assert.equal(r2.parsed.code, 'GITHUB_READ_FAILED');
  assert.equal(r2.parsed.get_requests_count, 0, 'mismatched response URL must not be accepted');
});

test('TOWER-BACKEND-ENTRY-01-R2 (synthetic): fails closed with non-zero exit on fetch timeout / AbortSignal error', () => {
  const preloadTimeout = `
    globalThis.fetch = async (url, init) => {
      if (!(init.signal instanceof AbortSignal)) throw new Error('MISSING_ABORT_SIGNAL');
      throw new DOMException('TIMEOUT_AFTER_10000MS', 'TimeoutError');
    };
  `;
  const { exitCode, parsed } = runWithPreload(preloadTimeout);
  assert.equal(exitCode, 1);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, 'GITHUB_READ_FAILED');
  assert.equal(parsed.evidence_sha256, computeFullPayloadHash(parsed));
});

test('TOWER-BACKEND-ENTRY-01-R2 (synthetic): evidence_sha256 covers full payload so mutating status/flags changes digest', () => {
  const { parsed } = runWithPreload(
    'globalThis.fetch = async () => ({ ok: false, status: 503, redirected: false, url: "", json: async () => ({}) });'
  );
  const originalHash = parsed.evidence_sha256;
  assert.equal(originalHash, computeFullPayloadHash(parsed));

  const tamperedFlag = { ...parsed, published: true };
  assert.notEqual(computeFullPayloadHash(tamperedFlag), originalHash);

  const tamperedCandidateFlag = { ...parsed, candidate_only: false };
  assert.notEqual(computeFullPayloadHash(tamperedCandidateFlag), originalHash);

  const tamperedRequests = {
    ...parsed,
    get_requests: parsed.get_requests.map((r, i) => (i === 0 ? { ...r, http_status: 200 } : r))
  };
  assert.notEqual(computeFullPayloadHash(tamperedRequests), originalHash);
});

test('TOWER-MERGE-GATE-01 (synthetic): timeout AbortSignal remains active during response body read (res.text)', () => {
  const preloadSlowBody = `
    globalThis.fetch = async (url, init) => ({
      ok: true,
      status: 200,
      redirected: false,
      url,
      text: async () => {
        if (init.signal.aborted) throw new Error('PREMATURE_ABORT');
        throw new DOMException('BODY_TIMEOUT_AFTER_10000MS', 'TimeoutError');
      },
      json: async () => ({})
    });
  `;
  const { exitCode, parsed } = runWithPreload(preloadSlowBody);
  assert.equal(exitCode, 1);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, 'GITHUB_READ_FAILED');
  assert.equal(parsed.get_requests_count, 0, 'body read timeout must fail closed before recording GET success');
});
