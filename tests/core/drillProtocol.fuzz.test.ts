/** Random drill sessions compared with a small model of the protocol (CONTRACTS.md 2.5). */
import { describe, expect, it } from 'vitest';
import { gradeAttempt, isSessionComplete } from '../../src/core/drillEngine';
import type { SessionWeakQueue } from '../../src/core/drillEngine';
import { compilePgnToRepertoire } from '../../src/core/pgnCompiler';
import type { RepertoireNode } from '../../src/core/types';
import { commitStudyMerge } from '../../src/core/studyImport';
import { options, repertoire, reviewed, study } from './studyImport/helpers';

function random(seed: number) {
  let s = seed;
  return () => (s = (s * 48_271) % 2_147_483_647) / 2_147_483_647;
}

describe('random drill sessions', () => {
  it('every position leaves the weak queue exactly when the protocol says so', () => {
    const rep = compilePgnToRepertoire('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O *', 'Ruy', 'w', { id: 'r' });
    for (let seed = 1; seed <= 150; seed += 1) {
      const rand = random(seed);
      const nodes = new Map<string, RepertoireNode>(
        Object.values(rep.nodes).filter((n) => n.card).map((n) => [n.fen, n]),
      );
      const fens = [...nodes.keys()];
      const model = new Map<string, { needs: number; streak: number }>();
      let queue: SessionWeakQueue = [];
      let clock = Date.parse('2026-01-01');

      const attempt = (fen: string, attemptNumber: 1 | 2, right: boolean) => {
        const node = nodes.get(fen)!;
        const frozen = JSON.stringify([node, queue]);
        const before = queue;
        const out = gradeAttempt({
          node, attemptNumber, playedUci: right ? node.edges[0]!.uci : rand() < 0.5 ? null : 'a2a3',
          elapsedMs: Math.floor(rand() * 5_000), sessionWeakQueue: queue, now: new Date((clock += 60_000)),
        });
        expect(JSON.stringify([node, before])).toBe(frozen); // inputs are never changed
        if (out.card) nodes.set(fen, { ...node, card: out.card });
        queue = out.sessionWeakQueue;
        return out;
      };

      for (let step = 0; step < 40; step += 1) {
        const fen = fens[Math.floor(rand() * fens.length)]!;
        const weak = model.get(fen);
        if (rand() < 0.5) {
          const before = nodes.get(fen)!;
          const out = attempt(fen, 1, true);
          expect(out.status).toBe('cold-pass');
          // A re-drill is not a review: the schedule stays as it is.
          if (weak) {
            expect(out.fsrsRatingApplied).toBeUndefined();
            expect({ ...out.card, consecutiveColdHits: 0 }).toEqual({ ...before.card, consecutiveColdHits: 0 });
          } else expect([3, 4]).toContain(out.fsrsRatingApplied);
          if (weak && ++weak.streak >= weak.needs) model.delete(fen);
        } else {
          const first = attempt(fen, 1, false);
          expect(first).toMatchObject({ status: 'second-chance-hint', advanceBoard: false });
          expect(first.card).toBeUndefined();
          if (weak) weak.streak = 0;
          if (rand() < 0.1) continue; // walked away before the second try
          const right = rand() < 0.5;
          const second = attempt(fen, 2, right);
          expect(second.fsrsRatingApplied).toBe(1); // Again, also when the second try was right
          expect(second.mustPlayBookMove).toBe(!right);
          expect(second.advanceBoard).toBe(right);
          model.set(fen, { needs: Math.max(weak?.needs ?? 0, right ? 1 : 2), streak: 0 });
        }
        expect(new Set(queue.map((e) => e.nodeFen))).toEqual(new Set(model.keys()));
        expect(isSessionComplete(queue)).toBe(model.size === 0);
      }
    }
  });
});

describe('importing a study again', () => {
  it.each(['ask', 'keep_existing', 'overwrite_with_study', 'keep_both_as_sideline'] as const)(
    'leaves every reviewed card exactly as it is (%s)',
    (conflictStrategy) => {
      const mine = reviewed(repertoire('1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 *', 'white'));
      const incoming = study('1. e4 e5 2. Nf3 { best } Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O', '1. Nf3 Nc6 2. e4 e5 3. Bb5 Nf6');
      let current = mine;
      for (let round = 0; round < 3; round += 1) {
        current = commitStudyMerge(current, incoming, options('white', { conflictStrategy })).repertoire;
        for (const node of Object.values(mine.nodes)) {
          if (node.card && current.nodes[node.fen]) expect(current.nodes[node.fen]!.card).toEqual(node.card);
        }
      }
      expect(current.nodes[mine.rootFen]!.card).toEqual(mine.nodes[mine.rootFen]!.card);
    },
  );
});
