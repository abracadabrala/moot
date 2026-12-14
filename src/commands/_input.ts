import { readFile, stat } from 'node:fs/promises';
import { MootError } from '../core/errors';

export interface BoundedReadOptions {
  maxBytes: number;
  errorCode: 'BODY_TOO_LARGE' | 'FILE_TOO_LARGE';
  errorMessage: string;
  notFoundMessage?: string;
}

function isErrno(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === code;
}

export async function readStdinBounded(opts: BoundedReadOptions): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.from(chunk);
    total += buf.length;
    if (total > opts.maxBytes) {
      throw new MootError(opts.errorCode, opts.errorMessage);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function readFileBounded(file: string, opts: BoundedReadOptions): Promise<Buffer> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(file);
  } catch (err) {
    if (isErrno(err, 'ENOENT') || isErrno(err, 'ENOTDIR') || isErrno(err, 'EACCES')) {
      throw new MootError('FILE_NOT_FOUND', opts.notFoundMessage ?? `cannot read ${file}`);
    }
    throw err;
  }
  if (info.isDirectory()) {
    throw new MootError('FILE_NOT_FOUND', opts.notFoundMessage ?? `cannot read ${file}`);
  }
  if (info.size > opts.maxBytes) {
    throw new MootError(opts.errorCode, opts.errorMessage);
  }
  let buf: Buffer;
  try {
    buf = await readFile(file);
  } catch (err) {
    if (isErrno(err, 'ENOENT') || isErrno(err, 'EISDIR')) {
      throw new MootError('FILE_NOT_FOUND', opts.notFoundMessage ?? `cannot read ${file}`);
    }
    throw err;
  }
  if (buf.length > opts.maxBytes) {
    throw new MootError(opts.errorCode, opts.errorMessage);
  }
  return buf;
}
