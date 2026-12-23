import { createHmac, createPublicKey, verify, type JsonWebKey } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import * as engine from '../src/core/wireEngine.ts';

const { autoRepairSseJson, computeHmacSha256Hex, DEMO_WEBHOOKS, encodeBase64UrlJson, generateCurlSnippet, hardenSetCookieHeader, inspectJwtAndCookie, parseSseStream } = engine;
const NOW = 1_800_000_000;
const good = { iss: 'i', aud: 'a', iat: NOW - 60, exp: NOW + 600 };
const token = (header: Record<string, unknown>, claims: Record<string, unknown>, sig = 'c2ln') => `${encodeBase64UrlJson(header)}.${encodeBase64UrlJson(claims)}.${sig}`;
const finding = (jwt: string, id: string, cookie = '') => inspectJwtAndCookie(jwt, cookie, NOW).findings.find((f) => f.id === id);

describe('SSE statistics', () => {
  it('reads decimal timings whole instead of their fraction digits', () => {
    expect(parseSseStream(': 12.5ms\ndata: x').frames[0].deltaMs).toBe(12.5);
  });

  it('stays fast on a comment with a very long digit run', () => {
    const t = performance.now();
    parseSseStream(`: ${'1'.repeat(200_000)}\ndata: x`);
    expect(performance.now() - t).toBeLessThan(500);
  });

  it('says when timing is synthetic, and has no TTFT without a token', () => {
    const p = parseSseStream('data: a\n\n: 10ms\ndata: b');
    expect(p.syntheticTimingCount).toBe(1);
    expect(parseSseStream(': 5ms\ndata: {"type":"start"}').ttftMs).toBeNull();
  });

  it('does not count retry-only or id-only blocks as malformed events', () => {
    const p = parseSseStream('retry: 3000\n\nid: 7\n\ndata: {"delta":"a"}');
    expect(p.frames.length).toBe(1);
    expect(p.malformedCount).toBe(0);
  });

  it('strips a leading byte order mark', () => {
    expect(parseSseStream('\uFEFFdata: hi').assembledText).toBe('hi');
  });

  it('assembles OpenAI Responses output once and leaves out tool arguments', () => {
    const p = parseSseStream([
      'data: {"type":"response.output_text.delta","delta":"Hel"}',
      'data: {"type":"response.output_text.delta","delta":"lo"}',
      'data: {"type":"response.function_call_arguments.delta","delta":"{\\"x\\":"}',
      'data: {"type":"response.output_text.done","text":"Hello"}',
    ].join('\n\n'));
    expect(p.assembledText).toBe('Hello');
  });
});

describe('SSE auto-repair', () => {
  it('leaves a valid event with JSON spread over several data lines alone', () => {
    const raw = 'data: {\ndata: "delta":"ok"\ndata: }\n\ndata: {"delta":"x"';
    const p = parseSseStream(autoRepairSseJson(raw));
    expect(p.assembledText).toBe('okx');
    expect(p.malformedCount).toBe(0);
  });

  it('ignores braces inside strings and closes arrays and strings in order', () => {
    for (const [broken, want] of [
      ['{"delta":"a } b"', { delta: 'a } b' }],
      ['{"a":[{"b":1', { a: [{ b: 1 }] }],
      ['{"delta":"cut of', { delta: 'cut of' }],
    ] as const) {
      expect(parseSseStream(autoRepairSseJson(`data: ${broken}`)).frames[0].parsedJson).toEqual(want);
    }
  });
});

describe('webhook signing and curl', () => {
  it('never lets curl read a local file named by the payload', () => {
    const curl = generateCurlSnippet(DEMO_WEBHOOKS[0], '@/etc/passwd', []);
    expect(curl).toContain("--data-raw '@/etc/passwd'");
    expect(curl).not.toMatch(/ -d /);
  });

  it('keeps the query string in the replay URL', () => {
    expect(generateCurlSnippet(DEMO_WEBHOOKS[0], '{}', [])).toContain("'http://localhost:3000/api/webhooks/stripe?env=prod&version=2026-01'");
  });

  it('signs with an empty secret instead of failing and leaving the old signature', async () => {
    expect(await computeHmacSha256Hex('', 'x')).toBe(createHmac('sha256', '').update('x').digest('hex'));
  });

  it('signs in the scheme each provider verifies', async () => {
    const body = '{"n":"한"}';
    expect(await engine.signWebhook('GitHub', 's', body, NOW)).toEqual([['X-Hub-Signature-256', `sha256=${createHmac('sha256', 's').update(body).digest('hex')}`]]);
    expect(await engine.signWebhook('Stripe', 'whsec_x', body, NOW)).toEqual([['Stripe-Signature', `t=${NOW},v1=${createHmac('sha256', 'whsec_x').update(`${NOW}.${body}`).digest('hex')}`]]);
    const key = Buffer.from('0123456789abcdef01234567');
    const svix = Object.fromEntries(await engine.signWebhook('Clerk', `whsec_${key.toString('base64')}`, body, NOW, 'msg_1'));
    expect(svix).toEqual({
      'svix-id': 'msg_1',
      'svix-timestamp': String(NOW),
      'svix-signature': `v1,${createHmac('sha256', key).update(`msg_1.${NOW}.${body}`).digest('base64')}`,
    });
    await expect(engine.signWebhook('Clerk', 'whsec_not base64!', body, NOW)).rejects.toThrow(/base64/);
  });
});

describe('JWT and cookie audit', () => {
  it('flags an RS256 token whose signature was stripped', () => {
    expect(finding(token({ alg: 'RS256' }, good, ''), 'sig')?.severity).toBe('critical');
    expect(inspectJwtAndCookie(token({ alg: 'RS256' }, good), '', NOW).score).toBe(100);
  });

  it('treats alg as case-sensitive', () => {
    expect(finding(token({ alg: 'rs256' }, good), 'alg')?.severity).toBe('warning');
    expect(finding(token({ alg: 'NoNe' }, good), 'alg')?.severity).toBe('critical');
  });

  it('flags exp in milliseconds, exp equal to now, infinite exp and nbf in the future', () => {
    expect(finding(token({ alg: 'RS256' }, { ...good, exp: (NOW + 600) * 1000 }), 'exp')?.rule).toBe('Expiration In Milliseconds');
    expect(finding(token({ alg: 'RS256' }, { ...good, exp: NOW }), 'exp')?.rule).toBe('Expired Token');
    expect(inspectJwtAndCookie(token({ alg: 'RS256' }, { exp: NOW }), '', NOW).isExpired).toBe(true);
    const inf = `${encodeBase64UrlJson({ alg: 'RS256' })}.${Buffer.from('{"exp":1e999}').toString('base64url')}.c2ln`;
    expect(finding(inf, 'exp')?.rule).toBe('Missing Expiration');
    expect(finding(token({ alg: 'RS256' }, { ...good, nbf: NOW + 100 }), 'nbf')?.severity).toBe('warning');
  });

  it('reads cookie flags the way browsers do', () => {
    const t = token({ alg: 'RS256' }, good);
    expect(finding(t, 'httponly', 'a=b; HttpOnly=; Secure; SameSite=Lax')?.severity).toBe('pass');
    expect(finding(t, 'samesite', 'a=b; HttpOnly; Secure; SameSite=banana')?.severity).toBe('warning');
    expect(finding(t, 'samesite', 'a=b; HttpOnly; Secure; SameSite=None')?.severity).toBe('warning');
    expect(finding(t, 'prefix', '__Host-a=b; HttpOnly; Secure; SameSite=Lax; Path=/x')?.severity).toBe('critical');
    expect(finding(t, 'prefix', '__Host-a=b; HttpOnly; Secure; SameSite=Lax; Path=/')).toBeUndefined();
  });

  it('hardening keeps Domain, Path and lifetime, so a deletion cookie still deletes', () => {
    expect(hardenSetCookieHeader('sid=; Path=/app; Domain=example.com; Max-Age=0; SameSite=Lax')).toBe(
      'sid=; Path=/app; Domain=example.com; Max-Age=0; HttpOnly; Secure; SameSite=Lax',
    );
    expect(hardenSetCookieHeader('  ')).toBe('');
  });

  it('signs the RS256 demo token with a real key that verifies', async () => {
    const { jwt, publicJwk } = await engine.signDemoRs256({ typ: 'JWT', alg: 'none' }, good);
    const [h, p, s] = jwt.split('.');
    const key = createPublicKey({ key: publicJwk as JsonWebKey, format: 'jwk' });
    expect(verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(s, 'base64url'))).toBe(true);
    expect(JSON.parse(Buffer.from(h, 'base64url').toString()).alg).toBe('RS256');
  });
});
