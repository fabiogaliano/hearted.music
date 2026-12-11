/**
 * Build the local Discogs genre lookup (SQLite) the worker ships in its image:
 * artist name -> that artist's genres, already reduced to our whitelist. It is
 * the fallback for artists the MusicBrainz lookup has no genres for.
 *
 * Discogs has no Spotify ids, so the match is by name. To keep a common name
 * from borrowing another artist's genres, only names that belong to exactly
 * one Discogs artist are stored.
 *
 * Inputs are the monthly CC0 dumps listed at https://data.discogs.com/ : the
 * artists file as a path (it is read first, to find the shared names) and the
 * releases XML on stdin (about 11 GB compressed, never extracted to disk):
 *
 *   BASE='https://data.discogs.com/?download=data%2F<year>%2Fdiscogs_<date>'
 *   curl -sSL "${BASE}_artists.xml.gz" -o /tmp/discogs-artists.xml.gz
 *   curl -sSL "${BASE}_releases.xml.gz" | gunzip -c \
 *     | bun run scripts/maintenance/build-discogs-genre-db.ts /tmp/discogs-artists.xml.gz
 *
 * Also rebuild after adding genres to the whitelist: only whitelisted names are
 * stored, so a newly whitelisted genre is absent until then.
 */

import { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { discogsNameKey } from "@/lib/domains/enrichment/genre-tagging/discogs-lookup";
import {
	canonicalizeGenre,
	isGenre,
} from "@/lib/integrations/lastfm/whitelist";

const artistsDumpPath = process.argv[2];
if (!artistsDumpPath) {
	console.error("usage: build-discogs-genre-db.ts <artists.xml.gz>  (releases XML on stdin)");
	process.exit(1);
}

const OUT = resolve(
	process.cwd(),
	"src/lib/domains/enrichment/genre-tagging/data/discogs-genres.sqlite",
);
const WORK = join(tmpdir(), `discogs-genre-tally-${process.pid}.sqlite`);
// The service stores 3; more would grow a file that is already large.
const MAX_GENRES_PER_ARTIST = 3;
// Discogs files compilations under this placeholder artist.
const VARIOUS_ARTISTS_ID = 194;
// A release carries a few broad genres ("Rock") and finer styles ("Shoegaze").
const KIND_GENRE = 0;
const KIND_STYLE = 1;
// Broad genres outside the whitelist ("Funk / Soul", "Non-Music") are still
// counted, so an artist's minor whitelisted genre can't pass for their main one.
const UNLISTED_GENRE = "";

function decodeXml(text: string): string {
	return text
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&");
}

const whitelisted = new Map<string, string | null>();
function toWhitelisted(raw: string): string | null {
	const cached = whitelisted.get(raw);
	if (cached !== undefined) return cached;
	const name = decodeXml(raw).toLowerCase().trim();
	let genre: string | null = null;
	for (const candidate of [
		name,
		name.replace(/ /g, "-"),
		name.replace(/-/g, " "),
		name.replace(/hip hop/g, "hip-hop"),
		name.replace(/ music$/, ""),
		name.replace(/ & /g, " and "),
	]) {
		if (isGenre(candidate)) {
			genre = canonicalizeGenre(candidate);
			break;
		}
	}
	whitelisted.set(raw, genre);
	return genre;
}

// The dumps are one long line, so elements are cut at their closing tag.
async function* elements(stream: ReadableStream<Uint8Array>, closingTag: string) {
	const decoder = new TextDecoder();
	let buffer = "";
	for await (const chunk of stream) {
		buffer += decoder.decode(chunk, { stream: true });
		let end = buffer.indexOf(closingTag);
		while (end !== -1) {
			yield buffer.slice(0, end);
			buffer = buffer.slice(end + closingTag.length);
			end = buffer.indexOf(closingTag);
		}
	}
}

function innerValues(element: string, list: string, item: string): string[] {
	const block = element.match(new RegExp(`<${list}>([\\s\\S]*?)</${list}>`))?.[1];
	if (!block) return [];
	return [...block.matchAll(new RegExp(`<${item}>([^<]*)</${item}>`, "g"))].map(
		(match) => match[1],
	);
}

rmSync(WORK, { force: true });
// name_key is a full 64-bit hash, which a JS number would round.
const work = new Database(WORK, { create: true, safeIntegers: true });
work.run("pragma journal_mode = off");
work.run("pragma synchronous = off");
work.run("create table artist (id integer primary key, name_key integer not null)");
work.run(
	"create table tally (artist_id integer, kind integer, genre text, n integer, primary key (artist_id, kind, genre)) without rowid",
);

// Pass 1: every artist's name, including those with no release of their own,
// since any of them makes the name ambiguous.
const insertArtist = work.prepare("insert or ignore into artist (id, name_key) values (?, ?)");
const gunzip = Bun.spawn(["gunzip", "-c", artistsDumpPath], { stdout: "pipe" });
let artistsRead = 0;
work.run("begin");
for await (const element of elements(gunzip.stdout, "</artist>")) {
	const id = element.match(/<id>(\d+)<\/id>/)?.[1];
	const name = element.match(/<name>([^<]*)<\/name>/)?.[1];
	if (!id || !name) continue;
	// Discogs tells namesakes apart with a numeric suffix: "Nirvana (2)".
	const baseName = decodeXml(name).replace(/ \(\d+\)$/, "");
	insertArtist.run(Number(id), discogsNameKey(baseName));
	artistsRead++;
}
work.run("commit");
if ((await gunzip.exited) !== 0 || artistsRead === 0) {
	console.error(`could not read artists from ${artistsDumpPath}`);
	process.exit(1);
}

// Pass 2: count, per credited artist, how many releases carry each genre.
const countGenre = work.prepare(
	"insert into tally (artist_id, kind, genre, n) values (?, ?, ?, 1) on conflict (artist_id, kind, genre) do update set n = n + 1",
);
let releasesRead = 0;
work.run("begin");
for await (const element of elements(Bun.stdin.stream(), "</release>")) {
	releasesRead++;
	// <artists> holds the main credits; <extraartists> (producers, engineers) follows it.
	const artistIds = new Set(innerValues(element, "artists", "id").map(Number));
	artistIds.delete(VARIOUS_ARTISTS_ID);
	if (artistIds.size === 0) continue;
	const genres = new Set(
		innerValues(element, "genres", "genre").map(
			(raw) => toWhitelisted(raw) ?? UNLISTED_GENRE,
		),
	);
	const styles = new Set(innerValues(element, "styles", "style").map(toWhitelisted));
	for (const artistId of artistIds) {
		for (const genre of genres) countGenre.run(artistId, KIND_GENRE, genre);
		for (const style of styles) if (style) countGenre.run(artistId, KIND_STYLE, style);
	}
}
work.run("commit");

rmSync(OUT, { force: true });
const out = new Database(OUT, { create: true });
out.run("create table genre (id integer primary key, name text not null unique)");
out.run(
	"create table artist_genre (name_key integer primary key, genres blob not null) without rowid",
);
const insertGenre = out.prepare("insert into genre (id, name) values (?, ?)");
const insertRow = out.prepare("insert into artist_genre (name_key, genres) values (?, ?)");

const genreIds = new Map<string, number>();
function genreId(name: string): number {
	let id = genreIds.get(name);
	if (id === undefined) {
		id = genreIds.size + 1;
		genreIds.set(name, id);
		insertGenre.run(id, name);
	}
	return id;
}

interface TallyRow {
	name_key: bigint;
	kind: bigint;
	genre: string;
}

// Measured against songs that already had genres: leading with the artist's
// most common broad genre, then styles, agreed far more often than styles
// alone, where a rare style could outrank what the artist mostly plays.
function rank(rows: TallyRow[]): string[] {
	const broad = rows.filter((row) => Number(row.kind) === KIND_GENRE);
	const styles = rows.filter((row) => Number(row.kind) === KIND_STYLE);
	const ordered = [...broad.slice(0, 1), ...styles, ...broad.slice(1)];
	const genres = new Set(ordered.map((row) => row.genre));
	genres.delete(UNLISTED_GENRE);
	return [...genres].slice(0, MAX_GENRES_PER_ARTIST);
}

let stored = 0;
function store(rows: TallyRow[]) {
	const genres = rank(rows);
	if (genres.length === 0) return;
	const packed = new Uint8Array(genres.length * 2);
	const view = new DataView(packed.buffer);
	genres.forEach((genre, index) => view.setUint16(index * 2, genreId(genre)));
	insertRow.run(rows[0].name_key, packed);
	stored++;
}

out.run("begin");
let current: TallyRow[] = [];
const uniqueNameTallies = work
	.query<TallyRow, []>(
		`select a.name_key, t.kind, t.genre
		 from tally t
		 join artist a on a.id = t.artist_id
		 where a.name_key in (select name_key from artist group by name_key having count(*) = 1)
		 order by a.name_key, t.n desc`,
	)
	.iterate();
for (const row of uniqueNameTallies) {
	if (current.length > 0 && current[0].name_key !== row.name_key) {
		store(current);
		current = [];
	}
	current.push(row);
}
store(current);
out.run("commit");
out.run("vacuum");
out.close();
work.close();
rmSync(WORK, { force: true });

console.log(
	`artists read: ${artistsRead}, releases read: ${releasesRead}, unique names stored with genres: ${stored} -> ${OUT}`,
);
