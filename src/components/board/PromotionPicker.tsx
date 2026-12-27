export type PromotionPiece = 'q' | 'r' | 'b' | 'n';

const NAMES: Record<PromotionPiece, string> = { q: 'queen', r: 'rook', b: 'bishop', n: 'knight' };

/** Covers the board until a piece is picked; `null` = cancelled. Render it as a child of `ChessgroundBoard`. */
export function PromotionPicker({ onChoose }: { onChoose: (piece: PromotionPiece | null) => void }) {
  return (
    <div className="absolute inset-0 z-[5] flex items-center justify-center bg-black/60" role="dialog" aria-label="Choose promotion piece">
      <div className="flex gap-2 rounded-xl bg-neutral-900 p-3">
        {(['q', 'r', 'b', 'n'] as const).map((p) => (
          <button
            key={p}
            type="button"
            aria-label={`Promote to ${NAMES[p]}`}
            onClick={() => onChoose(p)}
            className="h-14 w-14 rounded-lg bg-white/10 text-2xl font-bold uppercase hover:bg-white/20"
          >
            {p}
          </button>
        ))}
        <button type="button" onClick={() => onChoose(null)} className="rounded-lg px-3 text-sm text-neutral-300 hover:bg-white/10">
          Cancel
        </button>
      </div>
    </div>
  );
}
