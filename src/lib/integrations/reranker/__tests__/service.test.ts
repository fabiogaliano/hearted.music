/**
 * RerankerService.rerank — instruction override tests (MSR-13).
 *
 * Verifies that a per-call instruction override is forwarded to the provider
 * without mutating the shared service config, so concurrent and sequential
 * calls with different instructions don't contaminate each other.
 */

import { Result } from "better-result";
import { describe, expect, it, vi } from "vite-plus/test";
import type { MLProvider } from "@/lib/integrations/providers/ports";
import { DEFAULT_RERANK_INSTRUCTION } from "@/lib/integrations/providers/types";

vi.mock("@/lib/integrations/providers/factory", () => ({
	getMlProvider: vi.fn(),
}));

import { getMlProvider } from "@/lib/integrations/providers/factory";
import {
	DEFAULT_RERANKER_CONFIG,
	RerankerService,
} from "@/lib/integrations/reranker/service";

function makeMockProvider(capturedInstructions: string[]): MLProvider {
	return {
		rerank: vi
			.fn()
			.mockImplementation(
				async (
					_query: string,
					documents: string[],
					opts?: { instruction?: string },
				) => {
					capturedInstructions.push(opts?.instruction ?? "");
					return Result.ok({
						scores: documents.map((_, i) => ({ index: i, score: 0.5 })),
						model: "mock-reranker",
					});
				},
			),
		embed: vi.fn(),
		isAvailable: vi.fn().mockResolvedValue(true),
		getMetadata: vi.fn(),
	} as unknown as MLProvider;
}

describe("RerankerService.rerank — instruction override", () => {
	it("uses the default config instruction when no override is provided", async () => {
		const captured: string[] = [];
		vi.mocked(getMlProvider).mockReturnValue(
			Result.ok(makeMockProvider(captured)),
		);

		const service = new RerankerService();
		const candidates = [{ id: "c1", score: 0.8, document: "doc one" }];
		await service.rerank("query", candidates);

		expect(captured).toEqual([DEFAULT_RERANK_INSTRUCTION]);
	});

	it("forwards the override instruction to the provider", async () => {
		const captured: string[] = [];
		vi.mocked(getMlProvider).mockReturnValue(
			Result.ok(makeMockProvider(captured)),
		);

		const service = new RerankerService();
		const candidates = [{ id: "c1", score: 0.8, document: "doc one" }];
		await service.rerank("query", candidates, {
			instruction: "custom override instruction",
		});

		expect(captured).toEqual(["custom override instruction"]);
	});

	it("does NOT mutate shared config after an override call", async () => {
		const captured: string[] = [];
		vi.mocked(getMlProvider).mockReturnValue(
			Result.ok(makeMockProvider(captured)),
		);

		const service = new RerankerService();
		const candidates = [{ id: "c1", score: 0.8, document: "doc" }];

		await service.rerank("q", candidates, { instruction: "override" });

		// Config must be unchanged after the override call
		expect(service.getConfig().instruction).toBe(
			DEFAULT_RERANKER_CONFIG.instruction,
		);
	});

	it("sequential calls each use their own instruction independently", async () => {
		const captured: string[] = [];
		vi.mocked(getMlProvider).mockReturnValue(
			Result.ok(makeMockProvider(captured)),
		);

		const service = new RerankerService();
		const candidates = [{ id: "c1", score: 0.8, document: "doc" }];

		await service.rerank("q", candidates, { instruction: "instruction-A" });
		await service.rerank("q", candidates, { instruction: "instruction-B" });
		await service.rerank("q", candidates); // no override — falls back to default

		expect(captured).toEqual([
			"instruction-A",
			"instruction-B",
			DEFAULT_RERANK_INSTRUCTION,
		]);
	});
});

describe("RerankerService.rerank — known scores", () => {
	it("sends only documents without a known score and blends both kinds the same way", async () => {
		const rerank = vi.fn(async (_query: string, documents: string[]) =>
			Result.ok({
				scores: documents.map((_, index) => ({ index, score: 0.2 })),
				model: "mock-reranker",
			}),
		);
		vi.mocked(getMlProvider).mockReturnValue(
			Result.ok({ rerank } as unknown as MLProvider),
		);

		const result = await new RerankerService().rerank(
			"query",
			[
				{ id: "known", score: 0.5, document: "doc known" },
				{ id: "fresh", score: 0.5, document: "doc fresh" },
			],
			{ knownScores: new Map([["doc known", 0.8]]) },
		);

		expect(rerank.mock.calls.map((call) => call[1])).toEqual([["doc fresh"]]);
		expect(result).toBeOk();
		if (!Result.isOk(result)) return;
		// blended = 0.7 * original + 0.3 * reranker
		expect(result.value.candidates.map((c) => [c.id, c.score])).toEqual([
			["known", 0.7 * 0.5 + 0.3 * 0.8],
			["fresh", 0.7 * 0.5 + 0.3 * 0.2],
		]);
		expect(result.value.freshScores).toEqual(new Map([["doc fresh", 0.2]]));
	});

	it("does not need the provider when every score is known", async () => {
		vi.mocked(getMlProvider).mockReturnValue(
			Result.err(new Error("no provider")) as never,
		);

		const result = await new RerankerService().rerank(
			"query",
			[{ id: "known", score: 0.5, document: "doc known" }],
			{ knownScores: new Map([["doc known", 0.8]]) },
		);

		expect(result).toBeOk();
		if (!Result.isOk(result)) return;
		expect(result.value.reranked).toBe(true);
	});
});
