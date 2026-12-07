export class MootError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'MootError';
    this.code = code;
  }
}

export function isMootError(e: unknown): e is MootError {
  return e instanceof MootError;
}

export type StdoutErrorKind = 'reader-gone' | 'write-failure';

export interface StdoutErrorInfo {
  kind: StdoutErrorKind;
  code: string;
}

/**
 * Classifies a stdout write error. `EPIPE` and `ECONNRESET` mean the reader
 * went away; every other code (`ENOSPC`, `EIO`, `EBADF`, ...) is a real write
 * failure. The code is returned for the one-line report; an error without a
 * string code is still a write failure and reports `UNKNOWN`.
 */
export function classifyStdoutError(err: unknown): StdoutErrorInfo {
  const raw =
    typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  const code = typeof raw === 'string' && raw !== '' ? raw : 'UNKNOWN';
  const kind = code === 'EPIPE' || code === 'ECONNRESET' ? 'reader-gone' : 'write-failure';
  return { kind, code };
}
