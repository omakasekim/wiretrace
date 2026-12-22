import { describe, expect, it } from 'vitest';
import { describeJwtLifecycle, encodeBase64UrlJson, formatDurationSec, inspectJwtAndCookie } from '../src/core/wireEngine.ts';

const NOW = 1_800_000_000;
const jwt = (claims: Record<string, unknown>) => `${encodeBase64UrlJson({ alg: 'RS256', typ: 'JWT' })}.${encodeBase64UrlJson(claims)}.sig`;
const audit = (claims: Record<string, unknown>) => inspectJwtAndCookie(jwt(claims), '', NOW);

describe('JWT lifecycle window', () => {
  it('uses iat and exp for the share of the lifetime used when both are present', () => {
    const a = audit({ iat: NOW - 900, exp: NOW + 2700 });
    expect(a.lifecycle).toEqual({ state: 'active', remainingSec: 2700, pctUsed: 25, issuedAtKnown: true });
    expect(describeJwtLifecycle(a.lifecycle)).toEqual({ label: '75% TTL REMAINING (45m left)', note: undefined });
  });

  it('without iat, shows only the time left from exp and says the issue time is unknown', () => {
    const a = audit({ exp: NOW + 5400 });
    expect(a.lifecycle).toEqual({ state: 'active', remainingSec: 5400, pctUsed: null, issuedAtKnown: false });
    const d = describeJwtLifecycle(a.lifecycle);
    expect(d.label).toBe('1h 30m LEFT');
    expect(d.label).not.toMatch(/%/);
    expect(d.note).toBe('Issue time unknown ("iat" missing or not before "exp"): showing time left from "exp" only.');
  });

  it('treats a non-numeric iat, or one not before exp, as unknown instead of guessing', () => {
    for (const iat of ['yesterday', NOW + 9999, null]) {
      const a = audit({ iat, exp: NOW + 60 });
      expect(a.lifecycle.pctUsed).toBeNull();
      expect(a.lifecycle.issuedAtKnown).toBe(false);
      expect(describeJwtLifecycle(a.lifecycle).label).toBe('1m LEFT');
    }
  });

  it('reports expired tokens and tokens without exp without a made-up percentage', () => {
    const expired = audit({ exp: NOW - 7200 });
    expect(expired.lifecycle).toMatchObject({ state: 'expired', remainingSec: -7200, pctUsed: 100 });
    expect(describeJwtLifecycle(expired.lifecycle).label).toBe('EXPIRED 2h ago');
    const noExp = audit({ iat: NOW - 60 });
    expect(noExp.lifecycle).toEqual({ state: 'no-exp', remainingSec: null, pctUsed: null, issuedAtKnown: true });
    expect(describeJwtLifecycle(noExp.lifecycle).label).toBe('NO EXPIRY');
    expect(audit({}).lifecycle.state).toBe('no-exp');
    expect(inspectJwtAndCookie('garbage', '', NOW).lifecycle.state).toBe('no-exp');
  });

  it('computes the used share from iat to exp', () => {
    expect(audit({ iat: NOW - 10, exp: NOW + 30 }).lifecycle.pctUsed).toBe(25);
  });

  it('formats durations compactly', () => {
    expect(formatDurationSec(0)).toBe('<1m');
    expect(formatDurationSec(59)).toBe('<1m');
    expect(formatDurationSec(60)).toBe('1m');
    expect(formatDurationSec(3600)).toBe('1h');
    expect(formatDurationSec(3 * 86400 + 4 * 3600 + 120)).toBe('3d 4h');
    expect(formatDurationSec(400 * 86400)).toBe('400d');
  });
});
