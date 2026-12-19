import type { NormalizedFen, Repertoire, RepertoireEdge } from '../../core/types';

export const SHOW_LEGAL_HINTS_STORAGE_KEY = 'venomrep:showLegalMoveHints';

export function readShowLegalMoveHints(): boolean {
  try {
    return globalThis.localStorage?.getItem(SHOW_LEGAL_HINTS_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function writeShowLegalMoveHints(enabled: boolean): void {
  try {
    globalThis.localStorage?.setItem(SHOW_LEGAL_HINTS_STORAGE_KEY, enabled ? 'true' : 'false');
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

export interface NagBadgeMeta {
  symbol: string;
  label: string;
  tone: 'good' | 'warn' | 'bad' | 'info';
}

export const NAG_BADGE_MAP: Readonly<Record<number, NagBadgeMeta>> = {
  1: { symbol: '!', label: 'Good move', tone: 'good' },
  2: { symbol: '?', label: 'Mistake', tone: 'bad' },
  3: { symbol: '!!', label: 'Brilliant move', tone: 'good' },
  4: { symbol: '??', label: 'Blunder', tone: 'bad' },
  5: { symbol: '!?', label: 'Interesting move', tone: 'warn' },
  6: { symbol: '?!', label: 'Dubious move', tone: 'warn' },
  7: { symbol: '□', label: 'Only move', tone: 'info' },
  10: { symbol: '=', label: 'Equal position', tone: 'info' },
  13: { symbol: '∞', label: 'Unclear position', tone: 'warn' },
  14: { symbol: '⩲', label: 'White is slightly better', tone: 'good' },
  15: { symbol: '⩱', label: 'Black is slightly better', tone: 'info' },
  16: { symbol: '±', label: 'White is clearly better', tone: 'good' },
  17: { symbol: '∓', label: 'Black is clearly better', tone: 'info' },
  18: { symbol: '+−', label: 'White is winning', tone: 'good' },
  19: { symbol: '−+', label: 'Black is winning', tone: 'bad' },
  36: { symbol: '↑', label: 'With the initiative', tone: 'good' },
  40: { symbol: '→', label: 'With the attack', tone: 'good' },
  132: { symbol: '⇆', label: 'With counterplay', tone: 'warn' },
};

export function formatNagBadges(nags: readonly number[] | undefined): NagBadgeMeta[] {
  if (!nags || nags.length === 0) return [];
  const seen = new Set<number>();
  const badges: NagBadgeMeta[] = [];
  for (const n of nags) {
    if (seen.has(n)) continue;
    seen.add(n);
    const meta = NAG_BADGE_MAP[n];
    if (meta) badges.push(meta);
  }
  return badges;
}

/**
 * Resolve the repertoire edge whose comment, NAGs, and [%cal]/[%csl] annotations
 * should be displayed while exploring `displayFen` in Sandbox / Tree preview mode.
 */
export function findSandboxAnnotationEdge(
  repertoire: Repertoire,
  displayFen: NormalizedFen,
  prevFen?: NormalizedFen,
  lastMoveUci?: string,
): RepertoireEdge | undefined {
  // 1. Exact edge just stepped along in Sandbox
  if (prevFen && lastMoveUci) {
    const exact = repertoire.nodes[prevFen]?.edges.find((e) => e.uci === lastMoveUci);
    if (exact) return exact;
  }

  // 2. Incoming repertoire edge that reaches `displayFen` (prefer one that has annotations or comments)
  let fallbackIncoming: RepertoireEdge | undefined;
  for (const node of Object.values(repertoire.nodes)) {
    for (const edge of node.edges) {
      if (edge.nextFen !== displayFen) continue;
      const hasVisuals =
        edge.annotations.arrows.length > 0 ||
        edge.annotations.circles.length > 0 ||
        Boolean(edge.comment) ||
        edge.nags.length > 0;
      if (hasVisuals) return edge;
      if (!fallbackIncoming) fallbackIncoming = edge;
    }
  }
  if (fallbackIncoming) return fallbackIncoming;

  // 3. If at root (no incoming edge), check primary outgoing edge annotations
  if (displayFen === repertoire.rootFen) {
    return repertoire.nodes[displayFen]?.edges[0];
  }
  return undefined;
}
