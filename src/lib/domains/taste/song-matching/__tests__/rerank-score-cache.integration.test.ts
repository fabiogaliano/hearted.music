/**
 * Rerank score cache — the real reranker service and the real rerank_score
 * table, with only the paid provider call faked. What matters is which
 * documents reach the provider, and that a cached score ranks exactly like a
 * fresh one.
 *
 * Runs against the local Supabase Postgres only — auto-skipped when SUPABASE_URL
 * is not the local URL so CI without a local stack is unaffected.
 */

import { Result } from "better-result";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { MLProvider } from "@/lib/integrations/providers/ports";

vi.mock("@/lib/integrations/providers/factory", () => ({
	getMlProvider: vi.fn(),
}));

import { withRerankScoreCache } from "@/lib/domains/taste/song-matching/rerank-score-cache";
import { getMlProvider } from "@/lib/integrations/providers/factory";
import { RerankerService } from "@/lib/integrations/reranker/service";

const SUPABASE_URL = process.env.SUPABASE_URL ?? "";
const IS_LOCAL =
	SUPABASE_URL.startsWith("http://127.0.0.1") &&
	(process.env.SUPABASE_SERVICE_ROLE_KEY ?? "").length > 0;

// Scores by document text, so a document's score is the same whichever batch it is sent in.
const PROVIDER_SCORES: Record<string, number> = {
	"calm piano": 0.9,
	"loud metal": 0.1,
	"soft guitar": 0.7,
};

const sentToProvider: string[][] = [];

function fakeProvider(model: string): MLProvider {
	return {
		rerank: async (_query: string, documents: string[]) => {
			sentToProvider.push(documents);
			return Result.ok({
				scores: documents.map((document, index) => ({
					index,
					score: PROVIDER_SCORES[document.split("#")[0]] ?? 0.5,
				})),
				model,
			});
		},
		embed: vi.fn(),
		isAvailable: async () => true,
		getMetadata: () => ({ rerankerModel: model }),
	} as unknown as MLProvider;
}

describe.skipIf(!IS_LOCAL)("withRerankScoreCache", () => {
	// A fresh suffix per test keeps runs from seeing each other's cached rows.
	let run: string;
	const candidates = (names: string[]) =>
		names.map((name, index) => ({
			id: name,
			score: 0.6 - index * 0.01,
			document: `${name}#${run}`,
		}));

	beforeEach(() => {
		run = crypto.randomUUID();
		sentToProvider.length = 0;
		vi.mocked(getMlProvider).mockReturnValue(
			Result.ok(fakeProvider("model-a")),
		);
	});

	it("regression: a refresh pays only for pairs it has not scored before (291M reranker tokens in two days, because every refresh rescored the whole library)", async () => {
		const reranker = withRerankScoreCache(new RerankerService());
		const query = `quiet evening#${run}`;

		const first = await reranker.rerank(
			query,
			candidates(["calm piano", "loud metal"]),
		);
		const second = await reranker.rerank(
			query,
			candidates(["calm piano", "loud metal", "soft guitar"]),
		);
		const third = await reranker.rerank(
			query,
			candidates(["calm piano", "loud metal", "soft guitar"]),
		);

		expect(sentToProvider).toEqual([
			[`calm piano#${run}`, `loud metal#${run}`],
			[`soft guitar#${run}`],
		]);
		expect(first).toBeOk();
		expect(second).toBeOk();
		expect(third).toBeOk();
		if (!Result.isOk(second) || !Result.isOk(third)) return;
		// Cached scores must rank and blend exactly like the fresh ones did.
		expect(third.value.candidates).toEqual(second.value.candidates);
		expect(third.value.candidates.map((c) => c.id)).toEqual([
			"calm piano",
			"soft guitar",
			"loud metal",
		]);
		expect(third.value.candidates[0].metadata?.rerank_score).toBe(0.9);
	});

	it("does not reuse a score across a different query, instruction or model", async () => {
		const reranker = withRerankScoreCache(new RerankerService());
		const one = candidates(["calm piano"]);
		await reranker.rerank(`quiet evening#${run}`, one);

		await reranker.rerank(`gym session#${run}`, one);
		await reranker.rerank(`quiet evening#${run}`, one, {
			instruction: "a different instruction",
		});
		vi.mocked(getMlProvider).mockReturnValue(
			Result.ok(fakeProvider("model-b")),
		);
		await reranker.rerank(`quiet evening#${run}`, one);

		expect(sentToProvider).toHaveLength(4);
	});
});
