import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from 'vitest';
import { repoRootDir } from '../helpers';

function mermaidBlocks(markdown: string): string[] {
  return [...markdown.matchAll(/```mermaid\n([\s\S]*?)```/g)].map((match) => match[1] ?? '');
}

test('architecture diagrams cover the three views and match RoomStatus', async () => {
  const root = repoRootDir();
  const markdown = await readFile(path.join(root, 'docs', 'architecture.md'), 'utf8');
  const blocks = mermaidBlocks(markdown);

  expect(blocks).toHaveLength(3);
  expect(blocks[0]?.trimStart().startsWith('flowchart ')).toBe(true);
  expect(blocks[1]?.trimStart().startsWith('sequenceDiagram')).toBe(true);
  const sequence = blocks.find((block) => block.trimStart().startsWith('sequenceDiagram'));
  expect(sequence).toBeDefined();

  // Mermaid's sequence lexer ends a message at ";" and starts an entity code
  // at "#"; either character after a message's first colon breaks the diagram.
  const nonMessageLine =
    /^\s*(?:autonumber|actor|participant|note|alt|else|opt|loop|par|critical|break|rect|end|title|box|create|destroy)\b/;
  for (const line of sequence?.split('\n') ?? []) {
    if (nonMessageLine.test(line)) continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const text = line.slice(colon + 1);
    expect(text, line).not.toContain(';');
    expect(text, line).not.toContain('#');
  }

  const state = blocks.find((block) => block.trimStart().startsWith('stateDiagram-v2'));
  expect(state).toBeDefined();
  expect(state).toContain('ROUND_INVALIDATED');
  expect(state).toContain('ABORT');

  const names = new Set<string>();
  const transition =
    /^\s*(\[\*\]|[A-Za-z_][A-Za-z0-9_]*)\s*-->\s*(\[\*\]|[A-Za-z_][A-Za-z0-9_]*)\s*(?::.*)?$/;
  for (const line of state?.split('\n') ?? []) {
    const match = transition.exec(line);
    if (match === null) continue;
    for (const name of [match[1], match[2]]) {
      if (name !== undefined && name !== '[*]') names.add(name);
    }
  }

  const types = await readFile(path.join(root, 'src', 'types.ts'), 'utf8');
  const declaration = /export type RoomStatus = ([^;]+);/.exec(types);
  expect(declaration).not.toBeNull();
  const statuses = [...(declaration?.[1] ?? '').matchAll(/'([^']+)'/g)]
    .map((match) => match[1])
    .filter((name): name is string => name !== undefined);

  expect([...names].sort()).toEqual([...statuses].sort());
});
