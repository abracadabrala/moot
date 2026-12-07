import { describe, expect, it } from 'vitest';
import { classifyStdoutError, isMootError, MootError } from '../../src/core/errors';

describe('MootError', () => {
  it('is an Error carrying a code and a message', () => {
    const err = new MootError('ROOM_NOT_FOUND', 'no room 20261206-x');
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(MootError);
    expect(err.code).toBe('ROOM_NOT_FOUND');
    expect(err.message).toBe('no room 20261206-x');
    expect(err.name).toBe('MootError');
    expect(typeof err.stack).toBe('string');
    expect(err.stack).toContain('no room 20261206-x');
  });

  it('keeps the code when it is thrown and caught', () => {
    try {
      throw new MootError('LOCK_TIMEOUT', 'room lock busy');
    } catch (err) {
      expect(isMootError(err)).toBe(true);
      if (isMootError(err)) expect(err.code).toBe('LOCK_TIMEOUT');
    }
  });
});

describe('isMootError', () => {
  it('accepts a MootError', () => {
    expect(isMootError(new MootError('USAGE', 'bad'))).toBe(true);
  });

  it('rejects everything else', () => {
    expect(isMootError(new Error('plain'))).toBe(false);
    expect(isMootError(new TypeError('nope'))).toBe(false);
    expect(isMootError(null)).toBe(false);
    expect(isMootError(undefined)).toBe(false);
    expect(isMootError('ERR USAGE bad')).toBe(false);
    expect(isMootError({ code: 'USAGE', message: 'bad' })).toBe(false);
  });

  it('narrows the type', () => {
    const value: unknown = new MootError('HOP_LIMIT', 'ESCALATE_TO_HUMAN: issue hop limit reached');
    if (isMootError(value)) {
      expect(value.code).toBe('HOP_LIMIT');
    } else {
      throw new Error('expected a MootError');
    }
  });
});

describe('classifyStdoutError', () => {
  function withCode(code: string): NodeJS.ErrnoException {
    return Object.assign(new Error(`write ${code}`), { code });
  }

  it('treats EPIPE and ECONNRESET as a vanished reader', () => {
    expect(classifyStdoutError(withCode('EPIPE'))).toEqual({
      kind: 'reader-gone',
      code: 'EPIPE',
    });
    expect(classifyStdoutError(withCode('ECONNRESET'))).toEqual({
      kind: 'reader-gone',
      code: 'ECONNRESET',
    });
  });

  it('treats every other code as a real write failure', () => {
    for (const code of ['ENOSPC', 'EIO', 'EBADF', 'EACCES']) {
      expect(classifyStdoutError(withCode(code)), code).toEqual({
        kind: 'write-failure',
        code,
      });
    }
  });

  it('reports UNKNOWN for an error with no code', () => {
    expect(classifyStdoutError(new Error('plain'))).toEqual({
      kind: 'write-failure',
      code: 'UNKNOWN',
    });
    expect(classifyStdoutError(null)).toEqual({ kind: 'write-failure', code: 'UNKNOWN' });
    expect(classifyStdoutError({ code: 7 })).toEqual({
      kind: 'write-failure',
      code: 'UNKNOWN',
    });
  });
});
