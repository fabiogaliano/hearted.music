import { Result } from "better-result";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { GenreBatchResult } from "@/lib/domains/enrichment/genre-tagging/service";
import type { Song } from "@/lib/domains/library/songs/queries";
import type { PipelineBatch } from "../batch";
import { FAILURE_CODES } from "../failure-policy";
import type { EnrichmentContext } from "../types";

const mockTagGenres = vi.fn();

vi.mock("@/lib/domains/enrichment/genre-tagging/service", () => ({
	tagGenres: (...args: unknown[]) => mockTagGenres(...args),
}));

vi.mock("@/lib/platform/jobs/item-failures", () => ({
	resolveJobStageFailures: vi.fn().mockResolvedValue(Result.ok(0)),
}));

vi.mock("../record-failure", () => ({
	recordStageFailure: vi.fn().mockResolvedValue(Result.ok(undefined)),
}));

import { resolveJobStageFailures } from "@/lib/platform/jobs/item-failures";
import { recordStageFailure } from "../record-failure";
import { runGenreTagging } from "../stages/genre-tagging";

function makeSong(id: string, genres: string[] = []): Song {
	return {
		id,
		name: `track-${id}`,
		artists: ["artist"],
		artist_ids: [],
		album_id: null,
		album_name: "album",
		genres,
		created_at: "2026-01-01T00:00:00Z",
		updated_at: "2026-01-01T00:00:00Z",
		duration_ms: null,
		release_year: null,
		release_year_checked_at: null,
		vocal_gender: null,
		language: null,
		language_confidence: null,
		language_secondary: null,
		language_checked_at: null,
		image_url: null,
		spotify_id: `spotify-${id}`,
	};
}

function makeBatch(
	ids: string[],
	opts?: { cachedIds?: string[] },
): PipelineBatch {
	const cachedSet = new Set(opts?.cachedIds ?? []);
	return {
		songIds: ids,
		songs: ids.map((id) =>
			makeSong(id, cachedSet.has(id) ? ["rock", "indie"] : []),
		),
		spotifyIdBySongId: new Map(ids.map((id) => [id, `spotify-${id}`])),
	};
}

function makeCtx(): EnrichmentContext {
	return {
		accountId: "account-1",
		embeddingService: {} as EnrichmentContext["embeddingService"],
		jobId: "job-1",
	};
}

function makeBatchResult(overrides: {
	resultIds?: string[];
	notFound?: string[];
}): GenreBatchResult {
	const resultIds = overrides.resultIds ?? [];
	const notFound = new Set(overrides.notFound ?? []);

	return {
		genres: new Map(resultIds.map((id) => [id, ["rock"]])),
		notFound,
		stats: {
			total: resultIds.length + notFound.size,
			cached: 0,
			tagged: resultIds.length,
			notFound: notFound.size,
		},
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	mockTagGenres.mockResolvedValue(Result.ok(makeBatchResult({})));
});

describe("runGenreTagging → StageOutcome", () => {
	it("returns skipped when all songs already have genres", async () => {
		const batch = makeBatch(["s1", "s2"], { cachedIds: ["s1", "s2"] });

		const outcome = await runGenreTagging(makeCtx(), batch);

		expect(outcome.kind).toBe("skipped");
		expect(outcome.candidateSongIds).toEqual(["s1", "s2"]);
	});

	it("returns attempted with succeededSongIds for fetched genres", async () => {
		mockTagGenres.mockResolvedValue(
			Result.ok(makeBatchResult({ resultIds: ["s1", "s2"] })),
		);

		const outcome = await runGenreTagging(makeCtx(), makeBatch(["s1", "s2"]));

		expect(outcome.kind).toBe("attempted");
		if (outcome.kind !== "attempted") throw new Error("unreachable");
		expect(outcome.succeededSongIds).toEqual(["s1", "s2"]);
		expect(outcome.failures).toEqual([]);
		expect(outcome.attemptedSongIds).toEqual(["s1", "s2"]);
	});

	it("returns attempted with succeededSongIds for cached genres (from service cache)", async () => {
		mockTagGenres.mockResolvedValue(
			Result.ok({
				genres: new Map([["s1", ["rock"]]]),
				notFound: new Set(),
				stats: { total: 1, cached: 1, tagged: 0, notFound: 0 },
			}),
		);

		const outcome = await runGenreTagging(makeCtx(), makeBatch(["s1"]));

		expect(outcome.kind).toBe("attempted");
		if (outcome.kind !== "attempted") throw new Error("unreachable");
		expect(outcome.succeededSongIds).toEqual(["s1"]);
		expect(outcome.failures).toEqual([]);
	});

	it("converts source not found to SOURCE_NOT_FOUND StageFailure descriptors", async () => {
		mockTagGenres.mockResolvedValue(
			Result.ok(makeBatchResult({ notFound: ["s1"] })),
		);

		const outcome = await runGenreTagging(makeCtx(), makeBatch(["s1"]));

		expect(outcome.kind).toBe("attempted");
		if (outcome.kind !== "attempted") throw new Error("unreachable");
		expect(outcome.failures).toEqual([
			{
				songId: "s1",
				failureCode: FAILURE_CODES.SOURCE_NOT_FOUND,
				message: "No genre data found for the song's artist",
			},
		]);
	});

	it("converts batch-wide DB failure to per-candidate PROVIDER_TRANSIENT failures", async () => {
		mockTagGenres.mockResolvedValue(
			Result.err({ message: "connection refused" }),
		);

		const outcome = await runGenreTagging(
			makeCtx(),
			makeBatch(["s1", "s2", "s3"]),
		);

		expect(outcome.kind).toBe("attempted");
		if (outcome.kind !== "attempted") throw new Error("unreachable");
		expect(outcome.succeededSongIds).toEqual([]);
		expect(outcome.failures).toHaveLength(3);
		expect(outcome.failures[0]).toEqual({
			songId: "s1",
			failureCode: FAILURE_CODES.PROVIDER_TRANSIENT,
			message: "Genre tagging batch failed: connection refused",
		});
		expect(outcome.attemptedSongIds).toEqual(["s1", "s2", "s3"]);
	});

	it("mixes succeeded and failed songs in the same outcome", async () => {
		mockTagGenres.mockResolvedValue(
			Result.ok(makeBatchResult({ resultIds: ["s1"], notFound: ["s2"] })),
		);

		const outcome = await runGenreTagging(makeCtx(), makeBatch(["s1", "s2"]));

		expect(outcome.kind).toBe("attempted");
		if (outcome.kind !== "attempted") throw new Error("unreachable");
		expect(outcome.succeededSongIds).toEqual(["s1"]);
		expect(outcome.failures).toEqual([
			{
				songId: "s2",
				failureCode: FAILURE_CODES.SOURCE_NOT_FOUND,
				message: "No genre data found for the song's artist",
			},
		]);
	});

	it("excludes already-cached songs from attemptedSongIds", async () => {
		mockTagGenres.mockResolvedValue(
			Result.ok(makeBatchResult({ resultIds: ["s2"] })),
		);

		const batch = makeBatch(["s1", "s2"], { cachedIds: ["s1"] });
		const outcome = await runGenreTagging(makeCtx(), batch);

		expect(outcome.kind).toBe("attempted");
		if (outcome.kind !== "attempted") throw new Error("unreachable");
		expect(outcome.candidateSongIds).toEqual(["s1", "s2"]);
		expect(outcome.attemptedSongIds).toEqual(["s2"]);
		expect(outcome.succeededSongIds).toEqual(["s2"]);
	});

	it("does not call resolveJobStageFailures or recordStageFailure directly", async () => {
		mockTagGenres.mockResolvedValue(
			Result.ok(makeBatchResult({ resultIds: ["s1"], notFound: ["s2"] })),
		);

		await runGenreTagging(makeCtx(), makeBatch(["s1", "s2"]));

		expect(resolveJobStageFailures).not.toHaveBeenCalled();
		expect(recordStageFailure).not.toHaveBeenCalled();
	});

	it("throws when the genre lookup fails", async () => {
		mockTagGenres.mockRejectedValue(new Error("lookup database missing"));

		// Throwing is the contract the orchestrator relies on: it wraps this runner
		// in runStageWithAccounting, which catches the throw and expands it to
		// per-candidate failure rows (covered by orchestrator.test.ts).
		await expect(
			runGenreTagging(makeCtx(), makeBatch(["s1", "s2"])),
		).rejects.toThrow("lookup database missing");
	});
});
