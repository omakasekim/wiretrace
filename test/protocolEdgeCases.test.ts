import { describe, expect, it } from 'vitest';
import { encodeBase64UrlJson, inspectJwtAndCookie, parseSseStream } from '../src/core/wireEngine.ts';

const jwt = (header: unknown, payload: unknown = { exp: 2_000_000_000, iss: 'i', aud: 'a' }) => {
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  return `${enc(header)}.${enc(payload)}.sig`;
};

describe('JWT algorithm classification', () => {
  it('flags every HMAC algorithm as symmetric, not only HS256', () => {
    for (const alg of ['HS256', 'HS384', 'HS512']) {
      const f = inspectJwtAndCookie(jwt({ alg }), '', 1_900_000_000).findings.find((x) => x.id === 'alg')!;
      expect(f.severity, alg).toBe('warning');
      expect(f.rule).toBe('Symmetric Algorithm');
    }
  });

  it('does not call unknown or non-string algorithms strong', () => {
    for (const alg of ['foo', 'RS1', { a: 1 }, 42]) {
      const f = inspectJwtAndCookie(jwt({ alg }), '', 1_900_000_000).findings.find((x) => x.id === 'alg')!;
      expect(f.severity, JSON.stringify(alg)).not.toBe('pass');
    }
    for (const alg of ['RS256', 'PS512', 'ES384', 'EdDSA', 'ES256K']) {
      const f = inspectJwtAndCookie(jwt({ alg }), '', 1_900_000_000).findings.find((x) => x.id === 'alg')!;
      expect(f.severity, alg).toBe('pass');
    }
  });

  it('treats a header or payload that is not a JSON object as malformed', () => {
    expect(inspectJwtAndCookie(jwt([1, 2]), '').findings[0].id).toBe('fmt');
    expect(inspectJwtAndCookie(jwt({ alg: 'RS256' }, 'str'), '').findings[0].id).toBe('fmt');
    expect(inspectJwtAndCookie(`${encodeBase64UrlJson({ alg: 'RS256' })}.${Buffer.from('7').toString('base64url')}.s`, '').header).not.toBeNull();
  });
});

describe('SSE parsing against real provider streams', () => {
  it('assembles Anthropic Messages stream text (content_block_delta / text_delta)', () => {
    const raw = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_1"}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":", world"}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
    ].join('\n');
    expect(parseSseStream(raw).assembledText).toBe('Hello, world');
  });

  it('never assembles non-string token fields as "[object Object]"', () => {
    const raw = 'data: {"choices":[{"delta":{"content":{"x":1}}}]}\n\ndata: {"token":"ok"}\n\ndata: {"choices":[{"delta":{"content":null}}]}';
    const parsed = parseSseStream(raw);
    expect(parsed.assembledText).toBe('ok');
    for (const f of parsed.frames) expect(typeof f.tokenChunk).toBe('string');
  });

  it('does not report comment-only keep-alive blocks as malformed frames', () => {
    const raw = ': ping\n\ndata: {"delta":"a"}\n\n: keep-alive 15ms\n\ndata: {"delta":"b"}';
    const parsed = parseSseStream(raw);
    expect(parsed.frames.length).toBe(2);
    expect(parsed.malformedCount).toBe(0);
    expect(parsed.assembledText).toBe('ab');
  });

  it('accepts bare CR line endings, which the SSE spec allows', () => {
    const parsed = parseSseStream('data: {"delta":"x"}\r\rdata: {"delta":"y"}\r');
    expect(parsed.frames.length).toBe(2);
    expect(parsed.assembledText).toBe('xy');
  });
});
