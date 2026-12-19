/** Quick presets for the study importer (CONTRACTS.md Section 5). Chapter numbers in `notes` are 1-based. */
import type { PresetLichessStudy, Side } from '../../types/contracts';
import { studyUrl } from './studyId';

const preset = (id: string, label: string, side: Side, openingGroup: string, notes: string): PresetLichessStudy => ({
  id,
  label,
  side,
  openingGroup,
  url: studyUrl(id),
  notes,
});

export const PRESET_LICHESS_STUDIES: PresetLichessStudy[] = [
  preset('dfohWgXs', 'Smith-Morra Gambit (38 ch., Mayhem in the Morra)', 'white', 'Smith-Morra Gambit', 'Prune Ch. 1–2 intro'),
  preset('019ZNhcv', 'Smith-Morra In-Depth (25 ch., sidelines)', 'white', 'Smith-Morra Gambit', 'Prune Ch. 24–25 games'),
  preset('j43moXo6', 'Sicilian Najdorf Core (8 ch.)', 'black', 'Sicilian Najdorf', 'Prune Ch. 1, 6, 8'),
  preset('YcFtDNCn', 'Sicilian Najdorf Skeleton (5 ch.)', 'black', 'Sicilian Najdorf', 'Compact base for Venom expansion'),
  preset('ziQkKAAk', "King's Indian Defense (Complete)", 'black', "King's Indian Defense", 'Cap depth at ply 28–32'),
  preset('r9njbiel', 'Scotch Gambit (49 ch., comprehensive)', 'white', 'Scotch Gambit', 'Prune Basics & Memorable Games'),
  preset('d05kyFwr', 'Scotch Gambit Compact (15 ch.)', 'white', 'Scotch Gambit', 'Tighter core tree'),
  preset('eiZ1Cmyl', 'French Schlechter 3.Bd3 Core (8 ch.)', 'white', 'French Schlechter', 'Fast core repertoire'),
  preset('wbF2k2HV', 'French Schlechter Ultimate Guide (17 ch.)', 'white', 'French Schlechter', 'Sidelines & traps'),
];
