# Changelog

## 1.3.1 - 2027-01-02

### Security
- "Export JSON" of a token audit held the decoded token together with its whole signature, enough to put a working token together again. It now holds only the start of the signature.

### Fixed
- Webhook replay: the copied curl command carried the signature made when the payload was last edited. Stripe and Svix (Clerk) refuse signatures older than five minutes, so the replay failed after a short break. It is now signed when you copy it.
- Webhook replay: the command left out the provider's other headers, so GitHub receivers that need `X-GitHub-Event` and `X-GitHub-Delivery` refused it, and a dry run lost them.
- SSE: a pasted HTTP response head counted as a malformed first frame and shifted the time to first token. An event with an empty `data:` line was called malformed, an empty `event:` field hid the event name, and decimal timings showed float noise. Frames now match the events of Node's own `EventSource` on 1,500 random streams.
- SSE: Gemini and completions streams assembled no text, and with several answers in one stream their text was mixed.
- Auto-repair gave up on 6 of 10 places where JSON can be cut off (after a comma, inside a key, a number or a `\u` escape). It now repairs every one, without adding data.
- JWT: `exp` as text was reported as "no exp claim", characters outside base64url passed, the remaining time stood still while the page was open, an encrypted token (JWE) was called broken, and a pasted `Authorization: Bearer` line was not read.
- Cookies: a pasted `Set-Cookie:` line hid the `__Host-` and `__Secure-` checks, and "Harden Cookie" gave a `__Host-` cookie that browsers refuse when it had a `Domain` or another `Path`.

## 1.3.0 - 2026-12-24

### Fixed
- Webhook replay invented its result: it showed "HTTP 200" with a random latency and "HMAC VALID" although nothing was sent or checked. It is now a dry run marked "NOT SENT", and the samples are marked as sample data.
- Copied curl command: a payload starting with `@` made curl send a local file (`-d`); it now uses `--data-raw`. The query string was missing.
- An empty signing secret left the previous signature on screen. Without WebCrypto, a placeholder text was used as the signature and the PKCE pair was a fixed, wrong one; both now show an error.
- "Re-Sign RS256" attached a made-up signature and replaced `iss` and `aud`. It now signs with a throwaway RSA key and shows the public key.
- JWT checks: a token with its signature stripped scored 100; `alg` was compared without case; `exp` in milliseconds passed; `exp` equal to the current second counted as active.
- Cookie checks: `HttpOnly=` was reported as missing, and `SameSite=None` or an unknown value passed.
- "Harden Cookie" dropped `Domain`, reset `Path` and forced `Max-Age=3600`, which turned a deletion cookie into a live one.
- SSE: a comment with a very long digit run froze the page (200,000 digits: 15 s); `12.5ms` was read as 5 ms; OpenAI Responses text was assembled twice, with tool arguments mixed in; `retry`-only blocks counted as malformed; a byte order mark hid the first event.
- Auto-repair destroyed valid events whose JSON spans several `data:` lines, and miscounted braces inside strings.

### Added
- Signatures in the Stripe, GitHub and Clerk (Svix) schemes, so the receiving service accepts the replay.
- Checks for `nbf` in the future and for the `__Host-` and `__Secure-` cookie prefixes.

### Changed
- Synthetic frame timing is marked in the toolbar and in the JSON export; TTFT is "n/a" when no frame has text; "tok/s" is now "chunks/s", which is what it counts.

## 1.2.0 - 2026-12-22

### Changed
- JWT lifecycle bar: a token without `iat` showed "75% TTL REMAINING" from a hardcoded 25% used, and a token without `exp` showed the same. Now the bar reports what the claims support: with `iat` and `exp`, the share of the lifetime left plus the time left ("75% TTL REMAINING (45m left)"); without a usable `iat` (missing, not a number, or not before `exp`), only the time left from `exp` ("1h 30m LEFT"), a hatched bar and the note "Issue time unknown"; without `exp`, "NO EXPIRY"; once expired, "EXPIRED 2h ago". The audit result's `lifecyclePct` is replaced by `lifecycle` (`state`, `remainingSec`, `pctUsed` or null, `issuedAtKnown`). 6 new tests, written failing first.
- SKILL.md listed URL-hash sharing, a Cmd/Ctrl+K palette and Markdown/config exports that the app does not have; it now lists what the app does.

## 1.1.0 - 2026-12-22

### Fixed
- JWT X-Ray: only HS256 was flagged as symmetric; HS384 and HS512, and any unknown or non-string `alg` (for example `"foo"` or `{}`), were reported as a "Strong asymmetric algorithm" pass. HMAC algorithms are now all warnings, unregistered algorithms get an "Unrecognized Algorithm" warning, and only RS/PS/ES/EdDSA/Ed25519/Ed448 pass.
- JWT X-Ray: a header or claims segment that decoded to a JSON array, string or number was accepted as a header/claims object; it is now reported as malformed.
- SSE Lab: Anthropic Messages streams (`content_block_delta` with `delta.text`) assembled no text; they now do. A non-string token field (e.g. `choices[0].delta.content` set to an object) was appended as `[object Object]`; only strings are assembled now.
- SSE Lab: comment-only keep-alive blocks (`: ping`) were counted as malformed "empty payload" frames and skewed latency stats; they are skipped, and any `: <n>ms` timing on them carries over to the next frame.
- SSE Lab: bare CR line endings (allowed by the SSE spec) were not split into lines.

### Changed
- Toolchain: Vite 5 -> 8, @vitejs/plugin-react 4 -> 6, Vitest 2 -> 5. `npm audit`: 6 findings (3 critical) -> 0. JS 181.37 -> 175.47 kB (gzip 56.65 -> 56.16), CSS 15.85 -> 14.38 kB.
- Pages workflow uses Node 24.
- Tests: 7 -> 14.

## 1.0.0

- SSE and token stream lab, webhook capture and replay studio, JWT / OAuth / Set-Cookie security X-Ray.
