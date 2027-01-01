import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { describe, expect, it } from 'vitest';
import * as engine from '../src/core/wireEngine.ts';

const { autoRepairSseJson, DEMO_WEBHOOKS, encodeBase64UrlJson, hardenSetCookieHeader, inspectJwtAndCookie, parseSseStream } = engine;
const NOW = 1_800_000_000;
const good = { iss: 'i', aud: 'a', iat: NOW - 10, exp: NOW + 90 };
const token = (claims: Record<string, unknown>, header: Record<string, unknown> = { alg: 'RS256' }) => `${encodeBase64UrlJson(header)}.${encodeBase64UrlJson(claims)}.c2lnbmF0dXJlLW9mLXRoZS10b2tlbg`;
const rule = (jwt: string, id: string) => inspectJwtAndCookie(jwt, '', NOW).findings.find((f) => f.id === id);

describe('SSE frames are the events a browser dispatches', () => {
  it('a pasted response head is no frame', () => {
    const p = parseSseStream('HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n: 30ms\r\ndata: {"text":"a"}\r\n\r\n');
    expect(p.frames.map((f) => [f.event, f.rawData, f.cumulativeMs])).toEqual([['message', '{"text":"a"}', 30]]);
    expect(p.malformedCount).toBe(0);
  });
  it('an empty data line is a valid event, a block without one is not', () => {
    const p = parseSseStream('event: ping\ndata:\n\nevent: ping\n\n');
    expect(p.frames.map((f) => f.malformed)).toEqual([false, true]);
    expect(p.frames[1].errorReason).toContain('no "data" line');
  });
  it('an empty event field means "message"', () => expect(parseSseStream('event:\ndata: x\n\n').frames[0].event).toBe('message'));
  it('adds decimal timings without float noise', () => expect(parseSseStream(': 0.1ms\ndata: a\n\n: 0.2ms\ndata: b\n\n').totalDurationMs).toBe(0.3));
  it.each([
    ['Gemini, without its thoughts', ['{"candidates":[{"content":{"parts":[{"text":"hmm","thought":true},{"text":"Hel"}],"role":"model"},"index":0}]}', '{"candidates":[{"content":{"parts":[{"text":"lo"}]}}]}']],
    ['completions', ['{"choices":[{"index":0,"text":"Hel"}]}', '{"choices":[{"index":0,"text":"lo"}]}']],
    ['two interleaved answers', ['{"choices":[{"index":0,"delta":{"content":"Hel"}}]}', '{"choices":[{"index":1,"delta":{"content":"XX"}}]}', '{"choices":[{"index":0,"delta":{"content":"lo"}}]}']],
  ])('assembles %s', (_, events) => expect(parseSseStream(events.map((e) => `data: ${e}\n\n`).join('')).assembledText).toBe('Hello'));
});

describe('auto-repair', () => {
  const docs = [
    '{"id":"chatcmpl-9","created":1718345013,"choices":[{"index":0,"delta":{"content":"He said \\"h\\u00e9\\" \\\\ ok, {x]"},"logprobs":null,"finish_reason":null}]}',
    '{"usage":{"input_tokens":25,"cached":false,"on":true,"ratio":-1.5e-3},"list":[1,[2,"a"],{"b":{}}]}',
  ];
  it.each(docs)('closes JSON that was cut at any character and adds nothing of its own: %s', (doc) => {
    for (let i = 1; i < doc.length; i++) {
      const repaired = autoRepairSseJson(`data: ${doc.slice(0, i)}`).slice('data: '.length);
      expect(() => JSON.parse(repaired), doc.slice(0, i)).not.toThrow();
      // What is left is the start of the original, plus closing characters.
      const same = [...repaired].findIndex((c, k) => c !== doc[k]);
      expect(same < 0 ? '' : repaired.slice(same)).toMatch(/^"?[\]}]*$/);
    }
  });
  it.each(['[tick 3241.50', '[DONE]', '{"a" 1', '{a: 1', '[1 2'])('leaves text that was not cut-off JSON alone: %s', (text) => {
    expect(autoRepairSseJson(`data: ${text}`)).toBe(`data: ${text}`);
  });
  it('stays fast on hostile input', () => {
    const start = Date.now();
    for (const text of [`{"a":"${'\\'.repeat(1_000_001)}`, `{"a":1,"${'k'.repeat(1_000_000)}`, '['.repeat(100_000), `[${'1,'.repeat(500_000)}`]) autoRepairSseJson(`data: ${text}`);
    expect(Date.now() - start).toBeLessThan(2000);
  });
});

describe('the copied curl command, received by a real server', () => {
  const secret = 'whsec_d2lyZXRyYWNlLWRlbW8ta2V5';
  const deliver = async (curl: string) => {
    let got: { headers: IncomingHttpHeaders; body: string } | undefined;
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req.setEncoding('utf8')) body += chunk;
      got = { headers: req.headers, body };
      res.end();
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as { port: number };
    await new Promise<void>((done, fail) => execFile('bash', ['-c', curl.replace('localhost:3000', `127.0.0.1:${port}`).replace('curl ', 'curl -sS --noproxy 127.0.0.1 ')], (e) => (e ? fail(e) : done())));
    server.close();
    return got!;
  };
  const sample = (provider: string) => DEMO_WEBHOOKS.find((w) => w.provider === provider)!;

  it('carries the event headers that GitHub receivers require', async () => {
    const payload = '{"n":"it\'s 한 $HOME `x`"}\n';
    const { headers, body } = await deliver((await engine.buildReplay(sample('GitHub'), secret, payload)).curl);
    expect(body).toBe(payload);
    expect(headers['x-github-event']).toBe('workflow_run');
    expect(headers['x-github-delivery']).toMatch(/^[\da-f-]{36}$/);
    expect(headers['x-hub-signature-256']).toBe(`sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`);
  });
  it.each(['Stripe', 'Clerk'])('%s: one signature only, made when the command is copied', async (provider) => {
    const { headers } = await deliver((await engine.buildReplay(sample(provider), secret, '{}')).curl);
    const sent = provider === 'Stripe' ? /^t=(\d+),v1=[\da-f]{64}$/.exec(headers['stripe-signature'] as string)?.[1] : headers['svix-timestamp'];
    expect(Math.abs(Number(sent) - Date.now() / 1000)).toBeLessThan(5);
    if (provider === 'Clerk') expect(headers['svix-signature']).toMatch(/^v1,[\w+/]{43}=$/);
  });
});

describe('JWT and cookie checks', () => {
  it('says that exp is not a number instead of missing', () => {
    expect(rule(token({ ...good, exp: String(NOW + 90) }), 'exp')).toMatchObject({ severity: 'critical', rule: 'Expiration Not A Number' });
    expect(rule(token({ iss: 'i' }), 'exp')?.rule).toBe('Missing Expiration');
  });
  it('flags a token that is not base64url', () => {
    expect(rule(token(good), 'enc')).toBeUndefined();
    expect(rule(`${token(good)}==`, 'enc')?.severity).toBe('critical');
  });
  it('reads a pasted header line', () => {
    expect(inspectJwtAndCookie(`Authorization: Bearer ${token(good)}`, '', NOW).score).toBe(100);
    const line = 'Set-Cookie: __Host-sid=1; Secure; HttpOnly; SameSite=Lax; Domain=a.com; Path=/';
    expect(inspectJwtAndCookie(token(good), line, NOW).findings.find((f) => f.id === 'prefix')?.severity).toBe('critical');
    expect(hardenSetCookieHeader('Set-Cookie: a=1')).toBe('a=1; HttpOnly; Secure; SameSite=Strict');
  });
  it('knows an encrypted token from a broken one', () => {
    const header = encodeBase64UrlJson({ alg: 'RSA-OAEP', enc: 'A256GCM' });
    expect(rule(`${header}.a.b.c.d`, 'fmt')).toMatchObject({ severity: 'warning', rule: 'Encrypted Token' });
    expect(rule('a.b.c.d.e', 'fmt')?.severity).toBe('critical');
  });
  it('hardens a __Host- cookie into one that browsers accept', () => {
    const hard = hardenSetCookieHeader('__Host-sid=1; Domain=a.com; Path=/app; Max-Age=60');
    expect(hard).toBe('__Host-sid=1; Max-Age=60; Path=/; HttpOnly; Secure; SameSite=Strict');
    expect(inspectJwtAndCookie(token(good), hard, NOW).score).toBe(100);
  });
  it('the audit that is exported does not hold the whole signature', () => {
    const jwt = token(good);
    const report = JSON.stringify(inspectJwtAndCookie(jwt, '', NOW));
    expect(report).not.toContain(jwt.split('.')[2]);
    expect(report).toContain('c2lnbmF0…');
  });
});
