import { describe, expect, it } from 'vitest';
import { assertKnownOpts, optBool, optInt, optString, parseArgs } from '../../src/args';
import { isMootError, MootError } from '../../src/core/errors';

function expectUsage(fn: () => unknown): void {
  try {
    fn();
  } catch (err) {
    expect(isMootError(err)).toBe(true);
    if (isMootError(err)) expect(err.code).toBe('USAGE');
    return;
  }
  throw new Error('expected a USAGE error');
}

describe('parseArgs', () => {
  it('reads --k v and keeps positionals', () => {
    const p = parseArgs(['--room', 'R1', '--to', 'all', 'extra']);
    expect(p.opts).toEqual({ room: 'R1', to: 'all' });
    expect(p.positional).toEqual(['extra']);
  });

  it('reads --k=v, including an empty value', () => {
    expect(parseArgs(['--body=hello world']).opts).toEqual({ body: 'hello world' });
    expect(parseArgs(['--body=']).opts).toEqual({ body: '' });
  });

  it('reads a declared flag and its --no- form', () => {
    expect(parseArgs(['--observer'], ['observer']).opts).toEqual({ observer: true });
    expect(optBool(parseArgs(['--no-gc'], ['gc']), 'gc')).toBe(false);
    expect(optBool(parseArgs([], ['gc']), 'gc')).toBe(false);
    expect(optBool(parseArgs([], ['gc']), 'gc', true)).toBe(true);
  });

  it('lets a declared flag take a bare true or false word', () => {
    expect(optBool(parseArgs(['--reply', 'false'], ['reply']), 'reply')).toBe(false);
    expect(optBool(parseArgs(['--reply', 'true'], ['reply']), 'reply')).toBe(true);
    expect(optBool(parseArgs(['--reply=true'], ['reply']), 'reply')).toBe(true);
  });

  it('keeps a value option that looks like a flag only when it is inline', () => {
    expect(parseArgs(['--body=--not-an-option']).opts).toEqual({ body: '--not-an-option' });
  });

  it('accepts a single dash as a value, so --body - reads stdin', () => {
    expect(parseArgs(['--body', '-']).opts).toEqual({ body: '-' });
  });

  it('stops parsing options at --', () => {
    const p = parseArgs(['--room', 'R1', '--', '--raw', '-x']);
    expect(p.opts).toEqual({ room: 'R1' });
    expect(p.positional).toEqual(['--raw', '-x']);
    expect(parseArgs(['--']).positional).toEqual([]);
  });

  it('lets the last occurrence of an option win', () => {
    expect(parseArgs(['--room', 'a', '--room', 'b']).opts).toEqual({ room: 'b' });
  });

  it('rejects a value option without a value', () => {
    expectUsage(() => parseArgs(['--room']));
    expectUsage(() => parseArgs(['--room', '--to', 'all']));
  });

  it('rejects an undeclared --no- flag and a single-dash token', () => {
    expectUsage(() => parseArgs(['--no-gc']));
    expectUsage(() => parseArgs(['-h']));
  });

  it('rejects a value on a --no- flag and a non-boolean value on a flag', () => {
    expectUsage(() => parseArgs(['--no-gc=yes'], ['gc']));
    expectUsage(() => parseArgs(['--observer=maybe'], ['observer']));
  });
});

describe('assertKnownOpts', () => {
  it('passes when every option was declared', () => {
    expect(() => assertKnownOpts(parseArgs(['--room', 'R1']), ['room'])).not.toThrow();
  });

  it('rejects an option nobody declared', () => {
    expectUsage(() => assertKnownOpts(parseArgs(['--rooom', 'R1']), ['room']));
  });
});

describe('option readers', () => {
  it('optString returns strings only', () => {
    const p = parseArgs(['--body', 'x', '--flag'], ['flag']);
    expect(optString(p, 'body')).toBe('x');
    expect(optString(p, 'flag')).toBeUndefined();
    expect(optString(p, 'missing')).toBeUndefined();
  });

  it('optBool rejects anything but true or false', () => {
    expectUsage(() => optBool(parseArgs(['--reply=maybe'], ['reply']), 'reply'));
  });

  it('optInt parses integers and rejects the rest', () => {
    expect(optInt(parseArgs(['--timeout', '600']), 'timeout')).toBe(600);
    expect(optInt(parseArgs(['--start', '-1']), 'start')).toBe(-1);
    expect(optInt(parseArgs([]), 'timeout')).toBeUndefined();
    expectUsage(() => optInt(parseArgs(['--timeout', '10s']), 'timeout'));
    expectUsage(() => optInt(parseArgs(['--timeout', '1.5']), 'timeout'));
    expectUsage(() => optInt(parseArgs(['--timeout'], ['timeout']), 'timeout'));
  });

  it('optInt reports a USAGE MootError', () => {
    try {
      optInt(parseArgs(['--n', 'eight']), 'n');
      throw new Error('expected a USAGE error');
    } catch (err) {
      expect(err).toBeInstanceOf(MootError);
      expect((err as MootError).message).toContain('--n');
    }
  });
});
