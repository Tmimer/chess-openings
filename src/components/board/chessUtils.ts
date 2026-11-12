/**
 * Pure chess helpers for the board / drill UI (no React, no DOM).
 * FENs passed in may be 4-field normalized FENs or full 6-field FENs.
 */
import { Chess } from 'chess.js';
import type { Color, MoveDiffResult } from '../../core/types';

/** Pad a 4-field FEN to the 6 fields chess.js expects; full FENs pass through. */
export function toFullFen(fen: string): string {
  const fields = fen.trim().split(/\s+/);
  return fields.length >= 6 ? fields.slice(0, 6).join(' ') : `${fields.slice(0, 4).join(' ')} 0 1`;
}

/** Side to move according to a FEN. */
export function turnOf(fen: string): Color {
  return fen.trim().split(/\s+/)[1] === 'b' ? 'b' : 'w';
}

/** Legal destinations for the side to move, as chessground `dests`. */
export function legalDests(fen: string): Map<string, string[]> {
  const dests = new Map<string, string[]>();
  try {
    for (const m of new Chess(toFullFen(fen)).moves({ verbose: true })) {
      const list = dests.get(m.from);
      if (list) {
        if (!list.includes(m.to)) list.push(m.to);
      } else dests.set(m.from, [m.to]);
    }
  } catch {
    /* invalid FEN: no moves */
  }
  return dests;
}

/** Restrict `dests` to a single UCI move (used to force the user to play the book move). */
export function destsForUci(uci: string): Map<string, string[]> {
  return new Map([[uci.slice(0, 2), [uci.slice(2, 4)]]]);
}

/** True when moving orig->dest from `fen` is a pawn promotion. */
export function isPromotionMove(fen: string, orig: string, dest: string): boolean {
  try {
    return new Chess(toFullFen(fen))
      .moves({ verbose: true })
      .some((m) => m.from === orig && m.to === dest && m.promotion !== undefined);
  } catch {
    return false;
  }
}

export function inCheck(fen: string): boolean {
  try {
    return new Chess(toFullFen(fen)).inCheck();
  } catch {
    return false;
  }
}

/** Play a UCI move; returns the resulting full FEN, or `null` if illegal. */
export function applyUci(fen: string, uci: string): string | null {
  try {
    const chess = new Chess(toFullFen(fen));
    chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci.slice(4, 5) || undefined });
    return chess.fen();
  } catch {
    return null;
  }
}

/** SAN for a UCI move from `fen`, or the UCI itself if it cannot be resolved. */
export function uciToSan(fen: string, uci: string): string {
  try {
    const m = new Chess(toFullFen(fen)).move({
      from: uci.slice(0, 2),
      to: uci.slice(2, 4),
      promotion: uci.slice(4, 5) || undefined,
    });
    return m.san;
  } catch {
    return uci;
  }
}

/**
 * Convert a UCI principal variation to SAN tokens with move numbers, starting from `fen`.
 * Stops (keeping raw UCI for the remainder) at the first move that is illegal.
 */
export function pvToSan(fen: string, pv: readonly string[]): string[] {
  const out: string[] = [];
  let chess: Chess;
  try {
    chess = new Chess(toFullFen(fen));
  } catch {
    return [...pv];
  }
  let broken = false;
  for (const uci of pv) {
    if (broken) {
      out.push(uci);
      continue;
    }
    const num = chess.moveNumber();
    const white = chess.turn() === 'w';
    try {
      const m = chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci.slice(4, 5) || undefined });
      if (white) out.push(`${num}.`);
      else if (out.length === 0) out.push(`${num}...`);
      out.push(m.san);
    } catch {
      broken = true;
      out.push(uci);
    }
  }
  return out;
}

/** Evaluation in centipawns -> "+0.35" / "-1.20" (pawns). Mate-like values are clamped to ±99.9. */
export function formatCp(cp: number): string {
  const pawns = Math.max(-99.9, Math.min(99.9, cp / 100));
  return `${pawns >= 0 ? '+' : '−'}${Math.abs(pawns).toFixed(2)}`;
}

export type SquareDiffStatus = MoveDiffResult['squareDiffs'][number]['status'];
