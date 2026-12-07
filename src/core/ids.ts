import { randomBytes } from 'node:crypto';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ULID_TIME_CHARS = 10;
const ULID_RANDOM_BYTES = 10;
const SLUG_MAX = 48;
const ETA_MAX_SEC = 86400;
const ETA_UNITS: Record<string, number> = { s: 1, m: 60, h: 3600 };

/** 26 chars: 48-bit millisecond timestamp in 10 chars, 80 random bits in 16. */
export function newUlid(): string {
  let time = Date.now();
  let stamp = '';
  for (let i = 0; i < ULID_TIME_CHARS; i++) {
    stamp = CROCKFORD[time % 32] + stamp;
    time = Math.floor(time / 32);
  }

  let random = '';
  let acc = 0;
  let bits = 0;
  for (const byte of randomBytes(ULID_RANDOM_BYTES)) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      random += CROCKFORD[(acc >>> bits) & 31];
    }
  }

  return stamp + random;
}

/** Every sha in output is truncated to 7 characters; a missing ref prints `none`. */
export function short(sha: string | null | undefined): string {
  if (sha === null || sha === undefined || sha === '') return 'none';
  return sha.slice(0, 7);
}

/** A prefix shorter than 7 characters never matches, so callers reject it themselves. */
export function shaMatches(full: string, prefix: string): boolean {
  if (prefix.length < 7) return false;
  if (full.length < prefix.length) return false;
  return full.toLowerCase().startsWith(prefix.toLowerCase());
}

export function nowIso(): string {
  return new Date().toISOString();
}

function asciiFold(text: string): string {
  let out = '';
  for (const char of text.normalize('NFKD')) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (codePoint >= 0x300 && codePoint <= 0x36f) continue; // combining diacritics
    out += char;
  }
  return out;
}

/** `[a-z0-9-]`, at most 48 characters, never empty. */
export function slugify(name: string): string {
  const slug = asciiFold(name.toLowerCase())
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/, '');
  return slug === '' ? 'room' : slug;
}

/** `'30s' | '10m' | '2h'` to seconds, clamped to 86400; anything else is null. */
export function parseEta(eta: string): number | null {
  const match = /^(\d{1,5})([smh])$/.exec(eta.trim());
  if (match === null) return null;
  const seconds = Number(match[1]) * (ETA_UNITS[match[2]] ?? 0);
  return Math.min(seconds, ETA_MAX_SEC);
}
