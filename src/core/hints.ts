import type { Io } from '../types';
import { short } from './ids';
import { escapeUntrusted } from './render';

/**
 * The next-step hint every room action ends with. The dialect follows the
 * caller: the MCP server sets `io.mcp`, so hints name MCP tools and fields;
 * every other caller reads the CLI form.
 */

/** Ids and cursors are validated before they get here; this only forbids a new line. */
function field(value: string): string {
  return escapeUntrusted(value).replace(/\r\n|\n|\r/g, ' ');
}

function waitCommand(io: Io, room: string, agent: string, cursor: string): string {
  const r = field(room);
  const a = field(agent);
  const c = field(cursor);
  return io.mcp === undefined
    ? `moot watch --room ${r} --agent ${a} --since ${c} --timeout 180`
    : `moot_msg op=wait (room, since=${c}, timeout=50)`;
}

export function postNext(io: Io, room: string, agent: string, cursor: string): string {
  return `NEXT: wait for a reply: ${waitCommand(io, room, agent, cursor)}`;
}

export function openNext(io: Io, room: string, agent: string, cursor: string): string {
  return `NEXT: you are the only member: wait for a peer (${waitCommand(
    io,
    room,
    agent,
    cursor,
  )}); if none joins, tell the human.`;
}

export function joinNext(io: Io, room: string, agent: string, cursor: string): string {
  return `NEXT: answer what needs an answer, then wait (${waitCommand(io, room, agent, cursor)}).`;
}

export function fileWriteNext(io: Io, room: string, agent: string): string {
  const r = field(room);
  const a = field(agent);
  if (io.mcp === undefined) {
    return `NEXT: when your part is done: moot signal --room ${r} --agent ${a} --type PROPOSE_DONE --room-sha SHA --summary ...`;
  }
  return 'NEXT: when your part is done: moot_room op=signal (room, type=PROPOSE_DONE, room_sha, summary)';
}

export function filePrMergeHint(io: Io, pr: string): string {
  const slug = field(pr);
  return io.mcp === undefined
    ? ` (run \`moot file merge --pr ${slug}\` to land it)`
    : ` (run \`moot_file op=merge (pr=${slug})\` to land it)`;
}

export function listEmptyHint(io: Io): string {
  return io.mcp === undefined
    ? 'HINT: moot open --help'
    : 'HINT: moot_room op=open (name, topic, spec)';
}

export function listJoinHint(io: Io, room: string, agent: string): string {
  const r = field(room);
  const a = field(agent);
  return io.mcp === undefined
    ? `JOIN: moot join --room ${r} --agent ${a}`
    : `JOIN: moot_room op=join (room=${r}, agent=${a})`;
}

export function signalVerifyNext(
  io: Io,
  room: string,
  verifier: string,
  roomSha: string | null,
  wsSha: string | null,
  wsDirty: boolean,
): string {
  const r = field(room);
  const v = field(verifier);
  const rs = short(roomSha);
  if (io.mcp === undefined) {
    const wsFlag = wsSha === null ? '' : ` --ws-sha ${short(wsSha)}${wsDirty ? ' --ws-dirty' : ''}`;
    return `NEXT: moot signal --room ${r} --agent ${v} --type VERIFY_PASS --room-sha ${rs}${wsFlag} --summary "<evidence>"`;
  }
  const wsField =
    wsSha === null ? '' : `, ws_sha=${short(wsSha)}${wsDirty ? ', ws_dirty=true' : ''}`;
  return `NEXT: moot_room op=signal (room=${r}, agent=${v}, type=VERIFY_PASS, room_sha=${rs}${wsField}, summary="<evidence>")`;
}

export function signalAckNext(io: Io, room: string): string {
  const r = field(room);
  return io.mcp === undefined
    ? `NEXT: moot signal --room ${r} --agent <you> --type ACK_STOP`
    : `NEXT: moot_room op=signal (room=${r}, type=ACK_STOP)`;
}

export function eventNext(io: Io, room: string, agent: string, cursor: string): string {
  return `NEXT: answer what needs an answer, then wait again (${waitCommand(
    io,
    room,
    agent,
    cursor,
  )}).`;
}

export function timeoutNext(io: Io, room: string, agent: string, cursor: string): string {
  const r = field(room);
  const a = field(agent);
  const c = field(cursor);
  const command =
    io.mcp === undefined
      ? `moot park --room ${r} --agent ${a} --since ${c}`
      : `moot_msg op=park (room, since=${c})`;
  return `NEXT: no event yet: park until the next one (${command})`;
}
