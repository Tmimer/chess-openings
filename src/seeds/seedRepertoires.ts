/**
 * Starter PGN repertoires compiled via `compilePgnToRepertoire`.
 *
 * Each seed contains `[%cal]` arrows, `[%csl]` square highlights, NAGs (`!`, `!?`, `?!`),
 * tactical coaching comments, nested `(...)` sidelines, and at least one transposition path
 * so the 4-field normalized FEN DAG merges identical positions across move orders.
 */
import { compilePgnToRepertoire } from '../core/pgnCompiler';
import type { Color, Repertoire } from '../core/types';

export interface SeedRepertoireSpec {
  id: string;
  name: string;
  color: Color;
  description: string;
  pgn: string;
}

export const SMITH_MORRA_PGN = `[Event "Smith-Morra Gambit"]
[Site "VenomRep"]
[Result "*"]

1. e4 c5 2. d4 cxd4 3. c3 {Sacrifice a pawn for rapid central development and open files [%cal Gc3d4,Gd1d4] [%csl Gc4,Gd4]} dxc3
(3... Nf6 4. e5 Nd5 5. cxd4 {Alapin transposition: White claims central space and easy piece play [%cal Ge5f6,Gd4e5]} Nc6
  (5... d6 6. Nf3 Nc6 {Transposes back into the 5...Nc6 6.Nf3 Alapin line} 7. Bc4! Nb6 8. Bb5 dxe5 9. Nxe5 Bd7)
6. Nf3! d6
  (6... e6 7. Nc3! Nxc3 8. bxc3 d6 9. exd6 Bxd6 10. Bd3)
  (6... g6?! {Hyper-accelerated fianchetto leaves d6 and f7 chronically weak} 7. Bc4! Nb6 8. Bb3 Bg7 9. Ng5! {High-Venom strike on f7 before Black can castle [%cal Gg5f7,Gc4f7] [%csl Rf7]} e6 10. Ne4! {Plants a dominant knight targeting d6 and f6 [%cal Ge4d6,Ge4f6] [%csl Gd6]})
7. Bc4! e6 8. O-O Be7 9. Qe2 O-O 10. Rd1)
(3... d3?! {Morra Declined Push Variation: 2000-level attempt to keep the c-file closed hands White an effortless tempo lead [%cal Gf1d3,Gg1f3] [%csl Gd3]} 4. Bxd3! Nc6 5. Nf3 d6 6. Bc4! Nf6 7. e5! {Dynamic central break punishing Black's lag in kingside development [%cal Ge5d6,Gc4f7] [%csl Rf7,Rd8]} dxe5
  (7... Ng4?! 8. e6! fxe6 9. Ng5! Nge5 10. Bxe6 {Cripples Black's light squares and bottles up the f8-bishop [%cal Gg5e6,Ge6c8] [%csl Re6]})
8. Nxe5! Nxe5 9. Bxf7+! {Deflection sacrifice winning the queen on d8 [%cal Gf7d8,Gd1d8] [%csl Rf7,Rd8]} Kxf7 10. Qxd8)
4. Nxc3 Nc6
(4... e6 5. Nf3 d6 6. Bc4 a6 {Finegold Defense: Black delays ...Nc6 to deny White Nb5 jumps [%csl Ra6,Yb5]}
  (6... Nf6 7. O-O Be7 8. Qe2 a6 9. Rd1 Qc7 10. Bf4! {Finegold-Scheveningen hybrid: targets d6 [%cal Gf4d6,Gd1d6]})
7. O-O Be7 8. Qe2 Nf6 9. e5! {Key central break against the Finegold Defense [%cal Ge5d6,Gf3e5]} dxe5 10. Nxe5 O-O 11. Rd1 Nbd7 12. Bf4)
(4... d6 5. Nf3 e6
  (5... Nf6 6. Bc4 Bg4?! {Common 2000-level blunder: routine pin walks straight into the Morra f7-explosion [%cal Gc4f7,Gf3e5] [%csl Rf7,Rg4]} 7. Ne5! {Offers the queen to force mate or win a piece [%cal Ge5f7,Gc4f7] [%csl Rf7,Rg4]} Bxd1??
    (7... Be6 8. Bxe6 fxe6 9. Qb3! Qc8 10. Bf4 {Crushing double pressure on b7 and e6 [%cal Gb3b7,Gb3e6] [%csl Rb7,Re6]})
  8. Bxf7# {Legal's Mate in the Smith-Morra! [%cal Gf7e8,Ge5e8] [%csl Re8]})
  (5... Nc6 6. Bc4 a6?! {Delayed Najdorf move order invites an immediate e5/Rd1 tactical storm} 7. O-O Nf6 8. Qe2 Bg4?! 9. Rd1! e6 10. Bf4! Be7 11. e5! {Rips open the d-file while Black's king remains in the center [%cal Ge5d6,Gd1d6] [%csl Rd6]} Nh5 12. Be3 Nxe5 13. Nxe5! Bxe2 14. Bxe2! {White wins two pieces for the rook or traps the h5-knight [%cal Ge2h5,Gd1d6] [%csl Rh5,Rd6]} Nf6 15. Nc4)
6. Bc4 a6 {Transposes directly into the Finegold Defense} 7. O-O Be7 8. Qe2 Nf6 9. e5! dxe5 10. Nxe5)
5. Nf3 e6
(5... d6 6. Bc4 e6 {Transposes into the mainline Scheveningen setup [%cal Gc4f7]} 7. O-O Nf6 8. Qe2 Be7 9. Rd1)
6. Bc4 d6
(6... Qc7 7. O-O Nf6 8. Qe2 Ng4?! {Siberian Trap: Black baits 9.h3?? Nd4! winning the queen or mating on h2 [%cal Rc6d4,Rc7h2] [%csl Rd4,Rh2]}
  (8... a6 9. Rd1 d6 10. Bf4! Be7 11. Rac1 O-O 12. Bb3)
  (8... Qa5?! {Early queen sortie eyeing c3 and e5} 9. Rd1! Be7 10. Bf4 O-O 11. Nb5! {Exploits the dark-square weaknesses on d6 and c7 [%cal Gb5d6,Gb5c7]})
9. Nb5! {Refutes the Siberian Trap by attacking the queen first; 9.h3?? Nd4! fails tactically [%cal Gb5c7,Rc6d4] [%csl Gc7,Rd4]} Qb8 10. h3! Nge5 11. Nxe5 Nxe5 12. Bb3! a6 13. Nd4)
(6... Nf6 7. O-O Qc7 {Transposes into the Siberian Trap complex} 8. Qe2 Ng4?! 9. Nb5! Qb8 10. h3!)
7. O-O Nf6 8. Qe2 Be7
(8... a6 9. Rd1 Qc7 10. Bf4! Be7 11. Rac1 O-O 12. Bb3! {Tucks the bishop away from ...Ne5 and keeps pressure on f7 [%cal Gb3f7]})
9. Rd1! e5!?
(9... O-O 10. e5! Ne8 11. Bf4! Qc7 12. Rac1 {Central domination with lasting compensation [%cal Gf4d6,Gd1d6]})
(9... Qa5?! {Siberian-inspired ...Qa5 counterplay in the Scheveningen} 10. Nb5! O-O 11. Bd2! Qd8 12. Bf4 {Piles directly onto the backward d6-pawn [%cal Gf4d6,Gb5d6]})
10. h3! {Prevents ...Bg4 pin before developing the dark-squared bishop [%csl Gg4]} O-O 11. Be3 Be6 12. Bxe6 fxe6 13. Rac1 Nh5 14. g3! Qe8 15. Nb5! {Invades the c7/d6 holes in the Taylor-Scheveningen structure [%cal Gb5c7,Gb5d6] [%csl Rc7,Rd6]} Qg6 16. Nc7! *`;

export const SCOTCH_GAMBIT_PGN = `[Event "Scotch Gambit"]
[Site "VenomRep"]
[Result "*"]

1. e4 e5 2. Nf3 Nc6 3. d4 exd4 4. Bc4! {Gambits the d4-pawn to target f7 and accelerate piece development [%cal Gc4f7,Gf3d4] [%csl Rf7]} Bc5
(4... Bb4+?! {London Defense check: 2000-level attempt to force a dry bishop trade turns into a Danish-style attacking furnace [%cal Gc2c3,Gd1b3] [%csl Rb4,Rf7]} 5. c3! dxc3 6. bxc3! {Opens the b- and d-files with twin sweeping bishop diagonals [%cal Gc1a3,Gd1b3] [%csl Rf7,Rb7]} Ba5
  (6... Bc5 7. Bxf7+! Kxf7 8. Qd5+ Kf8 9. Qxc5+ {Wins the bishop with check while stripping Black's castling rights [%cal Gd5f7,Gd5c5] [%csl Rf7,Rc5]} d6 10. Qe3)
7. O-O! d6 8. Qb3! {Double battery on f7 and b7 forces immediate concessions [%cal Gb3f7,Gb3b7] [%csl Rf7,Rb7]} Qe7 9. e5! dxe5 10. Re1! Bb6 11. Ba3! {Skewers the queen and prevents kingside castling [%cal Ga3e7,Ga3f8] [%csl Re7,Rf8]} Qf6 12. Nbd2)
(4... Nf6 5. e5! d5
  (5... Ng4?! 6. O-O! d6 7. exd6 Bxd6 8. Re1+! Be7 9. h3 Nf6 10. Nxd4 {White regains the pawn with an active lead in development [%cal Gc4f7]})
  (5... Ne4 6. Bd5! Nc5 7. O-O Be7 8. Nxd4 O-O 9. Nf5 {Immediate kingside attacking setup [%cal Gf5h6,Gd1g4]})
  (5... Qe7?! {2000-level pin attempt on the e-file bottles up the f8-bishop and walks into a sacrifice on f7 [%cal Gc4f7,Gf1e1] [%csl Rf7]} 6. O-O! Ng4 7. Re1! Qc5 8. Bxf7+! {Drags the black king into the crossfire [%cal Gc4f7,Gf3g5] [%csl Rf7,Re8]} Kxf7 9. Ng5+ Kg8 10. Qxg4 {White regains the piece with a decisive kingside attack [%cal Gg4f5,Gg5e4]})
6. Bb5 Ne4 7. Nxd4 Bc5
  (7... Bd7 8. Bxc6 bxc6 9. O-O Bc5 10. Be3! {Transposes with 7...Bc5 8.Be3 Bd7 9.Bxc6 bxc6 10.O-O} O-O 11. f3 Ng5 12. Qd2)
8. Be3! Bd7
  (8... O-O?! 9. Nxc6! bxc6 10. Bxc5 Nxc5 11. Bxc6 {Tactical strike winning material against the loose a8-rook [%cal Gc6a8,Ge3c5] [%csl Rc6,Ra8]})
9. Bxc6 bxc6 10. O-O O-O 11. Nd2!? Nxd2 12. Qxd2)
5. c3! Nf6
(5... dxc3?! 6. Bxf7+! Kxf7 7. Qd5+ Kf8 8. Qxc5+ {Classic Scotch Gambit combination: regains the piece while stripping Black's castling rights [%cal Gd5f7,Gd5c5] [%csl Rf7,Rf8]} d6 9. Qxc3)
(5... d6?! 6. cxd4 Bb6 7. O-O Nf6 8. Nc3 O-O 9. h3 {White establishes a classical, uncontested pawn center [%csl Gd4,Ge4]})
6. e5!? {Seizes central space and forces Black onto tactical paths [%cal Ge5f6]} d5
(6... Ng4?! 7. cxd4 Bb4+ 8. Nc3 d5 9. Bb5 {White holds superior central control})
7. Bb5 Ne4 8. cxd4 Bb6
(8... Bb4+ 9. Nbd2! O-O 10. O-O Bg4 11. Bxc6 bxc6 12. Qc2 {Targets the c6-weakness along the half-open file [%cal Gc2c6]})
9. Nc3 O-O 10. Be3! Bg4 11. h3 Bh5 12. Qc2 Bg6 13. Qb3 *

[Event "Scotch Gambit — Max Lange Transposition"]
[Site "VenomRep"]
[Result "*"]

1. e4 e5 2. Nf3 Nc6 3. d4 exd4 4. Bc4 Bc5 5. O-O! Nf6 6. e5 d5 7. exf6 dxc4 8. Re1+ Be6 9. Ng5 Qd5 10. Nc3 Qf5 {Max Lange Attack: sharp tactical battle around e6 and f7 [%cal Gc3e4,Gg5e6] [%csl Rf7,Re6]}
(10... Qd7?! {Common 2000-level blunder retreating to d7 walks into a double attack on e8 and c5 [%cal Gg5e6,Gd1h5] [%csl Re6,Rc5]} 11. Nxe6! fxe6 12. Qh5+! {Forks the uncastled king and the loose c5-bishop [%cal Gh5e8,Gh5c5] [%csl Re8,Rc5]} g6 13. Qxc5)
11. Nce4 O-O-O 12. g4 Qe5 13. Nxe6! fxe6 14. Bg5! {Skewers the d8-rook and threatens f4 to trap the centralized queen [%cal Gg5d8,Gf2f4] [%csl Re5,Rd8]} Bb4 15. f4! *

[Event "Scotch Gambit — Two Knights to Max Lange"]
[Site "VenomRep"]
[Result "*"]

1. e4 e5 2. Nf3 Nc6 3. d4 exd4 4. Bc4 Nf6 5. O-O Bc5 {Transposes directly into the Max Lange Attack after 6.e5 d5} 6. e5 d5 *`;

export const SICILIAN_NAJDORF_DRAGON_PGN = `[Event "Sicilian Najdorf & Dragon"]
[Site "VenomRep"]
[Result "*"]

1. e4 c5 2. Nf3 d6 3. d4 cxd4 4. Nxd4 Nf6 5. Nc3 a6!
(5... g6!? {Sicilian Dragon: aims the dark-squared bishop straight down the long diagonal [%cal Gf8g7,Gg7c3] [%csl Gg7]} 6. Be3 Bg7 7. f3 O-O
  (7... Nc6 8. Qd2 O-O {Transposes directly into the Yugoslav Attack main line} 9. Bc4 Bd7)
8. Qd2 Nc6 9. Bc4 Bd7 10. O-O-O Rc8 11. Bb3 Ne5! {Targets the c4-outpost to trade off White's attacking bishop [%cal Ge5c4,Rc8c3] [%csl Gc4]} 12. h4 h5
  (12... Nc4?! 13. Bxc4 Rxc4 14. h5! Nxh5 15. g4 {White's h-file attack lands with dangerous speed [%cal Gh4h5,Gg4h5]})
13. Bg5
  (13. Kb1 b5! 14. g4?! {Premature g4 without Bg5 lets Black unleash the Soltis exchange sacrifice [%cal Gh5g4,Gf6e4] [%csl Rg4,Rc3]} hxg4 15. f4 Nc4 16. Bxc4 Rxc4! 17. e5 dxe5 18. fxe5 Nh5! {Blockades the h-file and prepares ...Rxc3! [%cal Gc4c3,Gh5g3] [%csl Rc3]})
13... Rc5! {Soltis Dragon: overprotects d5/c4 and prepares queenside counterplay [%cal Gc5c4,Gb7b5] [%csl Gc4,Rc3]} 14. Kb1 b5 15. g4 hxg4 16. f4 Nc4!)
6. Bg5!
(6. Be3 e5! {English Attack: Black claims central space and prepares ...Be6 [%cal Ge5d4,Gc8e6] [%csl Gd4,Re5]} 7. Nb3 Be6 8. f3
  (8. Qd2 Be7 9. f3 O-O {Transposes directly into 8.f3 Be7 9.Qd2 O-O} 10. O-O-O Nbd7 11. g4 b5)
8... Be7 9. Qd2 O-O 10. O-O-O Nbd7 11. g4 b5 12. g5 b4 13. Ne2 Ne8)
(6. Bc4 e6! {Blunts the Sozin bishop and prepares ...b5 with tempo [%cal Gb7b5,Gc8b7] [%csl Re6]} 7. Bb3 b5 8. O-O Be7
  (8... Nbd7!? 9. Re1 Nc5 {Pressures the b3-bishop and e4-pawn})
  (8... Bb7 9. Re1 Nbd7 10. Bg5 Be7)
9. Qf3 Qc7 10. Qg3 O-O 11. Bh6 Ne8)
(6. h3 e5! {Anti-Dry Najdorf: rejects passive Scheveningen setups and seizes d4 immediately [%cal Ge5d4,Gc8e6] [%csl Gd4]} 7. Nde2
  (7. Nf3?! {Passive retreat allows Black an ideal Najdorf with an extra tempo} Be7 8. Bc4 Be6! 9. Bb3 O-O 10. O-O Nbd7)
7... h5! {Prevents g4 and clamps down on White's kingside [%cal Gh7h5,Gh5g4] [%csl Rg4]} 8. g3 Be6 9. Bg2 Nbd7 10. O-O Rc8)
6... e6 7. f4 Be7
(7... Qb6!? {Poisoned Pawn Variation: grabs b2 while White's queenside is unguarded [%cal Gb6b2] [%csl Rb2]} 8. Qd2 Qxb2 9. Rb1 Qa3 10. f5 Nc6 11. fxe6 fxe6 12. Nxc6 bxc6 13. e5 dxe5 14. Bxf6 gxf6 15. Ne4 Be7 16. Be2
  (16. Nxf6+?! {Greedy check walks into a deadly pin along the d-file} Kf7! 17. Ne4 Rd8 {Black wins a piece or forces a winning endgame [%cal Gd8d2,Ga3a2] [%csl Rd2]})
16... h5! {Stops Bh5+ cold and consolidates Black's extra central pawn mass [%cal Gh7h5,Gf6f5] [%csl Gh5,Ge5]})
(7... b5?! {Premature queenside expansion leaves the central king vulnerable} 8. e5! dxe5 9. fxe5 Qc7 10. Qe2 Nfd7 11. O-O-O {White gains a decisive lead in development [%cal Ge2e6,Gd1d7]})
8. Qf3 Qc7 9. O-O-O Nbd7 10. g4 b5 11. Bxf6 Nxf6 12. g5 Nd7 13. f5 Bxg5+ 14. Kb1 Ne5! {Blockades e5 and hits the queen and f3 simultaneously [%cal Ge5f3,Ge5c4] [%csl Ge5]} 15. Qh5
(15. Qg3?! {Allows Black to keep the dark-squared bishop while cementing the e5-outpost} Bf6! 16. fxe6 fxe6 {Black's e5-knight and dark-squared bishop dominate the board [%cal Ge5c4,Gf6e5] [%csl Ge5]})
15... Qd8! {Defends g5 and threatens ...g6 to trap the queen [%cal Gd8g5,Gg7g6] [%csl Gg5]} 16. fxe6 g6! 17. exf7+ Kxf7 18. Qe2 Kg7! *`;

export const KINGS_INDIAN_PGN = `[Event "King's Indian Defense"]
[Site "VenomRep"]
[Result "*"]

1. d4 Nf6 2. c4 g6 3. Nc3 Bg7 4. e4 d6 5. Nf3
(5. Be2 O-O 6. Nf3
  (6. Bg5 c5! {Averbakh Counterstrike: challenges d4 immediately before White consolidates [%cal Gc5d4,Gd8a5] [%csl Rd4,Rb2]} 7. d5
    (7. dxc5?! Qa5! {Pins Nc3 and threatens ...Nxe4 with a virulent dark-square initiative [%cal Ga5c3,Gf6e4] [%csl Rc3,Re4]} 8. Bd2 Qxc5 9. Nf3 Nc6)
  7... h6! 8. Be3 e6! 9. Qd2 exd5 10. exd5
    (10. cxd5?! Re8! 11. f3 h5! {Pressures e4 while preparing ...Nbd7-e5 [%cal Ge8e4,Gg7d4] [%csl Re4]})
  10... Kh7 11. h3 Re8)
6... e5 {Transposes directly into the Classical Mar del Plata main line [%cal Ge5d4,Gf6d7]} 7. O-O Nc6 8. d5 Ne7)
(5. f3! {Samisch Variation: reinforces e4 and prepares Be3-Qd2 [%csl Gf3,Ge4]} O-O 6. Be3 e5
  (6... Nc6 7. Nge2 a6 8. Qd2 Rb8 {Panno Samisch: prepares ...b5 queenside counterplay [%cal Gb7b5,Ra6b5]})
  (6... c5!? 7. Nge2 Nc6 8. d5 Ne5 {Pressures c4 and activates the dark-squared pieces [%cal Ge5c4,Ga7a6]})
7. Nge2
  (7. d5?! Nh5 8. Qd2 f5 {Closing the center early lets Black launch ...f5 without delay [%cal Gf7f5,Gh5f4]})
7... c6 8. Qd2 Nbd7 9. O-O-O a6 10. Kb1 b5)
(5. f4!? {Four Pawns Attack: massive space grab at the cost of a loose center [%csl Rf4,Re4,Rd4]} O-O 6. Nf3 c5! {Immediate central counterstrike against White's broad pawn front [%cal Gc5d4,Gg7c3]}
  (6... Na6!? 7. Bd3 e5 8. fxe5 dxe5 9. d5 Nc5)
7. d5
  (7. dxc5?! Qa5! {Pins Nc3 and regains the pawn with active play [%cal Ga5e1,Ga5c5]} 8. Bd3 Qxc5)
7... e6 8. Be2 exd5 9. cxd5 Bg4 10. O-O Nbd7 11. h3 Bxf3 12. Bxf3 Re8)
5... O-O 6. Be2 e5 7. O-O
(7. dxe5?! {Exchange Variation: 2000-level attempt to force a dry endgame hands Black a long-term dark-square bind [%cal Gd6e5,Gg7d4] [%csl Gd4]} dxe5 8. Qxd8 Rxd8 9. Bg5?! {Natural pin move is a well-known tactical inaccuracy!} Re8! {Sidesteps the pin and prepares ...Na6-c5 and ...c6 [%cal Gb8a6,Ga6c5] [%csl Gd4,Re4]} 10. Nd5 Nxd5! 11. cxd5 c6! 12. Bc4 cxd5 13. Bxd5 Nd7 14. Nd2 Nc5 {Black's knights and dark-squared bishop outplay White's passive pieces [%cal Gc5d3,Gc8e6] [%csl Gd3]})
(7. Be3 Ng4! {Gligoric System: immediately harasses the e3-bishop before White can consolidate [%cal Gg4e3,Gf7f5] [%csl Re3]} 8. Bg5 f6! 9. Bh4 Nc6 10. d5 Ne7 11. Nd2 Nh6! 12. f3 g5! 13. Bf2 f5 {Fast kingside storm while White's pieces are tangled [%cal Gf5e4,Gg6g5]})
7... Nc6
(7... Nbd7 8. Re1 c6 9. Bf1 a5 10. d5 Nc5)
8. d5 Ne7 9. Ne1! {Classical Mar del Plata: clears f3 for ...f5 and reroutes the knight to d3 [%cal Ge1d3,Gf7f5] [%csl Gd3,Gf5]}
(9. b4!? {Bayonet Attack: fast queenside expansion [%cal Gb4b5,Gc4c5]} Nh5 10. Re1 f5 11. Ng5 Nf4 12. Bxf4 exf4)
9... Nd7 10. Nd3 f5 11. Bd2 Nf6 12. f3 f4! {Locks the kingside before starting the ...g5-g4 pawn storm [%cal Gg6g5,Gg5g4] [%csl Rf4,Gg5]} 13. c5 g5 14. Rc1
(14. g4?! {Common 2000-level panic move trying to lock the kingside invites a lethal h-file breakthrough [%cal Gf6g6,Gh7h5] [%csl Rg4,Rh1]} Ng6! 15. Rc1 h5! 16. h3 hxg4 17. hxg4 Kf7! {Clears the h-file for ...Rh8 and unstoppable mating threats [%cal Gf8h8,Gh8h1] [%csl Rh1]})
14... Ng6 15. cxd6 cxd6 16. Nb5 Rf7 17. Rc7 g4! 18. fxg4 Ne8! {Attacks the invading c7-rook while unleashing the g7-bishop and preparing ...Qb6+ [%cal Ge8c7,Gd8b6] [%csl Rc7,Rb5]} 19. Rc2 Qb6+ 20. Nf2 Qxb5! *`;

export const SEED_REPERTOIRE_SPECS: readonly SeedRepertoireSpec[] = [
  {
    id: 'seed-smith-morra-gambit',
    name: 'Smith-Morra Gambit',
    color: 'w',
    description:
      'Aggressive Sicilian gambit covering the Scheveningen mainline, Siberian Trap refutations, Finegold Defense, and Alapin transposition.',
    pgn: SMITH_MORRA_PGN,
  },
  {
    id: 'seed-scotch-gambit',
    name: 'Scotch Gambit',
    color: 'w',
    description:
      'Sharp 4.Bc4 gambit against 1...e5 featuring 4...Bc5 5.c3, the Two Knights 4...Nf6 5.e5 d5 6.Bb5 Ne4, and the Max Lange Attack.',
    pgn: SCOTCH_GAMBIT_PGN,
  },
  {
    id: 'seed-sicilian-najdorf-dragon',
    name: 'Sicilian Najdorf & Dragon',
    color: 'b',
    description:
      'Dynamic Sicilian counterattack repertoire covering 6.Bg5, English Attack 6.Be3 e5, Sozin 6.Bc4 e6, and Dragon Yugoslav Attack.',
    pgn: SICILIAN_NAJDORF_DRAGON_PGN,
  },
  {
    id: 'seed-kings-indian-defense',
    name: "King's Indian Defense",
    color: 'b',
    description:
      'Counterattacking hypermodern defense covering the Classical Mar del Plata, Samisch Variation, and Four Pawns Attack.',
    pgn: KINGS_INDIAN_PGN,
  },
];

/**
 * Compile all 4 starter repertoires via `compilePgnToRepertoire`.
 */
export function createSeedRepertoires(now: Date = new Date()): Repertoire[] {
  return SEED_REPERTOIRE_SPECS.map((spec) =>
    compilePgnToRepertoire(spec.pgn, spec.name, spec.color, {
      id: spec.id,
      now,
    }),
  );
}
