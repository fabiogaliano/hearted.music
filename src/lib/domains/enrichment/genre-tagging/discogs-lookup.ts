/**
 * Local Discogs genre lookup, the fallback for artists MusicBrainz has no
 * genres for. Reads the committed SQLite distilled from the Discogs data dumps
 * (see scripts/maintenance/build-discogs-genre-db.ts).
 *
 * Discogs has no Spotify ids, so artists are matched by name, and the file only
 * holds names that belong to exactly one Discogs artist.
 *
 * Worker-only, like ./local-lookup: loaded via dynamic import, never bundled
 * into the app.
 */

import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const DB_PATH = fileURLToPath(
	new URL("./data/discogs-genres.sqlite", import.meta.url),
);

/**
 * The file's primary key for an artist name. Names are stored as a 64-bit hash
 * because two million of them as text would make the file too large to commit.
 * The build script uses this same function, so the two can't drift apart.
 */
export function discogsNameKey(name: string): bigint {
	const digest = createHash("sha256")
		.update(name.normalize("NFKC").toLowerCase().trim())
		.digest();
	return digest.readBigInt64BE(0);
}

interface LookupHandle {
	get(name: string): string[] | undefined;
}

let handlePromise: Promise<LookupHandle> | null = null;

async function getHandle(): Promise<LookupHandle> {
	if (!handlePromise) {
		handlePromise = (async () => {
			const { Database } = await import("bun:sqlite");
			const db = new Database(DB_PATH, { readonly: true });
			const genreNames = new Map(
				db
					.query<{ id: number; name: string }, []>("select id, name from genre")
					.all()
					.map((row) => [row.id, row.name]),
			);
			const stmt = db.query<{ genres: Uint8Array }, [bigint]>(
				"select genres from artist_genre where name_key = ?",
			);
			return {
				get: (name: string) => {
					const row = stmt.get(discogsNameKey(name));
					if (!row) return undefined;
					// One byte pair per genre id, most common first.
					const ids = new DataView(
						row.genres.buffer,
						row.genres.byteOffset,
						row.genres.byteLength,
					);
					const genres: string[] = [];
					for (let offset = 0; offset < ids.byteLength; offset += 2) {
						const genre = genreNames.get(ids.getUint16(offset));
						if (genre) genres.push(genre);
					}
					return genres;
				},
			};
		})();
	}
	return handlePromise;
}

/**
 * Resolves artist names to their Discogs genres, most common first, already
 * whitelisted and canonical. Names that are unknown, or shared by several
 * Discogs artists, are omitted from the map.
 */
export async function lookupDiscogsGenres(
	artistNames: string[],
): Promise<Map<string, string[]>> {
	const out = new Map<string, string[]>();
	if (artistNames.length === 0) return out;

	const handle = await getHandle();
	for (const name of new Set(artistNames)) {
		const genres = handle.get(name);
		if (genres) out.set(name, genres);
	}
	return out;
}
