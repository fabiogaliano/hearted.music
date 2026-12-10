/**
 * Local MusicBrainz genre lookup. Reads the committed SQLite distilled from a
 * MusicBrainz JSON dump (see scripts/maintenance/build-genre-db.ts), so tagging
 * a song costs a point lookup with no network and no API rate limit.
 *
 * Worker-only: bun:sqlite and the data file exist only in the worker image, so
 * it's loaded via dynamic import and this module must never reach the app
 * bundle. The handle is cached for the life of the worker process.
 */

import { fileURLToPath } from "node:url";

const DB_PATH = fileURLToPath(
	new URL("./data/musicbrainz-genres.sqlite", import.meta.url),
);

interface LookupHandle {
	get(spotifyArtistId: string): { genres: string } | undefined;
}

let handlePromise: Promise<LookupHandle> | null = null;

async function getHandle(): Promise<LookupHandle> {
	if (!handlePromise) {
		handlePromise = (async () => {
			const { Database } = await import("bun:sqlite");
			const db = new Database(DB_PATH, { readonly: true });
			const stmt = db.query<{ genres: string }, [string]>(
				"select genres from artist_genre where spotify_id = ?",
			);
			return { get: (id: string) => stmt.get(id) ?? undefined };
		})();
	}
	return handlePromise;
}

/**
 * Resolves Spotify artist ids to their genres, most-voted first. The genres
 * are already whitelisted and canonical. Artists the dump has no genres for are
 * omitted from the map.
 */
export async function lookupLocalGenres(
	spotifyArtistIds: string[],
): Promise<Map<string, string[]>> {
	const out = new Map<string, string[]>();
	if (spotifyArtistIds.length === 0) return out;

	const handle = await getHandle();
	for (const id of new Set(spotifyArtistIds)) {
		const row = handle.get(id);
		if (row) out.set(id, JSON.parse(row.genres) as string[]);
	}
	return out;
}
