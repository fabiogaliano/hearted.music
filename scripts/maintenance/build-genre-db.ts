/**
 * Build the local MusicBrainz genre lookup (SQLite) the worker ships in its
 * image: Spotify artist id -> that artist's genres, most-voted first, already
 * reduced to our whitelist. Input is the MusicBrainz JSON artist dump (one
 * artist per line) on stdin, so nothing is extracted to disk.
 *
 * Regenerate when refreshing the dump (pick the newest folder under
 * https://data.metabrainz.org/pub/musicbrainz/data/json-dumps/):
 *
 *   curl -sSL https://data.metabrainz.org/pub/musicbrainz/data/json-dumps/<date>/artist.tar.xz \
 *     | xz -dc | tar -xOf - mbdump/artist \
 *     | bun run scripts/maintenance/build-genre-db.ts
 *
 * Also rebuild after adding genres to the whitelist: only whitelisted names are
 * stored, so a newly whitelisted genre is absent until then.
 */

import { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import {
	canonicalizeGenre,
	isGenre,
} from "@/lib/integrations/lastfm/whitelist";

const OUT = resolve(
	process.cwd(),
	"src/lib/domains/enrichment/genre-tagging/data/musicbrainz-genres.sqlite",
);
// The service stores 3; the spare two survive a later change to that number.
const MAX_GENRES_PER_ARTIST = 5;
const SPOTIFY_ARTIST_URL = /open\.spotify\.com\/artist\/([A-Za-z0-9]{22})/g;

interface Voted {
	name: string;
	count: number;
}

// MusicBrainz spells genres with spaces ("hip hop") where the whitelist often
// has hyphens ("hip-hop"), and the other way round.
function toWhitelisted(raw: string): string | null {
	const name = raw.toLowerCase().trim();
	for (const candidate of [
		name,
		name.replace(/ /g, "-"),
		name.replace(/-/g, " "),
		name.replace(/hip hop/g, "hip-hop"),
		name.replace(/ music$/, ""),
	]) {
		if (isGenre(candidate)) return canonicalizeGenre(candidate);
	}
	return null;
}

// Curated genres outrank free-form tags; within each, more votes come first.
function topGenres(genres: Voted[], tags: Voted[]): string[] {
	const byVotes = (a: Voted, b: Voted) => b.count - a.count;
	const out: string[] = [];
	for (const { name } of [...genres.sort(byVotes), ...tags.sort(byVotes)]) {
		const genre = toWhitelisted(name);
		if (genre && !out.includes(genre)) out.push(genre);
		if (out.length === MAX_GENRES_PER_ARTIST) break;
	}
	return out;
}

rmSync(OUT, { force: true });
const db = new Database(OUT, { create: true });
db.run(
	"create table artist_genre (spotify_id text primary key, genres text not null) without rowid",
);
// Several MusicBrainz artists can claim one Spotify id; the first one wins.
const insert = db.prepare(
	"insert or ignore into artist_genre (spotify_id, genres) values (?, ?)",
);

const tally = { artists: 0, withSpotify: 0, stored: 0 };

function handle(line: string) {
	if (!line) return;
	tally.artists++;
	const spotifyIds = [...line.matchAll(SPOTIFY_ARTIST_URL)].map((m) => m[1]);
	if (spotifyIds.length === 0) return;
	tally.withSpotify++;

	const artist = JSON.parse(line) as { genres?: Voted[]; tags?: Voted[] };
	const genres = topGenres(artist.genres ?? [], artist.tags ?? []);
	if (genres.length === 0) return;

	const json = JSON.stringify(genres);
	for (const id of new Set(spotifyIds)) {
		tally.stored += insert.run(id, json).changes;
	}
}

// Split on "\n" by hand: line readers also break on U+2028/U+2029, which occur
// unescaped inside the dump's JSON strings.
const decoder = new TextDecoder();
let buffer = "";
db.run("begin");
for await (const chunk of Bun.stdin.stream()) {
	buffer += decoder.decode(chunk, { stream: true });
	let newline = buffer.indexOf("\n");
	while (newline !== -1) {
		handle(buffer.slice(0, newline));
		buffer = buffer.slice(newline + 1);
		newline = buffer.indexOf("\n");
	}
}
handle(buffer);
db.run("commit");
db.run("vacuum");
db.close();

console.log(
	`artists read: ${tally.artists}, with a Spotify link: ${tally.withSpotify}, stored with genres: ${tally.stored} -> ${OUT}`,
);
