import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const SCRIPT = resolve(ROOT, 'scripts/sync-real-telemetry.mjs');
const SNAPSHOT = resolve(ROOT, 'data/real-snapshot.json');

test('TOWER-BACKEND-ENTRY-01: --registry-read-only fail-closed returns non-zero exit and zero file writes when fetch fails', () => {
  const beforeSnapshot = readFileSync(SNAPSHOT, 'utf8');
  const preload =
    'globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });';
  let stdout = '';
  let exitCode = 0;
  try {
    execFileSync(
      process.execPath,
      [`--import=data:text/javascript,${encodeURIComponent(preload)}`, SCRIPT, '--registry-read-only'],
      { encoding: 'utf8', cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] }
    );
  } catch (err) {
    exitCode = err.status ?? -1;
    stdout = String(err.stdout || '');
  }

  assert.equal(exitCode, 1, 'fail-closed must exit non-zero when public GET fails');
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.schema, 'tower-registry-readonly-evidence/v1');
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, 'GITHUB_READ_FAILED');
  assert.equal(parsed.candidate_only, true);
  assert.equal(parsed.dot_formal_acceptance, false);
  assert.equal(parsed.actualDispatchPerformed, false);
  assert.equal(parsed.executorWired, false);
  assert.equal(parsed.published, false);
  assert.equal(parsed.callerIdentityAuthenticated, false);
  assert.equal(parsed.get_requests_count <= 6, true);
  assert.equal(parsed.records.length, 0);
  assert.equal(parsed.real_external_dispatch_status, 'NOT RUN');

  const expectedHash = createHash('sha256')
    .update(
      JSON.stringify({
        schema: parsed.schema,
        observed_at: parsed.observed_at,
        repo: parsed.repo,
        ok: parsed.ok,
        code: parsed.code,
        branch_heads: parsed.branch_heads,
        records: parsed.records
      }),
      'utf8'
    )
    .digest('hex');
  assert.equal(parsed.evidence_sha256, expectedHash);
  assert.equal(readFileSync(SNAPSHOT, 'utf8'), beforeSnapshot, 'opt-in mode must NEVER touch data/real-snapshot.json');
});

test('TOWER-BACKEND-ENTRY-01: --registry-read-only rejects disallowed URLs and keeps opt-in before default telemetry writes', () => {
  const src = readFileSync(SCRIPT, 'utf8');
  const optInIdx = src.indexOf("if (process.argv.includes('--registry-read-only'))");
  const writeIdx = src.indexOf('writeFileSync(');
  const ghApiIdx = src.indexOf('ghApiJson(`repos/');
  assert.ok(optInIdx > 0 && optInIdx < ghApiIdx && optInIdx < writeIdx, 'opt-in MUST execute before any ghApiJson or writeFileSync');
  assert.match(src, /const MAX_REGISTRY_GETS = 6;/);
  assert.match(src, /if \(method !== 'GET'\)/);
  assert.match(src, /if \(!REGISTRY_ALLOWED_URLS\.has\(url\)\)/);
});
