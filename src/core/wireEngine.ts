export interface SseFrame {
  index: number;
  event: string;
  id?: string;
  rawData: string;
  parsedJson?: Record<string, unknown>;
  tokenChunk: string;
  deltaMs: number;
  /** True when the stream gave no `: <n>ms` comment and deltaMs is a playback placeholder, not a measurement. */
  syntheticTiming: boolean;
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
  /** Null when no frame carried a text token. */
  ttftMs: number | null;
  p95LatencyMs: number;
  /** Frames with text per second over the whole stream (a frame can hold more or less than one model token). */
  chunksPerSec: number;
  /** Frames whose timing was not in the input. */
  syntheticTimingCount: number;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/**
 * Pulls the text token out of a parsed SSE JSON payload. Supported shapes:
 * {"delta": "..."}, {"token"}, {"text"}, OpenAI Responses (only its text delta
 * events: the ".done" events repeat the whole text, and tool arguments are not
 * text), Anthropic Messages {"delta": {"text": "..."}}, OpenAI Chat
 * {"choices": [{"delta": {"content": "..."}}]}, the older completions
 * {"choices": [{"text": "..."}]}, and Gemini {"candidates": [{"content": {"parts": [{"text": "..."}]}}]}
 * without its thought summaries. Of several answers only the first is read. Only strings count.
 */
function extractTokenChunk(parsed: unknown): string {
  if (!isObject(parsed)) return '';
  if (typeof parsed.type === 'string' && parsed.type.startsWith('response.')) {
    return /^response\.(output_text|refusal)\.delta$/.test(parsed.type) ? str(parsed.delta) ?? '' : '';
  }
  const direct = str(parsed.delta) ?? str(parsed.token) ?? str(parsed.text);
  if (direct !== undefined) return direct;
  if (isObject(parsed.delta)) return str(parsed.delta.text) ?? '';
  const choice = firstAnswer(parsed.choices);
  if (choice) return (isObject(choice.delta) ? str(choice.delta.content) : str(choice.text)) ?? '';
  const content = firstAnswer(parsed.candidates)?.content;
  if (isObject(content) && Array.isArray(content.parts)) {
    return content.parts.map((p) => (isObject(p) && p.thought !== true ? str(p.text) ?? '' : '')).join('');
  }
  return '';
}

/** With n > 1 the answers arrive interleaved, each marked with its index. */
function firstAnswer(list: unknown): Record<string, unknown> | undefined {
  return Array.isArray(list) ? list.filter(isObject).find((c) => c.index === undefined || c.index === 0) : undefined;
}

function splitSseBlocks(raw: string): string[] {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((b) => b.replace(/^\n+|\n+$/g, ''))
    .filter((b) => b.trim().length > 0);
}

/** Splits an SSE line at its first colon; only one space after it is dropped, the rest is payload. */
function sseField(line: string): [string, string] {
  const i = line.indexOf(':');
  if (i < 0) return [line, ''];
  const value = line.slice(i + 1);
  return [line.slice(0, i), value.startsWith(' ') ? value.slice(1) : value];
}

const looksLikeJson = (data: string) => data.startsWith('{') || data.startsWith('[');

export function parseSseStream(raw: string): SseParseResult {
  const blocks = splitSseBlocks(raw);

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
    let isEvent = false;

    for (const line of block.split('\n')) {
      if (line.startsWith(':')) {
        // The look-behind and the length limits keep this linear on hostile input.
        const msMatch = /(?<![\d.])(\d{1,9}(?:\.\d{1,6})?)\s{0,8}ms\b/.exec(line);
        if (msMatch) explicitMs = Number(msMatch[1]);
        continue;
      }
      const [field, value] = sseField(line);
      if (field === 'event') event = value.trim();
      else if (field === 'id') id = value.trim();
      else if (field === 'data') dataLines.push(value);
      if (field === 'event' || field === 'data') isEvent = true;
    }

    // A block of only comments, id, retry or unknown fields (a pasted HTTP response head) is
    // not an event: browsers dispatch nothing for it. Its timing annotation counts toward the next frame.
    if (!isEvent) {
      carriedMs += explicitMs ?? 0;
      return;
    }

    const rawData = dataLines.join('\n');
    const trimmedData = rawData.trim();
    const syntheticTiming = explicitMs === null;
    const deltaMs = (explicitMs ?? (idx === 0 ? 140 : 28 + ((idx * 37) % 95))) + carriedMs;
    carriedMs = 0;
    // Sums of decimal timings carry float noise: 0.1 + 0.2.
    cumulativeMs = Number((cumulativeMs + deltaMs).toFixed(6));

    let malformed = false;
    let errorReason: string | undefined;
    let parsedJson: Record<string, unknown> | undefined;
    let tokenChunk = '';

    if (trimmedData === '[DONE]') {
      tokenChunk = '';
    } else if (looksLikeJson(trimmedData)) {
      try {
        const parsed = JSON.parse(trimmedData) as Record<string, unknown>;
        parsedJson = parsed;
        tokenChunk = extractTokenChunk(parsed);
      } catch (err) {
        malformed = true;
        errorReason = err instanceof Error ? err.message : 'Invalid JSON chunk';
      }
    } else if (dataLines.length === 0) {
      malformed = true;
      errorReason = 'no "data" line, so browsers dispatch no event';
    } else {
      tokenChunk = rawData;
    }

    assembledText += tokenChunk;
    frames.push({
      index: idx,
      event: event || 'message',
      id,
      rawData,
      parsedJson,
      tokenChunk,
      deltaMs,
      syntheticTiming,
      cumulativeMs,
      malformed,
      errorReason,
    });
  });

  const malformedCount = frames.filter((f) => f.malformed).length;
  const avgLatencyMs = frames.length ? Math.round(cumulativeMs / frames.length) : 0;
  const firstTokenFrame = frames.find((f) => f.tokenChunk.length > 0);
  const ttftMs = firstTokenFrame ? firstTokenFrame.cumulativeMs : null;
  const sortedDeltas = frames.map((f) => f.deltaMs).sort((a, b) => a - b);
  // Nearest-rank percentile: the smallest value with at least 95% of samples <= it.
  const p95LatencyMs = sortedDeltas.length
    ? sortedDeltas[Math.max(0, Math.ceil(sortedDeltas.length * 0.95) - 1)]
    : 0;
  const chunksPerSec = cumulativeMs > 0 ? Number(((frames.filter((f) => f.tokenChunk).length / cumulativeMs) * 1000).toFixed(1)) : 0;

  return {
    frames,
    assembledText,
    malformedCount,
    totalDurationMs: cumulativeMs,
    avgLatencyMs,
    ttftMs,
    p95LatencyMs,
    chunksPerSec,
    syntheticTimingCount: frames.filter((f) => f.syntheticTiming).length,
  };
}

const parses = (text: string) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

// What may be left of an array item or member that was cut off: a key, a key without its value, half a number or word.
const CUT_VALUE = String.raw`(?:-?[\d.eE+-]*|t|tr|tru|true|f|fa|fal|fals|false|n|nu|nul|null)`;
const CUT_ITEM_RE = new RegExp(String.raw`^,?\s*(?:${CUT_VALUE}|"(?:[^"\\]+|\\.)*(?:"\s*(?::\s*${CUT_VALUE})?)?)$`, 's');

/**
 * Closes the strings, arrays and objects a cut-off JSON text left open. An item
 * that was cut before its value is complete is dropped. Null when the text is
 * broken in another way.
 */
function closeTruncatedJson(text: string): string | null {
  const open: string[] = [];
  let inString = false;
  let escaped = false;
  // The last place where the text can end between two items. Every bracket moves it, so what is open there is open at the end too.
  let cut = 0;
  // Where a \uXXXX that was cut off starts.
  let escapeStart = text.length;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
        if (ch === 'u' && i > text.length - 5) escapeStart = i - 1;
      } else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') {
      open.push(ch === '{' ? '}' : ']');
      cut = i + 1;
    } else if (ch === ',') cut = i;
    else if (ch === '}' || ch === ']') {
      open.pop();
      cut = i + 1;
    }
  }
  if (open.length === 0) return null;
  const closers = open.reverse().join('');
  const body = inString ? `${text.slice(0, escaped ? -1 : escapeStart)}"` : text;
  if (parses(body + closers)) return body + closers;
  const shorter = text.slice(0, cut) + closers;
  return CUT_ITEM_RE.test(text.slice(cut)) && parses(shorter) ? shorter : null;
}

/** Repairs events whose JSON was cut off. Everything else, including JSON over several data lines, stays as it is. */
export function autoRepairSseJson(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .split(/(\n{2,})/)
    .map((block) => {
      const lines = block.split('\n');
      const isData = (line: string) => sseField(line)[0] === 'data';
      const data = lines.filter(isData).map((l) => sseField(l)[1]).join('\n').trim();
      if (!looksLikeJson(data)) return block;
      try {
        JSON.parse(data);
        return block;
      } catch {
        const repaired = closeTruncatedJson(data);
        if (repaired === null) return block;
        const first = lines.findIndex(isData);
        const fixed = repaired.split('\n').map((l) => `data: ${l}`);
        return lines.flatMap((l, i) => (i === first ? fixed : isData(l) ? [] : [l])).join('\n');
      }
    })
    .join('');
}

async function hmacSha256(key: Uint8Array, message: string): Promise<Uint8Array> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('WebCrypto is unavailable here (it needs https or localhost)');
  }
  // WebCrypto refuses an empty key. HMAC pads keys with zero bytes, so one zero byte is the same key.
  const raw = new Uint8Array(key.length ? key : [0]);
  const cryptoKey = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(message)));
}

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

const toBase64Url = (bytes: Uint8Array) => toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');

export async function computeHmacSha256Hex(secret: string, payload: string): Promise<string> {
  return toHex(await hmacSha256(new TextEncoder().encode(secret), payload));
}

export type SignatureHeader = [name: string, value: string];

/** Signs a payload the way the provider does, so the receiver's own verification accepts the replay. */
export async function signWebhook(
  provider: WebhookEvent['provider'],
  secret: string,
  payload: string,
  nowSec = Math.floor(Date.now() / 1000),
  messageId = `msg_wiretrace_${nowSec}`,
): Promise<SignatureHeader[]> {
  if (provider === 'GitHub') return [['X-Hub-Signature-256', `sha256=${await computeHmacSha256Hex(secret, payload)}`]];
  if (provider === 'Stripe') return [['Stripe-Signature', `t=${nowSec},v1=${await computeHmacSha256Hex(secret, `${nowSec}.${payload}`)}`]];
  // Clerk delivers through Svix, whose secrets are base64 after the "whsec_" prefix.
  let key: Uint8Array;
  try {
    key = Uint8Array.from(atob(secret.replace(/^whsec_/, '')), (c) => c.charCodeAt(0));
  } catch {
    throw new Error('A Clerk (Svix) signing secret is "whsec_" followed by base64');
  }
  return [
    ['svix-id', messageId],
    ['svix-timestamp', String(nowSec)],
    ['svix-signature', `v1,${toBase64(await hmacSha256(key, `${messageId}.${nowSec}.${payload}`))}`],
  ];
}

const shellQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

/** `signature` is either a list of provider headers or a bare hex digest for the generic X-Wiretrace-Signature header. */
export function generateCurlSnippet(wh: WebhookEvent, payload: string, signature: string | SignatureHeader[]): string {
  const headers = typeof signature === 'string' ? [['X-Wiretrace-Signature', `sha256=${signature}`]] : signature;
  const query = new URLSearchParams(wh.query).toString();
  // Receivers also read the provider's other headers, such as X-GitHub-Event. Its old signature must not go along.
  const signed = new Set(['content-type', 'stripe-signature', 'x-hub-signature-256', 'x-hub-signature', 'svix-id', 'svix-timestamp', 'svix-signature', ...headers.map(([k]) => k.toLowerCase())]);
  const others = Object.entries(wh.headers).filter(([k]) => !signed.has(k.toLowerCase()));
  return [
    `curl -X ${wh.method} ${shellQuote(`http://localhost:3000${wh.path}${query ? `?${query}` : ''}`)}`,
    `  -H 'Content-Type: application/json'`,
    ...[...others, ...headers].map(([k, v]) => `  -H ${shellQuote(`${k}: ${v}`)}`),
    // Not -d: that would read a local file when the payload starts with "@".
    `  --data-raw ${shellQuote(payload)}`,
  ].join(' \\\n');
}

/** Signs the payload now and gives the command that delivers it: Stripe and Svix refuse a signature older than five minutes. */
export async function buildReplay(wh: WebhookEvent, secret: string, payload: string, nowSec?: number): Promise<{ headers: SignatureHeader[]; curl: string }> {
  const headers = await signWebhook(wh.provider, secret, payload, nowSec);
  return { headers, curl: generateCurlSnippet(wh, payload, headers) };
}

/** The value of a pasted header line: "Set-Cookie: a=b" and "Authorization: Bearer x" are often copied whole. */
const cookieText = (raw: string) => raw.replace(/^\s*set-cookie\s*:/i, '');
const tokenText = (raw: string) => raw.trim().replace(/^(?:authorization\s*:\s*)?bearer\s+/i, '');

/**
 * Adds HttpOnly, Secure and SameSite. Name, value, Path, Domain and lifetime stay as they are,
 * except that a __Host- cookie gets Path=/ and no Domain: browsers refuse it otherwise.
 */
export function hardenSetCookieHeader(raw: string): string {
  const parts = cookieText(raw).split(';').map((s) => s.trim());
  if (!parts[0]) return '';
  const hostOnly = parts[0].toLowerCase().startsWith('__host-');
  const attrName = (part: string) => part.split('=')[0].trim().toLowerCase();
  const strict = parts.slice(1).filter((p) => attrName(p) === 'samesite').pop()?.split('=')[1]?.trim().toLowerCase();
  const replaced = ['httponly', 'secure', 'samesite', ...(hostOnly ? ['path', 'domain'] : [])];
  const kept = parts.filter((p, i) => i === 0 || (p && !replaced.includes(attrName(p))));
  return [...kept, ...(hostOnly ? ['Path=/'] : []), 'HttpOnly', 'Secure', `SameSite=${strict === 'lax' ? 'Lax' : 'Strict'}`].join('; ');
}

/** Signs header and claims with a throwaway RSA key, so the token really verifies against the returned public key. */
export async function signDemoRs256(
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
): Promise<{ jwt: string; publicJwk: { kty?: string; n?: string; e?: string } }> {
  if (typeof crypto === 'undefined' || !crypto.subtle) throw new Error('WebCrypto is unavailable here (it needs https or localhost)');
  const algorithm = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
  const pair = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
  const input = `${encodeBase64UrlJson({ ...header, alg: 'RS256', kid: 'wiretrace-throwaway' })}.${encodeBase64UrlJson(claims)}`;
  const signature = await crypto.subtle.sign(algorithm.name, pair.privateKey, new TextEncoder().encode(input));
  const { kty, n, e } = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { jwt: `${input}.${toBase64Url(new Uint8Array(signature))}`, publicJwk: { kty, n, e } };
}

export async function generatePkcePair(): Promise<{ verifier: string; challenge: string }> {
  if (typeof crypto === 'undefined' || !crypto.subtle) throw new Error('WebCrypto is unavailable here (it needs https or localhost)');
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: toBase64Url(new Uint8Array(digest)) };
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
  /** Null for a dry run: nothing was sent, so there is no response. */
  statusCode: number | null;
  latencyMs: number | null;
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
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'workflow_run',
      'x-github-delivery': '5d6c1a52-9f0b-4b1e-8c55-2e7a40d1f3b6',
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
  /** Only the start of the signature: with all of it, an exported report would hold a usable token. */
  signaturePreview: string;
  issuedAt?: number;
  expiresAt?: number;
  isExpired: boolean;
  lifecycle: JwtLifecycle;
  cookieAttrs: Record<string, string | boolean>;
  findings: SecurityFinding[];
  score: number;
}

// Registered JWS asymmetric algorithms (RFC 7518, 8037, 8812, 9864), case-sensitive as RFC 7515 says.
const ASYMMETRIC_JWS_ALGS = new Set([
  'RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'ES256K', 'EdDSA', 'Ed25519', 'Ed448',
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
  return toBase64Url(new TextEncoder().encode(JSON.stringify(obj)));
}

export function inspectJwtAndCookie(jwtRaw: string, setCookieRaw: string, nowSec = Math.floor(Date.now() / 1000)): JwtAuditResult {
  const parts = tokenText(jwtRaw).split('.');
  const signature = parts.length === 3 ? parts[2] : '';
  const validFormat = parts.length === 3;
  const header = validFormat ? decodeBase64UrlJson(parts[0]) : null;
  const payload = validFormat ? decodeBase64UrlJson(parts[1]) : null;
  const findings: SecurityFinding[] = [];

  if (parts.length === 5 && decodeBase64UrlJson(parts[0])?.enc) {
    findings.push({ id: 'fmt', severity: 'warning', rule: 'Encrypted Token', detail: 'This is an encrypted token (JWE, 5 parts). Its claims cannot be read without the key, so they are not checked.' });
  } else if (!validFormat || !header || !payload) {
    findings.push({ id: 'fmt', severity: 'critical', rule: 'JWT Structure', detail: 'Token does not contain valid 3-part base64url JWT segments.' });
  } else {
    const rawAlg = typeof header.alg === 'string' ? header.alg.trim() : '';
    const alg = rawAlg.toLowerCase();
    if (!alg || alg === 'none') {
      findings.push({ id: 'alg', severity: 'critical', rule: 'Algorithm Verification', detail: 'Unsigned JWT ("alg": "none") allows trivial token forgery.' });
    } else if (/^HS(256|384|512)$/.test(rawAlg)) {
      findings.push({ id: 'alg', severity: 'warning', rule: 'Symmetric Algorithm', detail: `${rawAlg} shares a symmetric secret; prefer RS256/ES256/EdDSA for multi-service verification.` });
    } else if (!ASYMMETRIC_JWS_ALGS.has(rawAlg)) {
      findings.push({ id: 'alg', severity: 'warning', rule: 'Unrecognized Algorithm', detail: `"${rawAlg}" is not a registered JWS signing algorithm (names are case-sensitive); verifiers should reject it.` });
    } else {
      findings.push({ id: 'alg', severity: 'pass', rule: 'Asymmetric Signature', detail: `Strong asymmetric algorithm "${header.alg}" configured.` });
    }

    if (alg && alg !== 'none' && !parts[2]) {
      findings.push({ id: 'sig', severity: 'critical', rule: 'Missing Signature', detail: `The header says ${rawAlg}, but the signature segment is empty; a verifier must reject this token.` });
    }

    if (parts.some((p) => /[^\w\s-]/.test(p))) {
      findings.push({ id: 'enc', severity: 'critical', rule: 'Base64url Encoding', detail: 'A segment holds characters outside base64url (such as "+", "/" or "="); verifiers reject this token.' });
    }

    if (payload.exp !== undefined && typeof payload.exp !== 'number') {
      findings.push({ id: 'exp', severity: 'critical', rule: 'Expiration Not A Number', detail: `"exp" is ${JSON.stringify(payload.exp)?.slice(0, 40)}, but it must be a number of seconds. Some verifiers reject the token, others ignore the claim, and the token then never expires.` });
    } else if (payload.exp === undefined || !Number.isFinite(payload.exp)) {
      findings.push({ id: 'exp', severity: 'critical', rule: 'Missing Expiration', detail: 'JWT has no "exp" claim — stolen tokens remain valid indefinitely.' });
    } else if (payload.exp <= nowSec) {
      findings.push({ id: 'exp', severity: 'critical', rule: 'Expired Token', detail: `Token expired ${formatDurationSec(nowSec - payload.exp)} ago.` });
    } else if (payload.exp > 1e11) {
      findings.push({ id: 'exp', severity: 'critical', rule: 'Expiration In Milliseconds', detail: '"exp" is thousands of years away: it looks like milliseconds, but the claim is in seconds, so the token practically never expires.' });
    } else {
      findings.push({ id: 'exp', severity: 'pass', rule: 'Active Expiration Window', detail: `Token expires in ${formatDurationSec(payload.exp - nowSec)}.` });
    }

    if (typeof payload.nbf === 'number' && payload.nbf > nowSec) {
      findings.push({ id: 'nbf', severity: 'warning', rule: 'Not Valid Yet', detail: `"nbf" lies ${formatDurationSec(payload.nbf - nowSec)} ahead; verifiers reject the token until then.` });
    }

    if (!payload.aud || !payload.iss) {
      findings.push({ id: 'claims', severity: 'warning', rule: 'Issuer / Audience Claims', detail: 'Recommend setting both "iss" and "aud" to block cross-service replay.' });
    } else {
      findings.push({ id: 'claims', severity: 'pass', rule: 'Scoped Claims', detail: `Scoped to iss=${JSON.stringify(payload.iss)} and aud=${JSON.stringify(payload.aud)}.` });
    }
  }

  // Parse Set-Cookie directives
  const cookieAttrs: Record<string, string | boolean> = Object.create(null);
  const cookieParts = cookieText(setCookieRaw).split(';').map((s) => s.trim()).filter(Boolean);
  for (let i = 1; i < cookieParts.length; i++) {
    const eq = cookieParts[i].indexOf('=');
    const name = (eq < 0 ? cookieParts[i] : cookieParts[i].slice(0, eq)).trim().toLowerCase();
    // HttpOnly and Secure count whenever they are present, whatever value follows.
    const isFlag = name === 'httponly' || name === 'secure';
    cookieAttrs[name] = eq < 0 || isFlag ? true : cookieParts[i].slice(eq + 1).trim();
  }

  if (cookieText(setCookieRaw).trim()) {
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
    } else if (sameSite === 'none') {
      findings.push({ id: 'samesite', severity: 'warning', rule: 'Cookie SameSite', detail: 'SameSite=None sends the cookie on cross-site requests; use it only with separate CSRF protection.' });
    } else if (sameSite !== 'lax' && sameSite !== 'strict') {
      findings.push({ id: 'samesite', severity: 'warning', rule: 'Cookie SameSite', detail: `"${cookieAttrs.samesite}" is not a SameSite value; browsers ignore it. Use Lax or Strict.` });
    } else {
      findings.push({ id: 'samesite', severity: 'pass', rule: 'Cookie SameSite', detail: `SameSite=${cookieAttrs.samesite} configured.` });
    }

    const cookieName = cookieParts[0]?.split('=')[0].trim().toLowerCase() ?? '';
    if (cookieName.startsWith('__host-') && (!cookieAttrs.secure || cookieAttrs.path !== '/' || 'domain' in cookieAttrs)) {
      findings.push({ id: 'prefix', severity: 'critical', rule: 'Cookie Name Prefix', detail: 'Browsers reject a __Host- cookie unless it has Secure, Path=/ and no Domain.' });
    } else if (cookieName.startsWith('__secure-') && !cookieAttrs.secure) {
      findings.push({ id: 'prefix', severity: 'critical', rule: 'Cookie Name Prefix', detail: 'Browsers reject a __Secure- cookie without Secure.' });
    }
  }

  const rawIat = typeof payload?.iat === 'number' && Number.isFinite(payload.iat) ? payload.iat : undefined;
  const exp = typeof payload?.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp : undefined;
  const isExpired = typeof exp === 'number' ? exp <= nowSec : false;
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
    signaturePreview: signature.length > 12 ? `${signature.slice(0, 8)}…` : signature && '…',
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
