-- Close anonymous access to three audio-feature backfill RPCs.
--
-- They are SECURITY DEFINER with no auth check of their own, meant for the
-- worker's service_role client only. Their migrations only GRANT EXECUTE to
-- service_role, but Postgres also gives every new function EXECUTE for PUBLIC:
-- settle/mark were re-created with new signatures in 20260616120000 and
-- 20260701120000 (a new signature is a new function), and repend was added in
-- 20260701130000. So PUBLIC, hence anon and authenticated, could call all three
-- through /rest/v1/rpc with the public anon key.
--
-- Already applied by hand on prod 2026-12-28; REVOKE is idempotent, so this
-- replays safely. service_role keeps its explicit grant.

REVOKE EXECUTE ON FUNCTION public.mark_audio_feature_backfill_manual_needed(uuid, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.repend_audio_feature_backfill_job(uuid, text, integer, text, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.settle_audio_feature_backfill_job(uuid, text, uuid, text, jsonb, text, text, text, text, text, text, integer, text, text, integer, real, jsonb, jsonb, real[], jsonb, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
