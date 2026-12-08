import os from 'node:os';
import path from 'node:path';

/**
 * Paths only. Nothing here validates a room id: callers run `assertRoomId`
 * (core/room.ts) before they build a path from an id, which is the guard that
 * keeps deletions inside `<home>/rooms/`.
 */
export function mootHome(): string {
  const configured = process.env.MOOT_HOME;
  if (configured !== undefined && configured.trim() !== '') return path.resolve(configured);
  return path.join(os.homedir(), '.moot');
}

export function registryPath(): string {
  return path.join(mootHome(), 'registry.json');
}

export function registryLockPath(): string {
  return path.join(mootHome(), '.registry.lock');
}

export function roomsDir(): string {
  return path.join(mootHome(), 'rooms');
}

export function roomDir(id: string): string {
  return path.join(roomsDir(), id);
}

export function roomGitDir(id: string): string {
  return path.join(roomDir(id), 'moot.git');
}

export function metaPath(id: string): string {
  return path.join(roomDir(id), 'meta.json');
}

export function roomLockPath(id: string): string {
  return path.join(roomDir(id), '.lock');
}

export function leasePath(id: string, agent: string): string {
  return path.join(roomDir(id), 'leases', `${agent}.alive`);
}

export function sessionPath(id: string, agent: string): string {
  return path.join(roomDir(id), 'leases', `${agent}.session`);
}

export function seenPath(id: string, agent: string): string {
  return path.join(roomDir(id), 'seen', agent);
}

export function waitStreakPath(id: string, agent: string): string {
  return path.join(roomDir(id), 'seen', `${agent}.wait`);
}

export function notifyStampPath(id: string, agent: string): string {
  return path.join(roomDir(id), 'notify', agent);
}

export function historyPath(): string {
  return path.join(mootHome(), 'history.log');
}
