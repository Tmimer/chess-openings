/** Chess.com and Lichess speeds the app offers. With all of them selected nothing is filtered. */
export type GameSpeed = 'bullet' | 'blitz' | 'rapid';
const ALL_SPEEDS = 3;

/**
 * A `fetch` that keeps only games of `selectedSpeeds`. The game streamers don't filter by speed themselves
 * (`GameFilters.speeds` only records what was downloaded), so every caller that offers a choice needs this.
 */
export function makeFilteredFetchFn(
  baseFetch: typeof fetch,
  selectedSpeeds: GameSpeed[],
  onArchiveMonth: (monthLabel: string) => void = () => undefined,
): typeof fetch {
  const allowed = new Set<string>(selectedSpeeds);
  const filterBySpeed = selectedSpeeds.length < ALL_SPEEDS;

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const chessComArchiveMatch = /\/games\/(\d{4})\/(\d{2})$/.exec(rawUrl);
    if (chessComArchiveMatch) {
      onArchiveMonth(`${chessComArchiveMatch[1]}/${chessComArchiveMatch[2]}`);
    } else if (rawUrl.includes('lichess.org/api/games/user/')) {
      onArchiveMonth('Lichess NDJSON');
    }

    let requestUrl = rawUrl;
    if (filterBySpeed && rawUrl.includes('lichess.org/api/games/user/')) {
      const sep = rawUrl.includes('?') ? '&' : '?';
      if (!rawUrl.includes('perfType=')) {
        requestUrl = `${rawUrl}${sep}perfType=${selectedSpeeds.join(',')}`;
      }
    }

    const res = await baseFetch(requestUrl === rawUrl ? input : requestUrl, init);
    if (!filterBySpeed || !res.ok) return res;

    if (chessComArchiveMatch && typeof res.json === 'function') {
      try {
        const data = (await res.clone().json()) as {
          games?: Array<{ time_class?: string }>;
        };
        if (Array.isArray(data.games)) {
          const filtered = data.games.filter(
            (g) => !g.time_class || allowed.has(g.time_class.toLowerCase()),
          );
          return new Response(JSON.stringify({ ...data, games: filtered }), {
            status: res.status,
            statusText: res.statusText,
            headers: { 'content-type': 'application/json' },
          });
        }
      } catch {
        return res;
      }
    }

    return res;
  };
}
