import { Chessground } from 'chessground';
import type { Api } from 'chessground/api';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { clsx } from 'clsx';
import type { Color } from '../../core/types';
import { inCheck, toFullFen, turnOf } from './chessUtils';
import { HIGHLIGHT_CLASS, squarePosition } from './shapes';
import type { SquareHighlight } from './shapes';

// Chessground base layout + board theme + piece set. Without these the board renders empty/unstyled.
import 'chessground/assets/chessground.base.css';
import 'chessground/assets/chessground.brown.css';
import 'chessground/assets/chessground.cburnett.css';

export interface ChessgroundBoardProps {
  /** Position to display (4- or 6-field FEN). */
  fen: string;
  /** Colour at the bottom of the board. */
  orientation: Color;
  /**
   * Legal destinations (`from -> [to, ...]`) for the pieces the user may move. Omit for a view-only
   * board. Moves work by drag-and-drop (desktop) AND tap-to-move (tap a piece, then a target).
   */
  dests?: Map<string, string[]>;
  /** Which colour(s) the user may move. Default: the side to move in `fen`. */
  movableColor?: Color | 'both';
  /** `[from, to]` of the last move, highlighted by chessground. */
  lastMove?: [string, string];
  /** Arrows / circles drawn via `drawable.autoShapes`. */
  shapes?: DrawShape[];
  /** Square overlays: pulsing hint + 4-ply diff statuses. */
  highlights?: SquareHighlight[];
  /** Show Chessground legal-move destination dots when selecting a piece. Defaults to `true`. */
  showDests?: boolean;
  /** Zero-Hint Drill Mode: suppresses legal-move dots, hover guides, and destination highlights. */
  zeroHint?: boolean;
  /** Increment to trigger a brief subtle red flash overlay on wrong drill attempts. */
  flashWrongToken?: number;
  /** Piece animation duration in ms (defaults to 140ms for snappy blitz response). */
  animationMs?: number;
  /**
   * Bump to force the board back to `fen` even when `fen` itself did not change
   * (bounce a rejected move back to its origin square).
   */
  resetToken?: number;
  /** Called after the user moves a piece on the board (before the parent accepts it). */
  onMove?: (orig: string, dest: string) => void;
  className?: string;
  /** Rendered on top of the board (e.g. a promotion picker). */
  children?: ReactNode;
}

const colorName = (c: Color) => (c === 'w' ? 'white' : 'black');

/**
 * Chessground wrapped for React.
 *  - desktop drag-and-drop and mobile tap-to-move,
 *  - `touch-action: none` on the wrapper so touches on the board never scroll the page,
 *  - arrows/circles via `drawable.autoShapes`, plus absolutely-positioned square overlays.
 */
export function ChessgroundBoard({
  fen,
  orientation,
  dests,
  movableColor,
  lastMove,
  shapes,
  highlights,
  showDests = true,
  zeroHint = false,
  flashWrongToken = 0,
  animationMs = 140,
  resetToken = 0,
  onMove,
  className,
  children,
}: ChessgroundBoardProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const apiRef = useRef<Api | null>(null);
  const onMoveRef = useRef(onMove);
  // Keep the latest callback for chessground's event handler without writing a ref during render.
  useEffect(() => {
    onMoveRef.current = onMove;
  }, [onMove]);

  // Create once.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const api = Chessground(host, {
      coordinates: true,
      animation: { enabled: true, duration: 140 },
      draggable: { enabled: true, showGhost: true },
      selectable: { enabled: true }, // tap-to-move
      premovable: { enabled: false },
      highlight: { lastMove: true, check: true },
      drawable: { enabled: true, visible: true },
      movable: {
        free: false,
        showDests: false,
        events: { after: (orig, dest) => onMoveRef.current?.(orig, dest) },
      },
    });
    apiRef.current = api;
    return () => {
      api.destroy();
      apiRef.current = null;
    };
  }, []);

  // Sync position + interaction state (also re-runs on `resetToken` to bounce rejected moves back).
  useEffect(() => {
    const api = apiRef.current;
    if (!api) return;
    const turn = turnOf(fen);
    const interactive = dests !== undefined;
    const effectiveShowDests = showDests && !zeroHint;
    api.set({
      fen: toFullFen(fen).split(' ')[0],
      orientation: colorName(orientation),
      turnColor: colorName(turn),
      check: inCheck(fen),
      lastMove: lastMove as Key[] | undefined,
      // Keep viewOnly: false so Chessground never strips DOM pointer listeners during lead-in -> active transitions;
      // enforce non-interactive state cleanly via movable/draggable/selectable.
      viewOnly: false,
      draggable: { enabled: interactive, showGhost: true },
      selectable: { enabled: interactive },
      animation: { enabled: true, duration: animationMs },
      movable: {
        color: interactive ? (movableColor === 'both' ? 'both' : colorName(movableColor ?? turn)) : undefined,
        dests: (dests ?? new Map()) as Map<Key, Key[]>,
        showDests: effectiveShowDests,
      },
    });
  }, [fen, orientation, dests, movableColor, lastMove, showDests, zeroHint, animationMs, resetToken]);

  // Arrows and circles: guard against zero-width hidden/unmeasured hosts (prevents SVG NaN errors on mobile)
  const shapesRef = useRef(shapes);
  useEffect(() => {
    shapesRef.current = shapes;
    const host = hostRef.current;
    const api = apiRef.current;
    if (!host || !api) return;
    const rect = host.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      api.setAutoShapes(shapes ?? []);
    } else if (!shapes || shapes.length === 0) {
      api.setAutoShapes([]);
    }
  }, [shapes]);

  // Redraw and restore autoShapes when transitioning from hidden (0x0) or resizing cleanly
  useEffect(() => {
    const host = hostRef.current;
    if (!host || typeof ResizeObserver === 'undefined') return;
    let rafId: number | null = null;
    let prevW = host.getBoundingClientRect().width;
    let prevH = host.getBoundingClientRect().height;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const { width, height } = entry.contentRect;
      const sizeChanged = Math.abs(width - prevW) > 1 || Math.abs(height - prevH) > 1;
      const becameVisible = (prevW <= 0 || prevH <= 0) && width > 0 && height > 0;
      prevW = width;
      prevH = height;
      if ((becameVisible || sizeChanged) && width > 0 && height > 0) {
        if (rafId !== null) cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(() => {
          rafId = null;
          if (!apiRef.current) return;
          apiRef.current.redrawAll();
          if (shapesRef.current && shapesRef.current.length > 0) {
            apiRef.current.setAutoShapes(shapesRef.current);
          }
        });
      }
    });
    observer.observe(host);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, []);

  return (
    <div
      className={clsx(
        'relative aspect-square w-full overflow-hidden touch-none select-none',
        className,
      )}
      style={{ touchAction: 'none' }}
      data-testid="board-wrapper"
      data-interactive={dests !== undefined ? 'true' : 'false'}
      data-zero-hint={zeroHint ? 'true' : 'false'}
      data-show-dests={showDests && !zeroHint ? 'true' : 'false'}
    >
      <div ref={hostRef} className="h-full w-full" data-testid="chessground-host" />
      <div className="pointer-events-none absolute inset-0 z-[3]" aria-hidden="true">
        {(highlights ?? []).map((h) => {
          const { left, top } = squarePosition(h.square, orientation);
          return (
            <div
              key={`${h.kind}-${h.square}`}
              data-testid={`highlight-${h.kind}`}
              data-square={h.square}
              className={clsx('absolute h-[12.5%] w-[12.5%]', HIGHLIGHT_CLASS[h.kind])}
              style={{ left: `${left}%`, top: `${top}%` }}
            />
          );
        })}
      </div>
      {flashWrongToken > 0 && (
        <div
          key={flashWrongToken}
          data-testid="wrong-move-flash"
          aria-hidden="true"
          className="venom-wrong-flash pointer-events-none absolute inset-0 z-[4] rounded-lg"
        />
      )}
      {children}
    </div>
  );
}

export default ChessgroundBoard;
