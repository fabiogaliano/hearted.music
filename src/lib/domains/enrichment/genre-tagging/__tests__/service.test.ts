import { Result } from "better-result";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { getByIds, updateGenresBatch, lookupLocalGenres } = vi.hoisted(() => ({
	getByIds: vi.fn(),
	updateGenresBatch: vi.fn(),
	lookupLocalGenres: vi.fn(),
}));

vi.mock("@/lib/domains/library/songs/queries", () => ({
	getByIds,
	updateGenresBatch,
}));
// bun:sqlite only exists in the worker runtime.
vi.mock("../local-lookup", () => ({ lookupLocalGenres }));

import { tagGenres } from "../service";

const song = (id: string, artistIds: string[], genres: string[] = []) => ({
	id,
	artist_ids: artistIds,
	genres,
});

beforeEach(() => {
	vi.clearAllMocks();
	updateGenresBatch.mockResolvedValue(Result.ok(undefined));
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

	it("fails the batch when the genres cannot be saved, so the stage retries it", async () => {
		getByIds.mockResolvedValue(Result.ok([song("fresh", ["artist-b"])]));
		lookupLocalGenres.mockResolvedValue(new Map([["artist-b", ["pop"]]]));
		updateGenresBatch.mockResolvedValue(
			Result.err({ message: "connection refused" }),
		);

		expect(await tagGenres(["fresh"])).toBeErr();
	});
});
