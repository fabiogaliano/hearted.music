/**
 * RerankerService - Cross-encoder reranking for match refinement.
 *
 * Responsibilities:
 * - Rerank candidate matches using DeepInfra's cross-encoder
 * - Blend reranker scores with original scores
 * - Graceful degradation when reranking fails
 *
 * Uses:
 * - DeepInfraService for reranking API calls
 *
 * This implements stage-2 of a two-stage matching pipeline:
 * 1. Stage 1: Fast embedding similarity to get top-N candidates
 * 2. Stage 2: Cross-encoder reranking of top-N for better precision
 */

import { Result } from "better-result";
import { z } from "zod";
import { getMlProvider } from "@/lib/integrations/providers/factory";
import { DEFAULT_RERANK_INSTRUCTION } from "@/lib/integrations/providers/types";
import type { MLProviderError } from "@/lib/shared/errors/domain/ml";

// ============================================================================
// Zod Schemas (single source of truth)
// ============================================================================

/** Configuration for reranking operations */
const RerankerConfigSchema = z.object({
	/** Number of top candidates to rerank (default: 50) */
	topN: z.number().min(1).max(100).default(50),
	/** Weight for blending reranker score with original score (0-1, default: 0.3) */
	blendWeight: z.number().min(0).max(1).default(0.3),
	/** Minimum original score to consider for reranking (default: 0.2) */
	minScoreThreshold: z.number().min(0).max(1).default(0.2),
	/** Reranker model id override — undefined means provider default */
	model: z.string().optional(),
	/** Task-specific instruction forwarded to the provider */
	instruction: z.string().default(DEFAULT_RERANK_INSTRUCTION),
});
type RerankerConfig = z.infer<typeof RerankerConfigSchema>;

/** Default reranker configuration */
export const DEFAULT_RERANKER_CONFIG: RerankerConfig = {
	topN: 50,
	blendWeight: 0.3,
	minScoreThreshold: 0.2,
	instruction: DEFAULT_RERANK_INSTRUCTION,
};

/** A match candidate with score */
const MatchCandidateSchema = z.object({
	id: z.string(),
	score: z.number(),
	document: z.string(),
	metadata: z.record(z.string(), z.unknown()).optional(),
});
export type MatchCandidate = z.infer<typeof MatchCandidateSchema>;

/** Statistics about the reranking operation */
const RerankStatsSchema = z.object({
	originalTopScore: z.number(),
	rerankTopScore: z.number(),
	scoreShift: z.number(),
});

/** Result of a reranking operation */
const RerankResultSchema = z.object({
	/** Reranked candidates with blended scores */
	candidates: z.array(MatchCandidateSchema),
	/** Whether reranking was actually performed */
	reranked: z.boolean(),
	/** Number of candidates that were reranked */
	rerankedCount: z.number(),
	/** Statistics about the reranking operation */
	stats: RerankStatsSchema,
	/** Raw scores the provider returned in this call, by document text */
	freshScores: z.map(z.string(), z.number()),
});
type RerankResult = z.infer<typeof RerankResultSchema>;

type RerankerServiceError = MLProviderError;

// ============================================================================
// Service
// ============================================================================

export class RerankerService {
	private config: RerankerConfig;

	constructor(config: Partial<RerankerConfig> = {}) {
		// Validate and apply defaults via Zod
		this.config = RerankerConfigSchema.parse({
			...DEFAULT_RERANKER_CONFIG,
			...config,
		});
	}

	/**
	 * Reranks candidates based on their relevance to a query.
	 *
	 * @param query - The query text (e.g., playlist profile)
	 * @param candidates - Candidates from stage-1 matching
	 * @param options - Per-call overrides; never mutates shared service config.
	 *   `knownScores` holds raw scores already obtained for this query and
	 *   instruction, by document text; those documents are not sent again.
	 * @returns Reranked candidates with blended scores
	 */
	async rerank(
		query: string,
		candidates: MatchCandidate[],
		options?: {
			instruction?: string;
			knownScores?: ReadonlyMap<string, number>;
		},
	): Promise<Result<RerankResult, RerankerServiceError>> {
		// Per-call instruction wins over the service default when provided.
		// This intentionally does NOT write back to this.config so concurrent or
		// sequential calls from other orientations keep their own defaults.
		const effectiveInstruction =
			options?.instruction ?? this.config.instruction;
		// Guard: no candidates
		if (candidates.length === 0) {
			return Result.ok(this.createEmptyResult());
		}

		// Guard: empty query
		if (!query?.trim()) {
			return Result.ok(this.createSkippedResult(candidates));
		}

		// Filter candidates above minimum threshold
		const eligibleCandidates = candidates.filter(
			(c) => c.score >= this.config.minScoreThreshold,
		);

		// Guard: no candidates above threshold
		if (eligibleCandidates.length === 0) {
			return Result.ok(this.createSkippedResult(candidates));
		}

		// Take top-N for reranking
		const topN = Math.min(this.config.topN, eligibleCandidates.length);
		const toRerank = eligibleCandidates.slice(0, topN);
		const notReranked = candidates.slice(topN);

		const knownScores = options?.knownScores;
		const documents = [
			...new Set(
				toRerank
					.map((c) => c.document)
					.filter((document) => !knownScores?.has(document)),
			),
		];

		const freshScores = new Map<string, number>();
		if (documents.length > 0) {
			const providerResult = getMlProvider();
			if (Result.isError(providerResult)) {
				// Provider unavailable: graceful degradation - return original order.
				// Logged because silent degradation previously hid a dead reranker.
				console.warn(
					`[reranker] ML provider unavailable — returning original order: ${providerResult.error.message}`,
				);
				return Result.ok(this.createSkippedResult(candidates));
			}

			// Call provider reranker — thread config fields so they reach the model
			const rerankResult = await providerResult.value.rerank(query, documents, {
				instruction: effectiveInstruction,
				model: this.config.model,
			});

			if (Result.isError(rerankResult)) {
				// Graceful degradation: return original order — but never silently.
				console.warn(
					`[reranker] provider rerank failed — returning original order: ${rerankResult.error.message}`,
				);
				return Result.ok(this.createSkippedResult(candidates));
			}

			for (const score of rerankResult.value.scores) {
				const document = documents[score.index];
				if (document !== undefined) freshScores.set(document, score.score);
			}
		}

		// Apply blended scores to reranked candidates
		const rerankedCandidates: MatchCandidate[] = toRerank.map((candidate) => {
			const rerankScore =
				knownScores?.get(candidate.document) ??
				freshScores.get(candidate.document) ??
				0.5;
			const blendedScore = this.blendScores(candidate.score, rerankScore);

			return {
				...candidate,
				score: blendedScore,
				metadata: {
					...candidate.metadata,
					rerank_score: rerankScore,
					original_score: candidate.score,
				},
			};
		});

		// Combine reranked (sorted by blended score) + not reranked
		const allCandidates = [
			...rerankedCandidates.toSorted((a, b) => b.score - a.score),
			...notReranked,
		];

		// Calculate stats
		const originalTopScore = candidates[0]?.score ?? 0;
		const rerankTopScore = allCandidates[0]?.score ?? 0;

		return Result.ok({
			candidates: allCandidates,
			reranked: true,
			rerankedCount: topN,
			stats: {
				originalTopScore,
				rerankTopScore,
				scoreShift: rerankTopScore - originalTopScore,
			},
			freshScores,
		});
	}

	/**
	 * Checks if the reranker service is available.
	 */
	async isAvailable(): Promise<boolean> {
		const providerResult = getMlProvider();
		if (Result.isError(providerResult)) {
			return false;
		}
		return providerResult.value.isAvailable();
	}

	/**
	 * Updates the reranker configuration.
	 */
	updateConfig(config: Partial<RerankerConfig>): void {
		this.config = { ...this.config, ...config };
	}

	/**
	 * Gets the current configuration.
	 */
	getConfig(): RerankerConfig {
		return { ...this.config };
	}

	// ============================================================================
	// Private Helpers
	// ============================================================================

	/**
	 * Blends original score with reranker score.
	 *
	 * Formula: blended = (1 - weight) * original + weight * reranker
	 *
	 * With default weight=0.3:
	 *   - 70% of original score is preserved
	 *   - 30% comes from cross-encoder reranking
	 */
	private blendScores(originalScore: number, rerankScore: number): number {
		return (
			(1 - this.config.blendWeight) * originalScore +
			this.config.blendWeight * rerankScore
		);
	}

	/**
	 * Creates an empty result when there are no candidates.
	 */
	private createEmptyResult(): RerankResult {
		return {
			candidates: [],
			reranked: false,
			rerankedCount: 0,
			stats: {
				originalTopScore: 0,
				rerankTopScore: 0,
				scoreShift: 0,
			},
			freshScores: new Map(),
		};
	}

	/**
	 * Creates a skipped result when reranking was not performed.
	 */
	private createSkippedResult(candidates: MatchCandidate[]): RerankResult {
		const topScore = candidates[0]?.score ?? 0;
		return {
			candidates,
			reranked: false,
			rerankedCount: 0,
			stats: {
				originalTopScore: topScore,
				rerankTopScore: topScore,
				scoreShift: 0,
			},
			freshScores: new Map(),
		};
	}
}
