import { Result } from "better-result";
import { tagGenres } from "@/lib/domains/enrichment/genre-tagging/service";
import type { PipelineBatch } from "../batch";
import { FAILURE_CODES } from "../failure-policy";
import type { StageFailure, StageOutcome } from "../stage-outcomes";
import type { EnrichmentContext, ReadyResult } from "../types";

const STAGE = "genre_tagging" as const;

function getReadyForGenreTagging(
	batchSongs: PipelineBatch["songs"],
): ReadyResult {
	const ready: string[] = [];
	const done: string[] = [];
	for (const s of batchSongs) {
		if (s.genres && s.genres.length > 0) {
			done.push(s.id);
		} else {
			ready.push(s.id);
		}
	}
	return { ready, notReady: [], done };
}

export async function runGenreTagging(
	_ctx: EnrichmentContext,
	batch: PipelineBatch,
): Promise<StageOutcome> {
	const readiness = getReadyForGenreTagging(batch.songs);

	if (readiness.ready.length === 0) {
		return { kind: "skipped", stage: STAGE, candidateSongIds: batch.songIds };
	}

	const tagResult = await tagGenres(readiness.ready);

	if (Result.isError(tagResult)) {
		return {
			kind: "attempted",
			stage: STAGE,
			candidateSongIds: batch.songIds,
			attemptedSongIds: readiness.ready,
			succeededSongIds: [],
			failures: readiness.ready.map((songId) => ({
				songId,
				failureCode: FAILURE_CODES.PROVIDER_TRANSIENT,
				message: `Genre tagging batch failed: ${tagResult.error.message}`,
			})),
		};
	}

	const succeededSongIds = Array.from(tagResult.value.genres.keys());
	const failures: StageFailure[] = Array.from(
		tagResult.value.notFound,
		(songId) => ({
			songId,
			failureCode: FAILURE_CODES.SOURCE_NOT_FOUND,
			message: "No genre data found for the song's artist",
		}),
	);

	return {
		kind: "attempted",
		stage: STAGE,
		candidateSongIds: batch.songIds,
		attemptedSongIds: readiness.ready,
		succeededSongIds,
		failures,
	};
}
