/**
 * Genre tagging. A song takes the genres of its primary artist and stores them
 * on song.genres. MusicBrainz is asked first because it matches on the Spotify
 * artist id; Discogs, which can only match on the artist's name, fills in for
 * artists MusicBrainz has no genres for.
 */

import { Result } from "better-result";
import {
	getByIds as getSongsByIds,
	updateGenresBatch,
} from "@/lib/domains/library/songs/queries";
import type { DbError } from "@/lib/shared/errors/database";
import { lookupDiscogsGenres } from "./discogs-lookup";
import { lookupLocalGenres } from "./local-lookup";

const MAX_GENRES = 3;

export interface GenreBatchResult {
	/** Genres per song, whether it already had them or was tagged just now. */
	genres: Map<string, string[]>;
	/** Songs whose primary artist neither lookup has genres for. */
	notFound: Set<string>;
	stats: {
		total: number;
		/** Songs that already had genres. */
		cached: number;
		/** Songs tagged in this call. */
		tagged: number;
		notFound: number;
	};
}

/** Tags the songs that have no genres yet; songs that have them are left alone. */
export async function tagGenres(
	songIds: string[],
): Promise<Result<GenreBatchResult, DbError>> {
	const songsResult = await getSongsByIds(songIds);
	if (Result.isError(songsResult)) return Result.err(songsResult.error);

	const genres = new Map<string, string[]>();
	const untagged = [];
	for (const song of songsResult.value) {
		if (song.genres.length > 0) genres.set(song.id, song.genres);
		else untagged.push(song);
	}
	const cached = genres.size;

	const byArtistId = await lookupLocalGenres(
		untagged.flatMap((song) => song.artist_ids.slice(0, 1)),
	);
	const unmatched = untagged.filter(
		(song) => !byArtistId.has(song.artist_ids[0] ?? ""),
	);
	const byArtistName = await lookupDiscogsGenres(
		unmatched.flatMap((song) => song.artists.slice(0, 1)),
	);

	const updates: Array<{ songId: string; genres: string[] }> = [];
	for (const song of untagged) {
		const found = (
			byArtistId.get(song.artist_ids[0] ?? "") ??
			byArtistName.get(song.artists[0] ?? "")
		)?.slice(0, MAX_GENRES);
		if (!found) continue;
		updates.push({ songId: song.id, genres: found });
		genres.set(song.id, found);
	}

	const updateResult = await updateGenresBatch(updates);
	if (Result.isError(updateResult)) return Result.err(updateResult.error);

	// A requested id with no song row counts as not found too.
	const notFound = new Set(songIds.filter((id) => !genres.has(id)));
	return Result.ok({
		genres,
		notFound,
		stats: {
			total: songIds.length,
			cached,
			tagged: updates.length,
			notFound: notFound.size,
		},
	});
}
