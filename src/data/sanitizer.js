/**
 * Security Guard: ensures NO API keys, tokens, private repo URLs, or private credentials
 * are ever written into public PWA snapshots or rendered telemetry payloads.
 */

const FORBIDDEN_PATTERNS = [
  { name: 'GitHub Classic PAT', re: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/ },
  { name: 'GitHub Fine-grained PAT', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: 'OpenAI/Anthropic Secret Key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'xAI Secret Key', re: /\bxai-[A-Za-z0-9_-]{16,}\b/ },
  { name: 'Bearer Token Header', re: /Authorization:\s*Bearer\s+[A-Za-z0-9._-]{12,}/i },
  { name: 'Private Relay Repo Reference', re: /ai-team-relay-lab/i },
  { name: 'Production LINE AI Private Reference', re: /line-ai-v88|LINE_CHANNEL_SECRET/i },
  { name: 'Private Token File Path', re: /\/opt\/antigravity\/tokens/i }
];

export function scanForSensitiveLeaks(payload) {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const findings = [];
  for (const rule of FORBIDDEN_PATTERNS) {
    if (rule.re.test(serialized)) {
      findings.push(rule.name);
    }
  }
  return findings;
}

export function assertPublicSafePayload(payload) {
  const leaks = scanForSensitiveLeaks(payload);
  if (leaks.length > 0) {
    throw new Error(`SECURITY_GUARD_BLOCKED: Detected forbidden public PWA data (${leaks.join(', ')})`);
  }
  return true;
}
