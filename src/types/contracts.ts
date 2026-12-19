/**
 * Shared Overnight Development Contract interfaces (CONTRACTS.md Section 3).
 * Created locally on `feat/overnight-ui` so `tsc` passes before merging with `feat/overnight-core`
 * (where `feat/overnight-core`'s version is canonical).
 */

export type Side = 'white' | 'black';

export interface BoardAnnotation {
  arrows: Array<{ from: string; to: string; color: 'green' | 'red' | 'blue' | 'yellow' }>;
  squares: Array<{ square: string; color: 'green' | 'red' | 'blue' | 'yellow' }>;
}

export interface ParsedMoveNode {
  id: string;
  fen: string; // 4-field normalized FEN AFTER this move
  parentFen: string; // 4-field normalized FEN BEFORE this move
  san: string;
  uci: string;
  ply: number;
  comment?: string;
  nags: number[];
  annotations: BoardAnnotation;
  isMainline: boolean;
  children: ParsedMoveNode[];
}

export interface ParsedStudyChapter {
  chapterIndex: number;
  chapterId?: string;
  title: string;
  event?: string;
  orientation: Side;
  startingFen: string; // standard or custom
  isCustomStartFen: boolean;
  totalPlies: number;
  maxDepthPly: number;
  branchCount: number;
  likelyModelGame: boolean; // heuristic: linear game > 28 plies with low branching or game Result/White/Black player headers
  likelyIntroOnly: boolean; // heuristic: < 2 moves
  rootNodes: ParsedMoveNode[];
  rawPgn: string;
}

export interface ParsedStudy {
  studyId: string;
  sourceUrl: string;
  fetchedAt: string;
  chapters: ParsedStudyChapter[];
}

export interface StudyImportOptions {
  targetRepertoireId: string;
  repertoireSide: Side;
  selectedChapterIndices: number[];
  maxPlyDepth: number; // default 22, 0 = unlimited
  includeCustomStartFens: boolean; // default false
  stripModelGames: boolean; // default true
  minReachProbability?: number; // optional frequency pruner using PersonalBookDAG / Explorer
  conflictStrategy: 'ask' | 'keep_existing' | 'overwrite_with_study' | 'keep_both_as_sideline';
}

export interface RepertoireConflict {
  fen: string; // 4-field normalized FEN where both sides have a repertoire move
  repertoireSide: Side;
  existingMoveUci: string;
  existingMoveSan: string;
  incomingMoveUci: string;
  incomingMoveSan: string;
  incomingComment?: string;
  chapterTitle: string;
  resolution?: 'keep_existing' | 'use_incoming' | 'keep_both';
}

export interface StudyMergePreview {
  studyId: string;
  newPositionsCount: number;
  transpositionMergesCount: number;
  prunedBranchesCount: number;
  preservedFsrsCardsCount: number;
  conflicts: RepertoireConflict[];
}

export interface PresetLichessStudy {
  id: string;
  label: string;
  side: Side;
  openingGroup: string;
  url: string;
  notes: string;
}
