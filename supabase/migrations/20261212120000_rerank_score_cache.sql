-- Cache of raw reranker scores.
--
-- A pure memoization of (model, instruction, query text, document text) ->
-- score. A match refresh reranks every stored pair of the account, and most
-- pairs are unchanged from the previous refresh, so without this each refresh
-- pays the provider again for scores it already has. The key is a hash of all
-- four inputs: changed song or playlist text, a new instruction or a new model
-- each miss the cache instead of serving a stale score.
--
-- Worker-written via the service role; deny-all RLS like annotation_distillation.

create table "public"."rerank_score" (
    "cache_key"  text not null,
    "score"      double precision not null,
    "created_at" timestamptz not null default now(),
    constraint "rerank_score_pkey" primary key ("cache_key")
);

alter table "public"."rerank_score" enable row level security;

create policy "rerank_score_deny_all"
    on "public"."rerank_score"
    as permissive
    for all
    to public
    using (false);
