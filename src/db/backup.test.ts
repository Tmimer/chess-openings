/** Backups of any size (E2E_BUGS.md P0-1). */
import { beforeEach, describe, expect, it } from 'vitest';
import { createEmptyPersonalBook, indexGamesBatch } from '../core/personalBookEngine';
import { compilePgnToRepertoire } from '../core/pgnCompiler';
import type { PersonalBook } from '../core/types';
import { backupParts, createBackup, restoreBackup } from './backup';
import { db, savePersonalBook, saveRepertoire } from './dexie';

const rep = compilePgnToRepertoire('1. e4 { "קו" 🔥 \\ } e5 *', 'R "1"', 'w', { id: 'r' });

function bookWith(positions: number): PersonalBook {
  const book = createEmptyPersonalBook({ username: 'Hero', platform: 'lichess', color: 'w' });
  indexGamesBatch(['[White "Hero"]\n[Black "X"]\n[Result "1-0"]\n\n1. e4 e5 1-0'], book);
  const node = Object.values(book.nodes)[0]!;
  for (let i = 0; i < positions; i += 1) book.nodes[`${node.fen}${i}` as typeof node.fen] = node;
  return book;
}

beforeEach(async () => {
  await Promise.all([db.repertoires.clear(), db.personalBooks.clear(), db.deletedRepertoires.clear()]);
});

describe('backup', () => {
  it('comes in small pieces that form the same JSON', () => {
    const now = new Date(5);
    for (const books of [[], [bookWith(0)], [bookWith(1_998), bookWith(4_500)]]) {
      const parts = [...backupParts([rep, { ...rep, id: 'r2' }], books, now)];
      expect(JSON.parse(parts.join(''))).toEqual(
        JSON.parse(
          JSON.stringify({
            version: 1, exportedAt: now.toISOString(), syncedAt: 5, repertoires: [rep, { ...rep, id: 'r2' }],
            ...(books.length > 0 ? { personalBooks: books } : {}),
          }),
        ),
      );
    }
    const big = [...backupParts([], [bookWith(20_000)], now)];
    const total = big.join('').length;
    expect(Math.max(...big.map((p) => p.length))).toBeLessThan(total / 5);
  });

  it('goes to a file and back, game histories included', async () => {
    await saveRepertoire(rep);
    const book = bookWith(10);
    await savePersonalBook(book);
    const file = await createBackup();
    expect(file.type).toBe('application/json');

    await Promise.all([db.repertoires.clear(), db.personalBooks.clear()]);
    expect(await restoreBackup(file)).toEqual(['r']);
    expect((await db.repertoires.get('r'))!.nodes[rep.rootFen]!.edges[0]!.comment).toBe('"קו" 🔥 \\');
    expect(await db.personalBooks.get(book.id)).toEqual(book);
  });

  it('reports a file that is no backup, and changes nothing', async () => {
    await saveRepertoire(rep);
    await expect(restoreBackup(new Blob(['not json']))).rejects.toThrow(/Invalid backup JSON/);
    expect(await db.repertoires.count()).toBe(1);
  });
});
