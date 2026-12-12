/**
 * Reuse of raw reranker scores across match refreshes.
 *
 * A refresh reranks every stored pair of an account, and most pairs are the
 * same texts as in the previous refresh. A score depends only on the model,
 * the instruction, the query text and the document text, so it is stored under
 * a hash of those four and only pairs never seen before reach the provider.
 *
 * The cache is an optimisation: when it can't be read or written the rerank
 * still runs, it just pays for every pair.
 */

import { createHash } from "node:crypto";
import { Result } from "better-result";
import { createAdminSupabaseClient } from "@/lib/data/client";
import { getMlProvider } from "@/lib/integrations/providers/factory";
import type { RerankerService } from "@/lib/integrations/reranker/service";
import { log } from "@/lib/observability/logger";
import type { DbError } from "@/lib/shared/errors/database";
import { fromSupabaseMany } from "@/lib/shared/utils/result-wrappers/supabase";

export function rerankScoreKey(input: {
	model: string;
	instruction: string;
	query: string;
	document: string;
}): string {
	return (
		createHash("sha256")
			.update(
				JSON.stringify([
					input.model,
					input.instruction,
					input.query,
					input.document,
				]),
			)
			.digest("hex")
			// 128 bits is plenty against collisions and keeps a full batch of keys
			// well inside the request-URL limit.
			.slice(0, 32)
	);
}

async function getRerankScores(
	cacheKeys: string[],
): Promise<Result<Map<string, number>, DbError>> {
	if (cacheKeys.length === 0) return Result.ok(new Map());
	const supabase = createAdminSupabaseClient();
	const rows = await fromSupabaseMany<{ cache_key: string; score: number }>(
		supabase
			.from("rerank_score")
			.select("cache_key, score")
			.in("cache_key", cacheKeys)
			.limit(cacheKeys.length),
	);
	if (Result.isError(rows)) return Result.err(rows.error);
	return Result.ok(
		new Map(rows.value.map((row) => [row.cache_key, row.score])),
	);
}

async function saveRerankScores(
	rows: Array<{ cache_key: string; score: number }>,
): Promise<Result<null, DbError>> {
	if (rows.length === 0) return Result.ok(null);
	const supabase = createAdminSupabaseClient();
	// Two workers scoring the same pair write the same value, so the loser of
	// the race is dropped rather than treated as a conflict.
	const result = await fromSupabaseMany<{ cache_key: string }>(
		supabase
			.from("rerank_score")
			.upsert(rows, { onConflict: "cache_key", ignoreDuplicates: true })
			.select("cache_key"),
	);
	if (Result.isError(result)) return Result.err(result.error);
	return Result.ok(null);
}

/** Wraps a reranker so pairs it has scored before are answered from the cache. */
export function withRerankScoreCache(
	service: RerankerService,
): Pick<RerankerService, "rerank"> {
	return {
		rerank: async (query, candidates, options) => {
			const provider = getMlProvider();
			const model =
				service.getConfig().model ??
				(Result.isOk(provider)
					? provider.value.getMetadata().rerankerModel
					: undefined);
			// Without a model name the key couldn't tell two models' scores apart.
			if (!model) return service.rerank(query, candidates, options);

			const instruction =
				options?.instruction ?? service.getConfig().instruction;
			const keyByDocument = new Map(
				candidates.map((candidate) => [
					candidate.document,
					rerankScoreKey({
						model,
						instruction,
						query,
						document: candidate.document,
					}),
				]),
			);

			const knownScores = new Map<string, number>();
			const cached = await getRerankScores([...keyByDocument.values()]);
			if (Result.isError(cached)) {
				log.warn("rerank-cache:read-failed", { error: cached.error.message });
			} else {
				for (const [document, key] of keyByDocument) {
					const score = cached.value.get(key);
					if (score !== undefined) knownScores.set(document, score);
				}
			}

			const result = await service.rerank(query, candidates, {
				...options,
				knownScores,
			});
			if (Result.isError(result)) return result;

			const saved = await saveRerankScores(
				[...result.value.freshScores].flatMap(([document, score]) => {
					const key = keyByDocument.get(document);
					return key ? [{ cache_key: key, score }] : [];
				}),
			);
			if (Result.isError(saved)) {
				log.warn("rerank-cache:write-failed", { error: saved.error.message });
			}
			return result;
		},
	};
}
