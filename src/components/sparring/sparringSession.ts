/** State of the sparring screen: a game, how it is shown, and its review. */
import {
  applyBotReply,
  continueGame,
  newGame,
  playMyMove,
  resign,
  restartFrom,
  stopGame,
  takeBack,
  type BotReply,
  type MoveCheck,
  type PrepReport,
  type SparringGame,
  type SparringSession,
  type SparringSetup,
} from '../../core/sparring';

export type SparringAction =
  | { type: 'start'; setup: SparringSetup; seed?: number }
  | { type: 'my-move'; uci: string }
  | { type: 'bot-reply'; reply: BotReply }
  | { type: 'take-back' }
  | { type: 'resign' }
  | { type: 'stop' }
  | { type: 'continue' }
  | { type: 'flip' }
  | { type: 'restart-from'; ply: number }
  | { type: 'review'; prep: PrepReport }
  | { type: 'checked'; game: SparringGame; checks: MoveCheck[] | 'unavailable' }
  | { type: 'check-again' }
  | { type: 'added' }
  | { type: 'close' };

const begin = (game: SparringGame, flipped = false): SparringSession => ({
  version: 1,
  open: true,
  flipped,
  game,
  review: null,
});

export function sparringReducer(session: SparringSession | null, action: SparringAction): SparringSession | null {
  if (action.type === 'start') return begin(newGame(action.setup, action.seed));
  if (action.type === 'close' || !session) return null;

  /** Going on with the game ends its review. */
  const play = (game: SparringGame) => (game === session.game ? session : { ...session, game, review: null });
  switch (action.type) {
    case 'my-move':
      return play(playMyMove(session.game, action.uci));
    case 'bot-reply':
      return play(applyBotReply(session.game, action.reply));
    case 'take-back':
      return play(takeBack(session.game));
    case 'resign':
      return play(resign(session.game));
    case 'stop':
      return play(stopGame(session.game));
    case 'continue':
      return play(continueGame(session.game));
    case 'flip':
      return { ...session, flipped: !session.flipped };
    case 'restart-from':
      return begin(restartFrom(session.game, action.ply), session.flipped);
    case 'review':
      return session.review ? session : { ...session, review: { prep: action.prep, checks: null } };
    case 'checked':
      return session.review && action.game === session.game
        ? { ...session, review: { ...session.review, checks: action.checks } }
        : session;
    case 'check-again':
      return session.review ? { ...session, review: { ...session.review, checks: null } } : session;
    case 'added':
      return session.review ? { ...session, review: { ...session.review, added: true } } : session;
  }
}
