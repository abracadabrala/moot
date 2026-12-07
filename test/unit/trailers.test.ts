import { describe, expect, it } from 'vitest';
import { formatCommit, parseCommit } from '../../src/core/trailers';

describe('formatCommit', () => {
  it('writes the body, a blank line, the trailers and a trailing newline', () => {
    expect(formatCommit('body line', { 'Moot-Id': 'msg_1', 'Moot-Event': 'msg' })).toBe(
      'body line\n\nMoot-Id: msg_1\nMoot-Event: msg\n',
    );
    expect(formatCommit('body', {})).toBe('body\n');
    expect(formatCommit('', { 'Moot-Id': 'msg_1' })).toBe('Moot-Id: msg_1\n');
  });

  it('keeps every trailer value on one line', () => {
    const text = formatCommit('body', { 'Moot-At': 'first\nsecond' });
    expect(text).toBe('body\n\nMoot-At: first second\n');
    expect(parseCommit(text).trailers['Moot-At']).toBe('first second');
  });
});

describe('parseCommit', () => {
  it('round-trips a body with trailers, including empty values', () => {
    const trailers = {
      'Moot-Event': 'control',
      'Moot-Id': 'ctl_01JEC9X2K8',
      'Moot-Ref': 'refs/moot/control',
      'Moot-Commit': 'a'.repeat(40),
      'Moot-Type': 'PROPOSE_DONE',
      'Moot-From': 'engine',
      'Moot-To': 'all',
      'Moot-Requires-Reply': 'true',
      'Moot-ETA': '',
      'Moot-At': '2026-12-06T00:00:00.000Z',
      'Moot-Issue': '',
      'Moot-Hop': '',
      'Moot-Room-SHA': '',
      'Moot-Ws-SHA': '',
    };
    const body = 'PROPOSE_DONE round 1\n\nsecond paragraph\nthird line';
    const parsed = parseCommit(formatCommit(body, trailers));
    expect(parsed.body).toBe(body);
    expect(parsed.trailers).toEqual(trailers);
  });

  it('keeps a trailer-looking final paragraph without Moot- keys as body', () => {
    const text = 'first paragraph\n\nKey: value\nOther: thing';
    expect(parseCommit(text)).toEqual({ body: text, trailers: {} });
  });

  it('requires at least one Moot- key to treat a paragraph as trailers', () => {
    const text = 'body\n\nId: msg_1\nAt: 2026-12-06T00:00:00.000Z';
    expect(parseCommit(text)).toEqual({ body: text, trailers: {} });
  });

  it('treats a paragraph with any non-trailer line as body', () => {
    const text = 'body\n\nMoot-Id: msg_1\nthis line is not a trailer';
    expect(parseCommit(text)).toEqual({ body: text, trailers: {} });
  });

  it('keeps body paragraphs that look like trailers when a Moot block follows', () => {
    const body = 'first paragraph\n\nKey: value';
    const parsed = parseCommit(formatCommit(body, { 'Moot-Id': 'msg_1' }));
    expect(parsed.body).toBe(body);
    expect(parsed.trailers).toEqual({ 'Moot-Id': 'msg_1' });
  });

  it('normalizes CRLF input', () => {
    const parsed = parseCommit('line one\r\n\r\nMoot-Id: msg_1\r\nMoot-Event: msg\r\n');
    expect(parsed.body).toBe('line one');
    expect(parsed.trailers).toEqual({ 'Moot-Id': 'msg_1', 'Moot-Event': 'msg' });
  });

  it('returns an empty body for a trailers-only message', () => {
    expect(parseCommit('Moot-Id: msg_1\n')).toEqual({
      body: '',
      trailers: { 'Moot-Id': 'msg_1' },
    });
  });

  it('returns an empty result for an empty message', () => {
    expect(parseCommit('')).toEqual({ body: '', trailers: {} });
  });
});
