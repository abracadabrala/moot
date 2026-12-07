import { MootError } from './errors';

const TRAILER_LINE = /^[A-Za-z][A-Za-z0-9-]*: .*$/;
const TRAILER_KEY = /^[A-Za-z][A-Za-z0-9-]*$/;
const MOOT_KEY_PREFIX = 'Moot-';

/** CRLF input is normalized: git may hand back text written on another platform. */
function normalize(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
}

/** A value may not break the trailer paragraph, so newlines become spaces. */
function flatten(value: string): string {
  return value.replace(/[\r\n]+/g, ' ');
}

export function formatCommit(body: string, trailers: Record<string, string>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(trailers)) {
    if (!TRAILER_KEY.test(key)) {
      throw new MootError('INTERNAL', `invalid trailer key: ${key}`);
    }
    lines.push(`${key}: ${flatten(value)}`);
  }

  const text = normalize(body);
  if (lines.length === 0) return `${text}\n`;
  if (text === '') return `${lines.join('\n')}\n`;
  return `${text}\n\n${lines.join('\n')}\n`;
}

/**
 * The last blank-line-separated paragraph is the trailer block, but only when
 * every one of its lines looks like `Key: value` and at least one key is a
 * `Moot-` key. Anything else - a body that happens to end in `Key: value`
 * lines - stays body.
 */
export function parseCommit(text: string): { body: string; trailers: Record<string, string> } {
  const normalized = normalize(text);
  const paragraphs = normalized.split(/\n{2,}/);
  const last = paragraphs[paragraphs.length - 1] ?? '';
  const lines = last.split('\n');

  const isTrailerBlock =
    lines.every((line) => TRAILER_LINE.test(line)) &&
    lines.some((line) => line.startsWith(MOOT_KEY_PREFIX));
  if (!isTrailerBlock) return { body: normalized, trailers: {} };

  const trailers: Record<string, string> = {};
  for (const line of lines) {
    const separator = line.indexOf(': ');
    trailers[line.slice(0, separator)] = line.slice(separator + 2);
  }
  return { body: paragraphs.slice(0, -1).join('\n\n'), trailers };
}
