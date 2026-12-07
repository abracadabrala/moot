import { MootError } from './core/errors';

export interface ParsedArgs {
  opts: Record<string, string | true>;
  positional: string[];
}

function usage(message: string): never {
  throw new MootError('USAGE', message);
}

function isBoolWord(value: string): boolean {
  return value === 'true' || value === 'false';
}

/**
 * `--k v`, `--k=v`, `--flag`, `--no-flag`, `--` ends option parsing.
 *
 * An option that is not listed in `booleans` takes a value; one that is listed
 * does not, except for a bare `true` / `false` word right after it (so
 * `--reply false` works whether or not the caller declared `reply` a flag).
 * `--no-x` for an undeclared `x`, a value option without a value, and any
 * single-dash token are usage errors. `assertKnownOpts` catches the rest: a
 * value option nobody reads.
 */
export function parseArgs(argv: string[], booleans: string[] = []): ParsedArgs {
  const flags = new Set(booleans);
  const opts: Record<string, string | true> = {};
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }

    if (arg === '-' || !arg.startsWith('-')) {
      positional.push(arg);
      continue;
    }

    if (!arg.startsWith('--')) usage(`unknown option ${arg}`);

    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    if (name === '') usage(`unknown option ${arg}`);

    if (name.startsWith('no-')) {
      const target = name.slice(3);
      if (!flags.has(target)) usage(`unknown option --${name}`);
      if (inline !== undefined) usage(`option --${name} does not take a value`);
      opts[target] = 'false';
      continue;
    }

    if (flags.has(name)) {
      if (inline !== undefined) {
        if (!isBoolWord(inline)) usage(`option --${name} expects true or false`);
        opts[name] = inline;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && isBoolWord(next)) {
        opts[name] = next;
        i += 1;
        continue;
      }
      opts[name] = true;
      continue;
    }

    if (inline !== undefined) {
      opts[name] = inline;
      continue;
    }

    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) usage(`option --${name} requires a value`);
    opts[name] = next;
    i += 1;
  }

  return { opts, positional };
}

/** Rejects options the caller never declared, so a typo cannot pass silently. */
export function assertKnownOpts(p: ParsedArgs, known: string[]): void {
  const allowed = new Set(known);
  for (const key of Object.keys(p.opts).sort()) {
    if (!allowed.has(key)) usage(`unknown option --${key}`);
  }
}

/**
 * Every command rejects the positional arguments it does not take. A stray
 * word is a usage error, never silently dropped: `--summary summary.md written.`
 * must not record `summary.md` and pretend the rest was sent.
 *
 * `allowed` is the number of positionals the command defines (room id for
 * `inspect`/`abort`); `hint` names the command's own text-input flag.
 */
export function rejectUnexpectedPositional(
  p: ParsedArgs,
  opts: { allowed?: number; hint?: string } = {},
): void {
  const unexpected = p.positional[opts.allowed ?? 0];
  if (unexpected === undefined) return;
  // Keep the ERR line single even when the argument contains a line break.
  const shown = unexpected.replace(/\r\n|\n|\r/g, ' ');
  const detail = opts.hint === undefined ? '' : ` (${opts.hint})`;
  throw new MootError('USAGE', `unexpected argument: ${shown}${detail}`);
}

export function optString(p: ParsedArgs, key: string): string | undefined {
  const value = p.opts[key];
  return typeof value === 'string' ? value : undefined;
}

export function optBool(p: ParsedArgs, key: string, fallback = false): boolean {
  const value = p.opts[key];
  if (value === undefined) return fallback;
  if (value === true) return true;
  if (value === 'true') return true;
  if (value === 'false') return false;
  usage(`option --${key} expects true or false`);
}

export function optInt(p: ParsedArgs, key: string): number | undefined {
  const value = p.opts[key];
  if (value === undefined) return undefined;
  if (value === true || !/^-?\d+$/.test(value)) usage(`option --${key} expects an integer`);
  return Number.parseInt(value, 10);
}
