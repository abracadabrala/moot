import { describe, expect, it } from 'vitest';
import { newUlid, nowIso, parseEta, shaMatches, short, slugify } from '../../src/core/ids';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function decodeUlidTime(ulid: string): number {
  let time = 0;
  for (const char of ulid.slice(0, 10)) time = time * 32 + CROCKFORD.indexOf(char);
  return time;
}

describe('newUlid', () => {
  it('is 26 Crockford base32 characters', () => {
    for (let i = 0; i < 50; i++) {
      expect(newUlid()).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    }
  });

  it('encodes the current millisecond timestamp in the first 10 characters', () => {
    const before = Date.now();
    const time = decodeUlidTime(newUlid());
    expect(time).toBeGreaterThanOrEqual(before);
    expect(time).toBeLessThanOrEqual(Date.now());
  });

  it('does not repeat', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newUlid()));
    expect(ids.size).toBe(1000);
  });
});

describe('short', () => {
  it('truncates to 7 characters', () => {
    expect(short('4b825dc642cb6eb9a060e54bf8d69288fbee4904')).toBe('4b825dc');
  });

  it('prints none for a missing ref', () => {
    expect(short(null)).toBe('none');
    expect(short(undefined)).toBe('none');
    expect(short('')).toBe('none');
  });
});

describe('shaMatches', () => {
  const full = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

  it('accepts a prefix of at least 7 characters, case-insensitively', () => {
    expect(shaMatches(full, '4b825dc')).toBe(true);
    expect(shaMatches(full, '4B825DC')).toBe(true);
    expect(shaMatches(full, full)).toBe(true);
  });

  it('rejects a shorter prefix, a longer prefix and a different sha', () => {
    expect(shaMatches(full, '4b825d')).toBe(false);
    expect(shaMatches(full, `${full}0`)).toBe(false);
    expect(shaMatches(full, '0000000')).toBe(false);
  });
});

describe('nowIso', () => {
  it('is ISO 8601 UTC with milliseconds', () => {
    const iso = nowIso();
    expect(iso).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Math.abs(Date.parse(iso) - Date.now())).toBeLessThan(5000);
  });
});

describe('slugify', () => {
  it('lowercases and joins words with hyphens', () => {
    expect(slugify('Auth Refactor')).toBe('auth-refactor');
    expect(slugify('auth_refactor')).toBe('auth-refactor');
    expect(slugify('  Auth   Refactor!!  ')).toBe('auth-refactor');
  });

  it('folds accents to ascii', () => {
    const combiningAcute = String.fromCharCode(0x301);
    expect(slugify(`Cafe${combiningAcute} Deja Vu`)).toBe('cafe-deja-vu');
  });

  it('caps the slug at 48 characters without a trailing hyphen', () => {
    const slug = slugify(`${'word '.repeat(40)}end`);
    expect(slug.length).toBeLessThanOrEqual(48);
    expect(slug.endsWith('-')).toBe(false);
    expect(slug).toMatch(/^[a-z0-9][a-z0-9-]*$/);
  });

  it('never returns an empty slug', () => {
    expect(slugify('')).toBe('room');
    expect(slugify('   ')).toBe('room');
    expect(slugify('!!!')).toBe('room');
  });

  it('always fits the room id pattern after the date prefix', () => {
    for (const name of ['Auth Refactor', '', '---', '9 lives', 'a'.repeat(200)]) {
      expect(`20261206-${slugify(name)}`).toMatch(/^\d{8}-[a-z0-9][a-z0-9-]{0,63}$/);
    }
  });
});

describe('parseEta', () => {
  it('converts seconds, minutes and hours', () => {
    expect(parseEta('30s')).toBe(30);
    expect(parseEta('10m')).toBe(600);
    expect(parseEta('2h')).toBe(7200);
    expect(parseEta('0s')).toBe(0);
    expect(parseEta(' 10m ')).toBe(600);
  });

  it('clamps at 86400 seconds', () => {
    expect(parseEta('24h')).toBe(86400);
    expect(parseEta('48h')).toBe(86400);
    expect(parseEta('99999s')).toBe(86400);
  });

  it('rejects anything else', () => {
    expect(parseEta('')).toBeNull();
    expect(parseEta('10')).toBeNull();
    expect(parseEta('1.5h')).toBeNull();
    expect(parseEta('-5m')).toBeNull();
    expect(parseEta('10min')).toBeNull();
    expect(parseEta('1d')).toBeNull();
  });
});
