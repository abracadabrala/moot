import type { Io } from '../types';
import { escapeUntrusted } from './render';

/**
 * The next-step hint every room action ends with. The dialect follows the
 * caller: the MCP server sets `io.mcp`, so `wait` names `moot_msg op=wait`;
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
