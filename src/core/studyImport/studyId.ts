/** Lichess study ids and URLs (same rules as `extract_study_id` in `backend/lichess_proxy.py`). */

const STUDY_PATH = /^\/(?:api\/)?study\/(?:embed\/)?([A-Za-z0-9]{8})(?:\.pgn)?(?:\/.*)?$/;

/** The 8-character study id from a bare id or a lichess.org study URL, else `null`. */
export function extractStudyId(raw: string): string | null {
  const text = raw.trim();
  if (/^[A-Za-z0-9]{8}$/.test(text)) return text;
  let url: URL;
  try {
    url = new URL(text.includes('://') ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol) || !/^(?:www\.)?lichess\.org$/.test(url.hostname)) return null;
  return STUDY_PATH.exec(url.pathname)?.[1] ?? null;
}

export function studyUrl(studyId: string): string {
  return `https://lichess.org/study/${studyId}`;
}
