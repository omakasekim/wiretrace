import { describe, expect, it } from 'vitest';
import {
  autoRepairSseJson,
  buildJwtPresets,
  computeHmacSha256Hex,
  encodeBase64UrlJson,
  DEMO_WEBHOOKS,
  generateCurlSnippet,
  hardenSetCookieHeader,
  inspectJwtAndCookie,
  parseSseStream,
  SSE_PRESETS,
} from '../src/core/wireEngine.ts';

describe('wiretrace SSE, Webhook & JWT Security Engine', () => {
  it('parses SSE streams, computes TTFT/p95, flags malformed JSON, and auto-repairs chunks', () => {
    const parsed = parseSseStream(SSE_PRESETS[0].raw);
    expect(parsed.frames.length).toBe(8);
    expect(parsed.malformedCount).toBe(1);
    expect(parsed.ttftMs).toBeGreaterThan(0);
    expect(parsed.p95LatencyMs).toBeGreaterThan(0);
    expect(parsed.assembledText).toContain('To prevent z-index stacking traps');

    const repaired = parseSseStream(autoRepairSseJson(SSE_PRESETS[0].raw));
    expect(repaired.malformedCount).toBe(0);
  });

  it('computes real WebCrypto HMAC-SHA256 digests and generates curl replay commands', async () => {
    const hex = await computeHmacSha256Hex('test-secret', '{"ok":true}');
    expect(hex.length).toBe(64);
    const curl = generateCurlSnippet(DEMO_WEBHOOKS[0], '{"ok":true}', hex);
    expect(curl).toContain(`X-Wiretrace-Signature: sha256=${hex}`);
  });

  it('audits hardened vs. vulnerable JWT and auto-hardens weak Set-Cookie directives', () => {
    const presets = buildJwtPresets(1_764_000_000);
    const hardened = inspectJwtAndCookie(presets[0].jwt, presets[0].cookie, 1_764_000_000);
    expect(hardened.validFormat).toBe(true);
    expect(hardened.score).toBe(100);

    const vuln = inspectJwtAndCookie(presets[1].jwt, presets[1].cookie, 1_764_000_000);
    expect(vuln.score).toBeLessThan(40);

    const fixedCookie = hardenSetCookieHeader(presets[1].cookie);
    expect(fixedCookie).toContain('HttpOnly; Secure; SameSite=Strict');
  });
});

describe('wire-format edge cases', () => {
  it('keeps whitespace inside plain-text SSE data (only one leading space after "data:" is stripped)', () => {
    const parsed = parseSseStream('data: Hello \n\ndata: world\n\ndata:  indented');
    expect(parsed.frames.map((f) => f.tokenChunk)).toEqual(['Hello ', 'world', ' indented']);
    expect(parsed.assembledText).toBe('Hello world indented');
  });

  it('still detects JSON and [DONE] payloads after the single-space strip', () => {
    const parsed = parseSseStream('data:{"delta":"a"}\n\ndata:  {"delta":"b"}\n\ndata: [DONE]');
    expect(parsed.assembledText).toBe('ab');
    expect(parsed.malformedCount).toBe(0);
  });

  it('computes p95 with the nearest-rank method', () => {
    const raw = Array.from({ length: 20 }, (_, i) => `: ${i + 1}ms\ndata: t${i}`).join('\n\n');
    const parsed = parseSseStream(raw);
    expect(parsed.p95LatencyMs).toBe(19);
    const single = parseSseStream(': 7ms\ndata: x');
    expect(single.p95LatencyMs).toBe(7);
  });

  it('decodes UTF-8 JWT claims and round-trips non-Latin-1 claims through encodeBase64UrlJson', () => {
    const utf8Segment = (obj: Record<string, unknown>) =>
      Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
    const jwt = `${utf8Segment({ alg: 'RS256' })}.${utf8Segment({ name: '김민수 José', exp: 2_000_000_000 })}.sig`;
    const audit = inspectJwtAndCookie(jwt, '', 1_764_000_000);
    expect(audit.payload?.name).toBe('김민수 José');

    const encoded = encodeBase64UrlJson({ name: '김민수 José' });
    expect(encoded).toBe(utf8Segment({ name: '김민수 José' }));
  });
});
