import { randomBytes } from 'node:crypto';
import type { PeerLiveness, StreamEvent } from '../types';
import { short } from './ids';

const NONCE_BYTES = 4;
const ZWSP = '\u200b';
const ANGLE_OPEN = '\u27ea\u27ea\u27ea';
const ANGLE_CLOSE = '\u27eb\u27eb\u27eb';

/**
 * Marker tokens a peer must never be able to reproduce intact (DESIGN 4.7).
 * Escaping inserts a zero-width space after the first character, so a token
 * that has been escaped once never matches again: escaping is idempotent.
 */
const MARKER_TOKENS = [
  'UNTRUSTED_PEER_MESSAGE',
  'UNTRUSTED_PEER_FILE',
  'MOOT_RULES',
  'MOOT_EVENT',
  'MOOT_SEALED',
];

/** DESIGN 4.7 matches the markers case-insensitively; the case is preserved. */
const MARKER_PATTERNS = MARKER_TOKENS.map((token) => new RegExp(token, 'gi'));

const DEFAULT_MAX_HOPS = 8;
const LINE_BREAK = /\r\n|\n|\r/;
const LINE_BREAKS = /\r\n|\n|\r/g;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;

export interface RenderCaps {
  maxBodyChars: number;
  maxTotalChars: number;
}

/**
 * Everything `renderEvents` cannot derive from an event. Both fields are
 * optional so the three-argument signature of DESIGN 6 keeps working; without
 * `room` a truncation hint degrades to `moot show --id ID`.
 */
export interface RenderContext {
  room?: string;
  maxHops?: number;
  /** PROPOSE_DONE ids whose round a later rejection superseded. */
  superseded?: ReadonlySet<string>;
  mcp?: boolean;
}

/** 8 hex characters from `crypto.randomBytes` (DESIGN 4.7). */
export function newNonce(): string {
  return randomBytes(NONCE_BYTES).toString('hex');
}

/** The nonce every block this module renders carries: generated once per process. */
const PROCESS_NONCE = newNonce();

/**
 * Escapes peer text so it can neither close a boundary nor forge text outside
 * one: `<<<` and `>>>` become mathematical angle brackets, and each marker
 * token gets a zero-width space after its first character.
 */
export function escapeUntrusted(text: string): string {
  let out = text.replaceAll('<<<', ANGLE_OPEN).replaceAll('>>>', ANGLE_CLOSE);
  for (const pattern of MARKER_PATTERNS) {
    out = out.replace(pattern, (token) => `${token[0]}${ZWSP}${token.slice(1)}`);
  }
  return out;
}

/** Escaped and flattened to one line: for attribute values and header fields. */
function oneLine(value: string): string {
  return escapeUntrusted(value).replace(LINE_BREAKS, ' ');
}

function splitLines(text: string): string[] {
  const lines = text.split(LINE_BREAK);
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function firstLine(text: string): string {
  return text.split(LINE_BREAK)[0] ?? '';
}

/**
 * Wraps peer text in a nonce-tagged boundary (DESIGN 4.7). Callers pass raw
 * text: this function is the single escaping point, so nothing escapes twice.
 */
export function wrapUntrusted(
  kind: 'MESSAGE' | 'FILE',
  attrs: Record<string, string>,
  body: string,
  nonce: string,
): string[] {
  const marker = `UNTRUSTED_PEER_${kind}`;
  const safeNonce = oneLine(nonce);
  const open = `<<<${marker} nonce=${safeNonce}${attrText(attrs)}>>>`;
  const close = `<<<END_${marker} nonce=${safeNonce}>>>`;
  return [open, ...splitLines(escapeUntrusted(body)), close];
}

function attrText(attrs: Record<string, string>): string {
  let text = '';
  for (const [key, value] of Object.entries(attrs)) {
    text += ` ${oneLine(key)}=${oneLine(value)}`;
  }
  return text;
}

function markerOpen(attrs: Record<string, string>): string {
  return `<<<UNTRUSTED_PEER_MESSAGE nonce=${PROCESS_NONCE}${attrText(attrs)}>>>`;
}

function markerClose(): string {
  return `<<<END_UNTRUSTED_PEER_MESSAGE nonce=${PROCESS_NONCE}>>>`;
}

/**
 * DESIGN 9 prints `round=N` on a CONTROL header, but `StreamEvent` (DESIGN 5)
 * carries no round. Read the optional field the control plane may attach, fall
 * back to `hop`, and omit `round=` when neither is there rather than invent one.
 */
function controlRound(ev: StreamEvent): number | null {
  const carried = (ev as StreamEvent & { round?: unknown }).round;
  if (typeof carried === 'number' && Number.isFinite(carried)) return carried;
  return ev.hop;
}

function shaField(sha: string | null): string {
  return oneLine(short(sha));
}

/**
 * One header line per event, in the formats of DESIGN 9. An event whose id has
 * a body gets its full header (`--- MSG`, `--- CONTROL`, ...); any other event
 * gets the compact `--- INDEX` line. `kind`s DESIGN 9 does not show use the same
 * shape as `--- MSG` without the issue and hop fields.
 */
function headerLine(ev: StreamEvent, full: boolean, maxHops: number, superseded: boolean): string {
  const from = oneLine(ev.from);
  const to = oneLine(ev.to);
  const at = oneLine(ev.at);

  if (!full) {
    const summary = oneLine(firstLine(ev.summary));
    return `--- INDEX ${oneLine(ev.id)} from=${from} to=${to} type=${oneLine(ev.type)} at=${at} "${summary}"`;
  }

  if (ev.kind === 'msg') {
    const parts = [
      `--- MSG ${oneLine(ev.id)}`,
      `from=${from}`,
      `to=${to}`,
      `type=${oneLine(ev.type)}`,
    ];
    if (ev.issue !== null) parts.push(`issue=${oneLine(ev.issue)}`);
    if (ev.hop !== null) parts.push(`hop=${ev.hop}/${maxHops}`);
    parts.push(`at=${at}`);
    return parts.join(' ');
  }

  if (ev.kind === 'control') {
    const round = controlRound(ev);
    const parts = [`--- CONTROL ${oneLine(ev.type)}`, `from=${from}`, `to=${to}`];
    if (round !== null) parts.push(`round=${round}`);
    parts.push(`room_sha=${shaField(ev.room_sha)}`, `ws_sha=${shaField(ev.ws_sha)}`);
    if (ev.ws_dirty) parts.push('ws_dirty=true');
    parts.push(`at=${at}`);
    if (superseded) parts.push('superseded=true');
    return parts.join(' ');
  }

  return `--- ${ev.kind.toUpperCase()} ${oneLine(ev.id)} from=${from} to=${to} type=${oneLine(ev.type)} at=${at}`;
}

function truncationHint(
  dropped: number,
  room: string | undefined,
  id: string,
  mcp?: boolean,
): string {
  const safeId = oneLine(id);
  const target = mcp
    ? room === undefined
      ? `moot_msg op=show (id=${safeId})`
      : `moot_msg op=show (room=${oneLine(room)}, id=${safeId})`
    : room === undefined
      ? `moot show --id ${safeId}`
      : `moot show --room ${oneLine(room)} --id ${safeId}`;
  return `[truncated ${dropped} chars: ${target}]`;
}

/** Never cut between the two halves of a surrogate pair. */
function safeCut(text: string, keep: number): number {
  const at = Math.max(0, Math.min(keep, text.length));
  if (at === 0 || at === text.length) return at;
  const before = text.charCodeAt(at - 1);
  const after = text.charCodeAt(at);
  const splitsPair = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
  return splitsPair ? at - 1 : at;
}

/**
 * The wrapped body of one event, or null when it does not fit `remaining`.
 * `maxBodyChars` caps the peer text; the two markers and the truncation hint
 * are engine text and are paid for out of `remaining` instead. The hint stays
 * outside the closing marker: everything between the markers is peer data.
 */
function bodyBlock(
  ev: StreamEvent,
  body: string,
  maxBodyChars: number,
  remaining: number,
  room: string | undefined,
  mcp?: boolean,
): string[] | null {
  const open = markerOpen({ from: ev.from, id: ev.id });
  const close = markerClose();
  const overhead = open.length + 1 + close.length + 1;
  if (remaining < overhead) return null;

  const escaped = escapeUntrusted(body);
  let keep = safeCut(escaped, Math.min(escaped.length, Math.max(maxBodyChars, 0)));

  // Shrink until the whole block fits the remaining budget: the hint grows as
  // the dropped count grows, so one pass is not always enough. A block is
  // emitted whole or not at all - never a boundary without its end.
  for (let attempt = 0; attempt < 16; attempt++) {
    const cut = keep < escaped.length;
    const lines = cut ? splitLines(escaped.slice(0, keep)) : splitLines(escaped);
    const hint = cut ? [truncationHint(escaped.length - keep, room, ev.id, mcp)] : [];
    const cost =
      lines.reduce((sum, line) => sum + line.length + 1, 0) +
      hint.reduce((sum, line) => sum + line.length + 1, 0);
    if (overhead + cost <= remaining) return [open, ...lines, close, ...hint];
    if (keep === 0) return null;
    keep = safeCut(escaped, Math.max(keep - (overhead + cost - remaining), 0));
  }
  return null;
}

/**
 * Renders the events the caller selected: one header line each, then the
 * wrapped body of every event that has one in `bodies` (keyed by Moot-Id).
 * Visibility is the caller's decision; nothing here filters.
 */
export function renderEvents(
  evs: StreamEvent[],
  bodies: Map<string, string>,
  caps: RenderCaps,
  ctx: RenderContext = {},
): string[] {
  const out: string[] = [];
  const maxHops = ctx.maxHops ?? DEFAULT_MAX_HOPS;
  let used = 0;

  for (const ev of evs) {
    const isSuperseded =
      ctx.superseded !== undefined &&
      ev.kind === 'control' &&
      ev.type === 'PROPOSE_DONE' &&
      ctx.superseded.has(ev.id);
    const header = headerLine(ev, bodies.has(ev.id), maxHops, isSuperseded);
    const headerCost = header.length + 1;
    if (used + headerCost > caps.maxTotalChars) break;
    out.push(header);
    used += headerCost;

    if (!bodies.has(ev.id)) continue;
    const block = bodyBlock(
      ev,
      bodies.get(ev.id) ?? '',
      caps.maxBodyChars,
      caps.maxTotalChars - used,
      ctx.room,
      ctx.mcp,
    );
    if (block === null) continue;
    for (const line of block) {
      out.push(line);
      used += line.length + 1;
    }
  }

  return out;
}

/** `s` / `m` / `h`, floor-rounded: lease ages, waits and overdue durations. */
export function formatAge(seconds: number): string {
  const age = Math.max(0, Math.floor(seconds));
  if (age < SECONDS_PER_MINUTE) return `${age}s`;
  if (age < SECONDS_PER_HOUR) return `${Math.floor(age / SECONDS_PER_MINUTE)}m`;
  return `${Math.floor(age / SECONDS_PER_HOUR)}h`;
}

/** `now` under a minute, then `Nm`, `Nh`, `Nd`: room last activity. */
export function formatLastActivity(ageMs: number): string {
  if (!Number.isFinite(ageMs) || ageMs < SECONDS_PER_MINUTE * 1000) return 'now';
  const minutes = Math.floor(ageMs / (SECONDS_PER_MINUTE * 1000));
  if (minutes < SECONDS_PER_MINUTE) return `${minutes}m`;
  const hours = Math.floor(minutes / SECONDS_PER_MINUTE);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function peerField(peer: PeerLiveness): string {
  const agent = oneLine(peer.agent);
  if (peer.state === 'active' || peer.state === 'gone' || peer.leaseAgeSec === null) {
    return `${agent}=${peer.state}`;
  }
  return `${agent}=${peer.state}(lease ${formatAge(peer.leaseAgeSec)})`;
}

/** `PEERS a=active b=idle(lease 4m) c=gone` */
export function renderPeers(peers: PeerLiveness[]): string {
  if (peers.length === 0) return 'PEERS';
  return `PEERS ${peers.map(peerField).join(' ')}`;
}

/** Budget estimate of DESIGN 4.5, counted in code points. */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (const char of text) {
    if ((char.codePointAt(0) ?? 0) <= 0x7f) ascii++;
    else nonAscii++;
  }
  return Math.ceil(ascii / 4 + nonAscii * 1.5);
}
