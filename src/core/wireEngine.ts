export interface SseFrame {
  index: number;
  event: string;
  id?: string;
  rawData: string;
  parsedJson?: Record<string, unknown>;
  tokenChunk: string;
  deltaMs: number;
  cumulativeMs: number;
  malformed: boolean;
  errorReason?: string;
}

export interface SseParseResult {
  frames: SseFrame[];
  assembledText: string;
  malformedCount: number;
  totalDurationMs: number;
  avgLatencyMs: number;
  ttftMs: number;
  p95LatencyMs: number;
  tokensPerSec: number;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/**
 * Pulls the text token out of a parsed SSE JSON payload. Supported shapes:
 * {"delta": "..."} (also OpenAI Responses), {"token"}, {"text"},
 * Anthropic Messages {"delta": {"text": "..."}}, and OpenAI Chat
 * {"choices": [{"delta": {"content": "..."}}]}. Only strings count.
 */
function extractTokenChunk(parsed: unknown): string {
  if (!isObject(parsed)) return '';
  const direct = str(parsed.delta) ?? str(parsed.token) ?? str(parsed.text);
  if (direct !== undefined) return direct;
  if (isObject(parsed.delta)) return str(parsed.delta.text) ?? '';
  if (Array.isArray(parsed.choices) && isObject(parsed.choices[0]) && isObject(parsed.choices[0].delta)) {
    return str(parsed.choices[0].delta.content) ?? '';
  }
  return '';
}

export function parseSseStream(raw: string): SseParseResult {
  const blocks = raw
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((b) => b.replace(/^\n+|\n+$/g, ''))
    .filter((b) => b.trim().length > 0);

  const frames: SseFrame[] = [];
  let cumulativeMs = 0;
  let assembledText = '';
  // Time from comment-only blocks (keep-alives such as ": ping") that precede a frame.
  let carriedMs = 0;

  blocks.forEach((block) => {
    const idx = frames.length;
    let event = 'message';
    let id: string | undefined;
    const dataLines: string[] = [];
    let explicitMs: number | null = null;
    let hasField = false;

    for (const line of block.split('\n')) {
      if (line.startsWith(':')) {
        const msMatch = /(\d+)\s*ms/.exec(line);
        if (msMatch) explicitMs = Number(msMatch[1]);
        continue;
      }
      hasField = true;
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('data:')) {
        // Per the SSE spec, only a single leading space after the colon is
        // stripped; any other whitespace is part of the payload (token chunks
        // such as "Hello " depend on it).
        const value = line.slice(5);
        dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
      }
    }

    // A block of only comments is a keep-alive, not an event (browsers dispatch
    // nothing for it); its timing annotation counts toward the next frame.
    if (!hasField) {
      carriedMs += explicitMs ?? 0;
      return;
    }

    const rawData = dataLines.join('\n');
    const trimmedData = rawData.trim();
    const deltaMs = (explicitMs ?? (idx === 0 ? 140 : 28 + ((idx * 37) % 95))) + carriedMs;
    carriedMs = 0;
    cumulativeMs += deltaMs;

    let malformed = false;
    let errorReason: string | undefined;
    let parsedJson: Record<string, unknown> | undefined;
    let tokenChunk = '';

    if (trimmedData === '[DONE]') {
      tokenChunk = '';
    } else if (trimmedData.startsWith('{') || trimmedData.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmedData) as Record<string, unknown>;
        parsedJson = parsed;
        tokenChunk = extractTokenChunk(parsed);
      } catch (err) {
        malformed = true;
        errorReason = err instanceof Error ? err.message : 'Invalid JSON chunk';
      }
    } else if (trimmedData.length === 0) {
      malformed = true;
      errorReason = 'Empty SSE data payload';
    } else {
      tokenChunk = rawData;
    }

    assembledText += tokenChunk;
    frames.push({
      index: idx,
      event,
      id,
      rawData,
      parsedJson,
      tokenChunk,
      deltaMs,
      cumulativeMs,
      malformed,
      errorReason,
    });
  });

  const malformedCount = frames.filter((f) => f.malformed).length;
  const avgLatencyMs = frames.length ? Math.round(cumulativeMs / frames.length) : 0;
  const firstTokenFrame = frames.find((f) => f.tokenChunk.length > 0);
  const ttftMs = firstTokenFrame ? firstTokenFrame.cumulativeMs : frames[0]?.deltaMs ?? 0;
  const sortedDeltas = frames.map((f) => f.deltaMs).sort((a, b) => a - b);
  // Nearest-rank percentile: the smallest value with at least 95% of samples <= it.
  const p95LatencyMs = sortedDeltas.length
    ? sortedDeltas[Math.max(0, Math.ceil(sortedDeltas.length * 0.95) - 1)]
    : 0;
  const tokensPerSec = cumulativeMs > 0 ? Number(((frames.filter((f) => f.tokenChunk).length / cumulativeMs) * 1000).toFixed(1)) : 0;

  return {
    frames,
    assembledText,
    malformedCount,
    totalDurationMs: cumulativeMs,
    avgLatencyMs,
    ttftMs,
    p95LatencyMs,
    tokensPerSec,
  };
}

export function autoRepairSseJson(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      if (!line.startsWith('data:')) return line;
      const body = line.slice(5).trim();
      if (!body.startsWith('{') || body === '[DONE]') return line;
      try {
        JSON.parse(body);
        return line;
      } catch {
        const openBraces = (body.match(/\{/g) ?? []).length;
        const closeBraces = (body.match(/\}/g) ?? []).length;
        const patched = openBraces > closeBraces ? `${body}${'}'.repeat(openBraces - closeBraces)}` : body;
        try {
          JSON.parse(patched);
          return `data: ${patched}`;
        } catch {
          return line;
        }
      }
    })
    .join('\n');
}

export async function computeHmacSha256Hex(secret: string, payload: string): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      enc.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payload));
    return Array.from(new Uint8Array(sig))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  return 'hmac_unavailable_in_env';
}

export function generateCurlSnippet(wh: WebhookEvent, payload: string, hmacHex: string): string {
  const escaped = payload.replace(/'/g, "'\\''");
  return [
    `curl -X ${wh.method} "http://localhost:3000${wh.path}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -H "X-Wiretrace-Signature: sha256=${hmacHex}" \\`,
    `  -d '${escaped}'`,
  ].join('\n');
}

export function hardenSetCookieHeader(raw: string): string {
  const base = raw.split(';')[0]?.trim() || 'session_id=token';
  return `${base}; Path=/; Max-Age=3600; HttpOnly; Secure; SameSite=Strict`;
}

export async function generatePkcePair(): Promise<{ verifier: string; challenge: string }> {
  const bytes = new Uint8Array(32);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 19 + 7) & 255;
  }
  const toB64Url = (arr: Uint8Array) =>
    btoa(String.fromCharCode(...arr)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  const verifier = toB64Url(bytes);
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    return { verifier, challenge: toB64Url(new Uint8Array(digest)) };
  }
  return { verifier, challenge: verifier.slice(0, 43) };
}

export const SSE_PRESETS = [
  {
    id: 'llm-chat',
    name: 'LLM Token Stream (+ Malformed Chunk)',
    raw: `: 165ms
id: evt_01
event: message_start
data: {"type":"start","model":"gemini-3-pro"}

: 42ms
id: evt_02
event: content_delta
data: {"delta":"To prevent "}

: 36ms
id: evt_03
event: content_delta
data: {"delta":"z-index stacking traps, "}

: 51ms
id: evt_04
event: content_delta
data: {"delta":"inspect ancestor "}

: 128ms
id: evt_05
event: content_delta
data: {"delta":"transform & opacity"

: 33ms
id: evt_06
event: content_delta
data: {"delta":"rules before raising z-index."}

: 68ms
id: evt_07
event: tool_call
data: {"tool":"inspect_stacking_context","args":{"selector":".modal"}}

: 24ms
id: evt_08
event: message_stop
data: [DONE]`,
  },
  {
    id: 'orderbook',
    name: 'Real-Time Market Feed SSE',
    raw: `: 90ms
id: seq_1001
event: tick
data: {"symbol":"ETH-USD","delta":"[tick 3241.50] ","bid":3241.5}

: 28ms
id: seq_1002
event: tick
data: {"symbol":"ETH-USD","delta":"[tick 3242.10] ","bid":3242.1}

: 31ms
id: seq_1003
event: fill
data: {"symbol":"ETH-USD","delta":"[fill 1.4 ETH] ","size":1.4}

: 22ms
id: seq_1004
event: heartbeat
data: {"delta":"[ok]"}`,
  },
] as const;

export interface WebhookEvent {
  id: string;
  provider: 'Stripe' | 'GitHub' | 'Clerk';
  eventType: string;
  method: 'POST';
  path: string;
  receivedAt: string;
  statusCode: number;
  latencyMs: number;
  signatureValid: boolean;
  headers: Record<string, string>;
  query: Record<string, string>;
  payload: string;
}

export const DEMO_WEBHOOKS: WebhookEvent[] = [
  {
    id: 'wh_01',
    provider: 'Stripe',
    eventType: 'invoice.payment_failed',
    method: 'POST',
    path: '/api/webhooks/stripe',
    receivedAt: '19:42:11.204',
    statusCode: 200,
    latencyMs: 48,
    signatureValid: true,
    headers: {
      'content-type': 'application/json',
      'stripe-signature': 't=1764067331,v1=9f4a8e21bc77d001e3a812...',
      'user-agent': 'Stripe/1.0 (+https://stripe.com/docs/webhooks)',
    },
    query: { env: 'prod', version: '2026-01' },
    payload: JSON.stringify(
      {
        id: 'evt_3Qx912Abc',
        type: 'invoice.payment_failed',
        data: { object: { invoiceId: 'in_9812', customer: 'cus_Aether01', amountDue: 4900, attemptCount: 2 } },
      },
      null,
      2,
    ),
  },
  {
    id: 'wh_02',
    provider: 'GitHub',
    eventType: 'workflow_run.completed',
    method: 'POST',
    path: '/api/webhooks/github',
    receivedAt: '19:44:05.812',
    statusCode: 500,
    latencyMs: 312,
    signatureValid: true,
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'workflow_run',
      'x-hub-signature-256': 'sha256=4b88210af92c11ee7a...',
    },
    query: { repo: 'diffcanvas' },
    payload: JSON.stringify(
      {
        action: 'completed',
        workflow_run: { id: 45596729, name: 'Deploy Pages', conclusion: 'failure', head_branch: 'main' },
      },
      null,
      2,
    ),
  },
  {
    id: 'wh_03',
    provider: 'Clerk',
    eventType: 'session.revoked',
    method: 'POST',
    path: '/api/webhooks/auth',
    receivedAt: '19:46:19.044',
    statusCode: 401,
    latencyMs: 19,
    signatureValid: false,
    headers: {
      'content-type': 'application/json',
      'svix-id': 'msg_2p91aZ',
      'svix-signature': 'v1,invalid_sig_test',
    },
    query: { tenant: 'core' },
    payload: JSON.stringify(
      {
        type: 'session.revoked',
        data: { session_id: 'sess_99182', user_id: 'usr_0192', reason: 'key_rotation' },
      },
      null,
      2,
    ),
  },
];

export interface SecurityFinding {
  id: string;
  severity: 'critical' | 'warning' | 'pass';
  rule: string;
  detail: string;
}

export interface JwtLifecycle {
  /** `no-exp` when the token has no numeric `exp` claim (or could not be decoded). */
  state: 'active' | 'expired' | 'no-exp';
  /** Seconds from now until `exp` (negative once expired); null without `exp`. */
  remainingSec: number | null;
  /** Share of the iat-to-exp lifetime already used (0-100); null when the issue time is unknown. */
  pctUsed: number | null;
  /** True when `iat` is a number before `exp` (or there is no `exp` to compare with). */
  issuedAtKnown: boolean;
}

/** Compact duration: "<1m", "45m", "1h 30m", "3d 4h". */
export function formatDurationSec(sec: number): string {
  const s = Math.abs(sec);
  if (s < 60) return '<1m';
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return h > 0 && d < 100 ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

/** Label for the lifecycle bar, plus a note when part of the window is unknown. */
export function describeJwtLifecycle(l: JwtLifecycle): { label: string; note?: string } {
  if (l.state === 'no-exp') return { label: 'NO EXPIRY', note: 'No numeric "exp" claim, so the token never expires on its own.' };
  if (l.state === 'expired') return { label: `EXPIRED ${formatDurationSec(l.remainingSec ?? 0)} ago` };
  const left = formatDurationSec(l.remainingSec ?? 0);
  if (l.pctUsed === null) return { label: `${left} LEFT`, note: 'Issue time unknown ("iat" missing or not before "exp"): showing time left from "exp" only.' };
  return { label: `${100 - l.pctUsed}% TTL REMAINING (${left} left)`, note: undefined };
}

export interface JwtAuditResult {
  validFormat: boolean;
  header: Record<string, unknown> | null;
  payload: Record<string, unknown> | null;
  signaturePreview: string;
  issuedAt?: number;
  expiresAt?: number;
  isExpired: boolean;
  lifecycle: JwtLifecycle;
  cookieAttrs: Record<string, string | boolean>;
  findings: SecurityFinding[];
  score: number;
}

// Registered JWS asymmetric algorithms (RFC 7518, 8037, 8812, 9864), lower-cased.
const ASYMMETRIC_JWS_ALGS = new Set([
  'rs256', 'rs384', 'rs512', 'ps256', 'ps384', 'ps512', 'es256', 'es384', 'es512', 'es256k', 'eddsa', 'ed25519', 'ed448',
]);

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  try {
    const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized.length % 4 ? '='.repeat(4 - (normalized.length % 4)) : '';
    const binary = atob(normalized + pad);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const value: unknown = JSON.parse(decoded);
    // A JOSE header and a JWT claims set must both be JSON objects.
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

export function encodeBase64UrlJson(obj: Record<string, unknown>): string {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function inspectJwtAndCookie(jwtRaw: string, setCookieRaw: string, nowSec = Math.floor(Date.now() / 1000)): JwtAuditResult {
  const parts = jwtRaw.trim().split('.');
  const validFormat = parts.length === 3;
  const header = validFormat ? decodeBase64UrlJson(parts[0]) : null;
  const payload = validFormat ? decodeBase64UrlJson(parts[1]) : null;
  const findings: SecurityFinding[] = [];

  if (!validFormat || !header || !payload) {
    findings.push({ id: 'fmt', severity: 'critical', rule: 'JWT Structure', detail: 'Token does not contain valid 3-part base64url JWT segments.' });
  } else {
    const rawAlg = typeof header.alg === 'string' ? header.alg.trim() : '';
    const alg = rawAlg.toLowerCase();
    if (!alg || alg === 'none') {
      findings.push({ id: 'alg', severity: 'critical', rule: 'Algorithm Verification', detail: 'Unsigned JWT ("alg": "none") allows trivial token forgery.' });
    } else if (/^hs(256|384|512)$/.test(alg)) {
      findings.push({ id: 'alg', severity: 'warning', rule: 'Symmetric Algorithm', detail: `${rawAlg} shares a symmetric secret; prefer RS256/ES256/EdDSA for multi-service verification.` });
    } else if (!ASYMMETRIC_JWS_ALGS.has(alg)) {
      findings.push({ id: 'alg', severity: 'warning', rule: 'Unrecognized Algorithm', detail: `"${rawAlg}" is not a registered JWS signing algorithm; verifiers should reject it.` });
    } else {
      findings.push({ id: 'alg', severity: 'pass', rule: 'Asymmetric Signature', detail: `Strong asymmetric algorithm "${header.alg}" configured.` });
    }

    if (typeof payload.exp !== 'number') {
      findings.push({ id: 'exp', severity: 'critical', rule: 'Missing Expiration', detail: 'JWT has no "exp" claim — stolen tokens remain valid indefinitely.' });
    } else if (payload.exp < nowSec) {
      findings.push({ id: 'exp', severity: 'critical', rule: 'Expired Token', detail: `Token expired ${Math.round((nowSec - payload.exp) / 60)} minute(s) ago.` });
    } else {
      findings.push({ id: 'exp', severity: 'pass', rule: 'Active Expiration Window', detail: `Token expires in ${Math.max(1, Math.round((payload.exp - nowSec) / 60))} minute(s).` });
    }

    if (!payload.aud || !payload.iss) {
      findings.push({ id: 'claims', severity: 'warning', rule: 'Issuer / Audience Claims', detail: 'Recommend setting both "iss" and "aud" to block cross-service replay.' });
    } else {
      findings.push({ id: 'claims', severity: 'pass', rule: 'Scoped Claims', detail: `Scoped to iss="${payload.iss}" and aud="${payload.aud}".` });
    }
  }

  // Parse Set-Cookie directives
  const cookieAttrs: Record<string, string | boolean> = {};
  const cookieParts = setCookieRaw.split(';').map((s) => s.trim()).filter(Boolean);
  for (let i = 1; i < cookieParts.length; i++) {
    const [k, v] = cookieParts[i].split('=');
    cookieAttrs[k.trim().toLowerCase()] = v !== undefined ? v.trim() : true;
  }

  if (setCookieRaw.trim()) {
    if (!cookieAttrs.httponly) {
      findings.push({ id: 'httponly', severity: 'critical', rule: 'Cookie HttpOnly', detail: 'Missing HttpOnly flag exposes session cookie to XSS document.cookie theft.' });
    } else {
      findings.push({ id: 'httponly', severity: 'pass', rule: 'Cookie HttpOnly', detail: 'HttpOnly flag blocks client-side JS access.' });
    }

    if (!cookieAttrs.secure) {
      findings.push({ id: 'secure', severity: 'warning', rule: 'Cookie Secure Flag', detail: 'Missing Secure flag permits transmission over plain HTTP.' });
    } else {
      findings.push({ id: 'secure', severity: 'pass', rule: 'Cookie Secure Flag', detail: 'Restricted to HTTPS transport.' });
    }

    const sameSite = String(cookieAttrs.samesite ?? '').toLowerCase();
    if (!sameSite) {
      findings.push({ id: 'samesite', severity: 'warning', rule: 'Cookie SameSite', detail: 'Explicitly set SameSite=Lax or Strict to harden against CSRF.' });
    } else if (sameSite === 'none' && !cookieAttrs.secure) {
      findings.push({ id: 'samesite', severity: 'critical', rule: 'SameSite=None Without Secure', detail: 'Browsers reject SameSite=None cookies unless Secure is also present.' });
    } else {
      findings.push({ id: 'samesite', severity: 'pass', rule: 'Cookie SameSite', detail: `SameSite=${cookieAttrs.samesite} configured.` });
    }
  }

  const rawIat = typeof payload?.iat === 'number' && Number.isFinite(payload.iat) ? payload.iat : undefined;
  const exp = typeof payload?.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp : undefined;
  const isExpired = typeof exp === 'number' ? exp < nowSec : false;
  // Without a usable iat the share of the lifetime used is unknown: report only the time left from exp.
  const windowKnown = rawIat !== undefined && exp !== undefined && exp > rawIat;
  const lifecycle: JwtLifecycle =
    exp === undefined
      ? { state: 'no-exp', remainingSec: null, pctUsed: null, issuedAtKnown: rawIat !== undefined }
      : {
          state: isExpired ? 'expired' : 'active',
          remainingSec: exp - nowSec,
          pctUsed: isExpired ? 100 : windowKnown ? Math.max(0, Math.min(100, Math.round(((nowSec - rawIat!) / (exp - rawIat!)) * 100))) : null,
          issuedAtKnown: windowKnown,
        };
  const iat = rawIat;

  const penalties = findings.reduce((s, f) => s + (f.severity === 'critical' ? 30 : f.severity === 'warning' ? 12 : 0), 0);

  return {
    validFormat,
    header,
    payload,
    signaturePreview: parts[2] ?? '',
    issuedAt: iat,
    expiresAt: exp,
    isExpired,
    lifecycle,
    cookieAttrs,
    findings,
    score: Math.max(0, 100 - penalties),
  };
}

export function buildJwtPresets(nowSec = Math.floor(Date.now() / 1000)) {
  return [
    {
      id: 'hardened',
      name: 'Hardened RS256 Session',
      jwt: `${encodeBase64UrlJson({ alg: 'RS256', typ: 'JWT', kid: 'key_2026_02' })}.${encodeBase64UrlJson({
        sub: 'usr_aether_01',
        iss: 'https://auth.aether.dev',
        aud: 'api.aether.dev',
        roles: ['admin', 'deploy:prod'],
        iat: nowSec - 900,
        exp: nowSec + 2700,
      })}.SigRS256ValidDemoPayloadSignature99182`,
      cookie: 'aether_sid=eyJhbGciOi...; Path=/; Max-Age=3600; HttpOnly; Secure; SameSite=Strict',
    },
    {
      id: 'vulnerable',
      name: 'Vulnerable alg:none + Weak Cookie',
      jwt: `${encodeBase64UrlJson({ alg: 'none', typ: 'JWT' })}.${encodeBase64UrlJson({
        sub: 'usr_guest_99',
        role: 'admin',
        iat: nowSec - 7200,
        exp: nowSec - 1200,
      })}.`,
      cookie: 'session_id=plain123; Path=/; SameSite=None',
    },
  ];
}
