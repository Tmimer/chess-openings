/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createEmptyCard, Rating, fsrs } from 'ts-fsrs';
import { compilePgnToRepertoire } from '../../../src/core/pgnCompiler';
import { parseStudyPgn } from '../../../src/core/studyImport';
import { fromFsrsCard } from '../../../src/core/types';
import type { FSRSCardState, NormalizedFen, Repertoire } from '../../../src/core/types';
import type { ParsedMoveNode, Side, StudyImportOptions } from '../../../src/types/contracts';

export const NOW = new Date('2026-12-19T00:00:00.000Z');

export const fixture = (id: string) =>
  readFileSync(resolve(process.cwd(), `tests/fixtures/studies/${id}.pgn`), 'utf8');

/** A study with one chapter per move text. */
export const study = (...chapters: Array<string | { headers?: string; moves: string }>) =>
  parseStudyPgn(
    chapters
      .map((c, i) => {
        const { headers = '', moves } = typeof c === 'string' ? { moves: c } : c;
        return `[Event "S: Ch ${i + 1}"]\n[ChapterName "Ch ${i + 1}"]\n${headers}\n\n${moves} *\n`;
      })
      .join('\n\n'),
    { studyId: 'abcd1234', fetchedAt: NOW.toISOString() },
  );

export const options = (side: Side, over: Partial<StudyImportOptions> = {}): StudyImportOptions => ({
  targetRepertoireId: 'rep',
  repertoireSide: side,
  selectedChapterIndices: Array.from({ length: 64 }, (_, i) => i),
  maxPlyDepth: 0,
  includeCustomStartFens: false,
  stripModelGames: false,
  conflictStrategy: 'ask',
  ...over,
});

export const repertoire = (pgn: string, side: Side): Repertoire =>
  compilePgnToRepertoire(pgn, 'Mine', side === 'white' ? 'w' : 'b', { id: 'rep', now: new Date('2026-01-01T00:00:00Z') });

/** Give every card in the repertoire a distinct review history. */
export function reviewed(rep: Repertoire): Repertoire {
  const scheduler = fsrs();
  const nodes = { ...rep.nodes };
  Object.values(rep.nodes).forEach((node, i) => {
    if (!node.card) return;
    const at = new Date(Date.UTC(2026, 1, 1 + i));
    let card = scheduler.next(createEmptyCard(at), at, Rating.Good).card;
    const later = new Date(at.getTime() + 5 * 86_400_000);
    card = scheduler.next(card, later, i % 2 ? Rating.Again : Rating.Easy).card;
    const state: FSRSCardState = fromFsrsCard(card, { nodeFen: node.fen, repertoireId: rep.id, consecutiveColdHits: i });
    nodes[node.fen] = { ...node, card: state };
  });
  return { ...rep, nodes };
}

export const sans = (rep: Repertoire, fen: string) => rep.nodes[fen as NormalizedFen]?.edges.map((e) => e.san);

export function flatten(roots: ParsedMoveNode[]): ParsedMoveNode[] {
  return roots.flatMap((n) => [n, ...flatten(n.children)]);
}

/** Move tree as nested SAN, e.g. `e4 (d4 d5) e5`. */
export function shape(siblings: ParsedMoveNode[]): string {
  const [main, ...rest] = siblings;
  if (!main) return '';
  const line = (n: ParsedMoveNode) => [n.san, shape(n.children)].filter(Boolean).join(' ');
  return [main.san, ...rest.map((n) => `(${line(n)})`), shape(main.children)].filter(Boolean).join(' ');
}
