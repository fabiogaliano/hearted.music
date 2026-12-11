import { Result } from "better-result";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { getByIds, updateGenresBatch, lookupLocalGenres, lookupDiscogsGenres } =
	vi.hoisted(() => ({
		getByIds: vi.fn(),
		updateGenresBatch: vi.fn(),
		lookupLocalGenres: vi.fn(),
		lookupDiscogsGenres: vi.fn(),
	}));

vi.mock("@/lib/domains/library/songs/queries", () => ({
	getByIds,
	updateGenresBatch,
}));
// bun:sqlite only exists in the worker runtime.
vi.mock("../local-lookup", () => ({ lookupLocalGenres }));
vi.mock("../discogs-lookup", () => ({ lookupDiscogsGenres }));

import { tagGenres } from "../service";

const song = (id: string, artistIds: string[], genres: string[] = []) => ({
	id,
	artist_ids: artistIds,
	artists: artistIds.map((artistId) => `name of ${artistId}`),
	genres,
});

beforeEach(() => {
	vi.clearAllMocks();
	updateGenresBatch.mockResolvedValue(Result.ok(undefined));
	lookupDiscogsGenres.mockResolvedValue(new Map());
});

describe("tagGenres", () => {
	it("tags untagged songs from their primary artist and leaves tagged songs alone", async () => {
		getByIds.mockResolvedValue(
			Result.ok([
				song("tagged", ["artist-a"], ["grunge"]),
				song("fresh", ["artist-b", "featured-artist"]),
				song("unknown-artist", ["artist-c"]),
				song("no-artist", []),
			]),
		);
		lookupLocalGenres.mockResolvedValue(
			new Map([
				["artist-b", ["hip-hop", "trap", "southern hip-hop", "rap"]],
				["featured-artist", ["pop"]],
			]),
		);

		const result = await tagGenres([
			"tagged",
			"fresh",
			"unknown-artist",
			"no-artist",
		]);

		expect(result).toBeOk();
		if (!Result.isOk(result)) return;
		// Only the primary artist is looked up, and the column holds at most 3.
		expect(lookupLocalGenres).toHaveBeenCalledWith(["artist-b", "artist-c"]);
		expect(updateGenresBatch).toHaveBeenCalledWith([
			{ songId: "fresh", genres: ["hip-hop", "trap", "southern hip-hop"] },
		]);
		expect(result.value.genres).toEqual(
			new Map([
				["tagged", ["grunge"]],
				["fresh", ["hip-hop", "trap", "southern hip-hop"]],
			]),
		);
		expect(result.value.notFound).toEqual(
			new Set(["unknown-artist", "no-artist"]),
		);
		expect(result.value.stats).toEqual({
			total: 4,
			cached: 1,
			tagged: 1,
			notFound: 2,
		});
	});

	it("asks Discogs by artist name only for songs MusicBrainz could not tag, and MusicBrainz wins when both know the artist", async () => {
		getByIds.mockResolvedValue(
			Result.ok([
				song("in-musicbrainz", ["artist-a"]),
				song("discogs-only", ["artist-b"]),
				song("in-neither", ["artist-c"]),
			]),
		);
		lookupLocalGenres.mockResolvedValue(new Map([["artist-a", ["grunge"]]]));
		lookupDiscogsGenres.mockResolvedValue(
			new Map([
				["name of artist-a", ["disco"]],
				["name of artist-b", ["hip-hop", "trap"]],
			]),
		);

		const result = await tagGenres([
			"in-musicbrainz",
			"discogs-only",
			"in-neither",
		]);

		expect(lookupDiscogsGenres).toHaveBeenCalledWith([
			"name of artist-b",
			"name of artist-c",
		]);
		expect(updateGenresBatch).toHaveBeenCalledWith([
			{ songId: "in-musicbrainz", genres: ["grunge"] },
			{ songId: "discogs-only", genres: ["hip-hop", "trap"] },
		]);
		expect(result).toBeOk();
		if (!Result.isOk(result)) return;
		expect(result.value.notFound).toEqual(new Set(["in-neither"]));
	});

	it("fails the batch when the genres cannot be saved, so the stage retries it", async () => {
		getByIds.mockResolvedValue(Result.ok([song("fresh", ["artist-b"])]));
		lookupLocalGenres.mockResolvedValue(new Map([["artist-b", ["pop"]]]));
		updateGenresBatch.mockResolvedValue(
			Result.err({ message: "connection refused" }),
		);

		expect(await tagGenres(["fresh"])).toBeErr();
	});
});
