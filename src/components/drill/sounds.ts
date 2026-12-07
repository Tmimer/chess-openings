/**
 * Tiny synthesized move / feedback sounds (Web Audio, no audio files), with a persisted mute toggle.
 * Silently does nothing where Web Audio is unavailable (tests, old browsers).
 */

export type DrillSound = 'move' | 'capture' | 'correct' | 'wrong';

const MUTE_KEY = 'venomrep:soundMuted';

let ctx: AudioContext | null = null;

export function readSoundMuted(): boolean {
  try {
    return globalThis.localStorage?.getItem(MUTE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeSoundMuted(muted: boolean): void {
  try {
    globalThis.localStorage?.setItem(MUTE_KEY, muted ? '1' : '0');
  } catch {
    // storage unavailable: the toggle still works for this page view
  }
}

function audio(): AudioContext | null {
  if (ctx) return ctx;
  const Ctor =
    (globalThis as { AudioContext?: typeof AudioContext }).AudioContext ??
    (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    ctx = new Ctor();
  } catch {
    ctx = null;
  }
  return ctx;
}

function tone(
  ac: AudioContext,
  freq: number,
  start: number,
  duration: number,
  opts: { type?: OscillatorType; gain?: number; endFreq?: number } = {},
): void {
  const osc = ac.createOscillator();
  const gain = ac.createGain();
  osc.type = opts.type ?? 'sine';
  osc.frequency.setValueAtTime(freq, start);
  if (opts.endFreq) osc.frequency.exponentialRampToValueAtTime(opts.endFreq, start + duration);
  const peak = opts.gain ?? 0.12;
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(peak, start + 0.008);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  osc.connect(gain).connect(ac.destination);
  osc.start(start);
  osc.stop(start + duration + 0.02);
}

/** Play a short sound unless muted. Never throws. */
export function playSound(kind: DrillSound, muted: boolean): void {
  if (muted) return;
  const ac = audio();
  if (!ac) return;
  try {
    if (ac.state === 'suspended') void ac.resume();
    const t = ac.currentTime + 0.01;
    switch (kind) {
      case 'move':
        tone(ac, 520, t, 0.07, { type: 'triangle', gain: 0.1, endFreq: 380 });
        break;
      case 'capture':
        tone(ac, 300, t, 0.1, { type: 'square', gain: 0.06, endFreq: 160 });
        tone(ac, 620, t, 0.05, { type: 'triangle', gain: 0.08 });
        break;
      case 'correct':
        tone(ac, 660, t, 0.12, { gain: 0.1 });
        tone(ac, 990, t + 0.09, 0.18, { gain: 0.09 });
        break;
      case 'wrong':
        tone(ac, 220, t, 0.22, { type: 'sawtooth', gain: 0.05, endFreq: 150 });
        break;
    }
  } catch {
    // audio failures are never fatal
  }
}

/** True when the move from `fenBefore` to `fenAfter` removed a piece (piece count dropped). */
export function isCapture(fenBefore: string, fenAfter: string): boolean {
  const count = (fen: string) => (fen.split(' ')[0]?.match(/[a-zA-Z]/g) ?? []).length;
  return count(fenAfter) < count(fenBefore);
}
