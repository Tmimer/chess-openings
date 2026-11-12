import { ArrowRight, FlaskConical, FlipVertical2, Lightbulb, SearchCheck } from 'lucide-react';
import type { ReactNode } from 'react';
import { clsx } from 'clsx';

export interface ActionBarProps {
  onHint: () => void;
  onWhy: () => void;
  onSandbox: () => void;
  onFlip: () => void;
  onNext: () => void;
  hintDisabled?: boolean;
  whyDisabled?: boolean;
  nextDisabled?: boolean;
  sandboxActive?: boolean;
  /** Highlight Next (the only sensible action once a node is resolved). */
  nextPrimary?: boolean;
}

interface BtnProps {
  label: string;
  short: string;
  icon: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  primary?: boolean;
}

function Btn({ label, short, icon, onClick, disabled, pressed, primary }: BtnProps) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={clsx(
        'flex min-h-14 flex-1 flex-col items-center justify-center gap-0.5 rounded-xl px-1 py-1.5 text-[11px] font-medium leading-tight transition-colors',
        'focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-400 lg:min-h-12 lg:flex-row lg:justify-start lg:gap-2 lg:px-3 lg:text-sm',
        'disabled:cursor-not-allowed disabled:opacity-35',
        primary
          ? 'bg-sky-600 text-white enabled:hover:bg-sky-500'
          : pressed
            ? 'bg-amber-500/25 text-amber-200 ring-1 ring-amber-400/60'
            : 'bg-white/5 text-neutral-100 enabled:hover:bg-white/10',
      )}
    >
      <span aria-hidden="true">{icon}</span>
      <span className="lg:hidden">{short}</span>
      <span className="hidden lg:inline">{label}</span>
    </button>
  );
}

/**
 * The five drill actions: Hint, Why Was My Move Bad?, Sandbox Mode, Flip, Next.
 * Mobile: fixed bottom bar within thumb reach (respects the iOS safe area).
 * Desktop (lg+): static panel inside the side pane.
 */
export function ActionBar(props: ActionBarProps) {
  return (
    <nav
      aria-label="Drill actions"
      data-testid="action-bar"
      className={clsx(
        'fixed inset-x-0 bottom-0 z-30 flex gap-1.5 border-t border-white/10 bg-neutral-900/95 px-2 pt-2 backdrop-blur',
        'pb-[max(0.5rem,env(safe-area-inset-bottom))]',
        'lg:static lg:z-auto lg:grid lg:grid-cols-1 lg:rounded-xl lg:border lg:bg-neutral-900 lg:p-2',
      )}
    >
      <Btn
        label="Hint"
        short="Hint"
        icon={<Lightbulb className="h-5 w-5" />}
        onClick={props.onHint}
        disabled={props.hintDisabled}
      />
      <Btn
        label="Why Was My Move Bad?"
        short="Why?"
        icon={<SearchCheck className="h-5 w-5" />}
        onClick={props.onWhy}
        disabled={props.whyDisabled}
      />
      <Btn
        label="Sandbox Mode"
        short="Sandbox"
        icon={<FlaskConical className="h-5 w-5" />}
        onClick={props.onSandbox}
        pressed={props.sandboxActive}
      />
      <Btn label="Flip" short="Flip" icon={<FlipVertical2 className="h-5 w-5" />} onClick={props.onFlip} />
      <Btn
        label="Next"
        short="Next"
        icon={<ArrowRight className="h-5 w-5" />}
        onClick={props.onNext}
        disabled={props.nextDisabled}
        primary={props.nextPrimary}
      />
    </nav>
  );
}

export default ActionBar;
