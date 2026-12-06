import { describe, expect, it } from 'vitest';
import type { Repertoire } from '../../core/types';
import { NEW_REPERTOIRE_TARGET, resolveInjectTarget } from './injectTarget';

function rep(id: string, color: 'w' | 'b'): Repertoire {
  return { id, name: id, color, rootFen: 'start' as Repertoire['rootFen'], nodes: {}, updatedAt: 0 };
}

describe('resolveInjectTarget', () => {
  const whiteA = rep('white-a', 'w');
  const whiteB = rep('white-b', 'w');
  const black = rep('black', 'b');

  it('defaults to the active repertoire when its color matches', () => {
    expect(resolveInjectTarget('w', whiteB, [whiteA, whiteB, black], null).targetId).toBe('white-b');
  });

  it('never targets the active repertoire when its color differs', () => {
    const res = resolveInjectTarget('w', black, [black, whiteA, whiteB], null);
    expect(res.targetId).toBe('white-a');
    expect(res.matching.map((r) => r.id)).toEqual(['white-a', 'white-b']);
  });

  it('prefers the matching repertoire that already contains the task positions', () => {
    const kid = rep('kid', 'b');
    const najdorf = rep('najdorf', 'b');
    najdorf.nodes = { 'after-e4': { fen: 'after-e4', turn: 'b', edges: [] } } as unknown as Repertoire['nodes'];
    const res = resolveInjectTarget('b', whiteA, [whiteA, kid, najdorf], null, ['after-e4' as Repertoire['rootFen']]);
    expect(res.targetId).toBe('najdorf');
  });

  it('falls back to a new repertoire when nothing matches', () => {
    expect(resolveInjectTarget('w', black, [black], null).targetId).toBe(NEW_REPERTOIRE_TARGET);
  });

  it('honors a valid explicit choice and ignores a stale or wrong-color one', () => {
    expect(resolveInjectTarget('w', whiteA, [whiteA, whiteB, black], 'white-b').targetId).toBe('white-b');
    expect(resolveInjectTarget('w', whiteA, [whiteA, whiteB, black], 'black').targetId).toBe('white-a');
    expect(resolveInjectTarget('w', whiteA, [whiteA], NEW_REPERTOIRE_TARGET).targetId).toBe(NEW_REPERTOIRE_TARGET);
  });
});
