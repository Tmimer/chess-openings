import type { Color, NormalizedFen, Repertoire } from '../../core/types';

/** Inject-target choice meaning "create a new repertoire of the task color". */
export const NEW_REPERTOIRE_TARGET = '__new__';

/**
 * Resolve where 1-Click Inject writes for tasks scanned from a `taskColor` PersonalBook:
 * an explicit valid choice, else the active repertoire if its color matches, else the
 * matching-color repertoire that already contains the most task positions (`taskFens`; ties
 * keep list order), else a new repertoire. Never a repertoire of the other color.
 */
export function resolveInjectTarget(
  taskColor: Color,
  activeRepertoire: Repertoire,
  repertoires: Repertoire[],
  choice: string | null,
  taskFens: readonly NormalizedFen[] = [],
): { matching: Repertoire[]; targetId: string } {
  const all = repertoires.some((r) => r.id === activeRepertoire.id)
    ? repertoires
    : [activeRepertoire, ...repertoires];
  const matching = all.filter((r) => r.color === taskColor);
  if (choice === NEW_REPERTOIRE_TARGET) return { matching, targetId: NEW_REPERTOIRE_TARGET };
  if (choice && matching.some((r) => r.id === choice)) return { matching, targetId: choice };
  if (activeRepertoire.color === taskColor) return { matching, targetId: activeRepertoire.id };
  let best: Repertoire | undefined;
  let bestHits = -1;
  for (const rep of matching) {
    const hits = taskFens.filter((fen) => rep.nodes[fen] !== undefined).length;
    if (hits > bestHits) {
      best = rep;
      bestHits = hits;
    }
  }
  return { matching, targetId: best?.id ?? NEW_REPERTOIRE_TARGET };
}

/** Default name for a repertoire created by 1-Click Inject. */
export function newInjectRepertoireName(color: Color): string {
  return `My ${color === 'w' ? 'White' : 'Black'} Venom Upgrades`;
}
