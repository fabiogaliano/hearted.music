-- Close anonymous access to three audio-feature backfill RPCs, and restore the
-- default that should have prevented it.
--
-- They are SECURITY DEFINER with no auth check of their own, meant for the
-- worker's service_role client only. Their migrations only GRANT EXECUTE to
-- service_role and rely on 20260526091500 to keep PUBLIC off new functions.
-- But on prod that migration's global default
--   alter default privileges for role postgres revoke execute on functions from public
-- was no longer in effect (no global pg_default_acl row for postgres; cause
-- unknown, nothing in this repo removes it). So settle/mark (re-created with new
-- signatures in 20260616120000 / 20260701120000) and repend (added in
-- 20260701130000) got PUBLIC EXECUTE, and anon could call them through
-- /rest/v1/rpc with the public anon key. Older functions such as the
-- 20260615130000 cohort are unaffected: they were created while the default held.
--
-- Already applied by hand on prod 2026-12-28. Every statement is idempotent,
-- so this replays safely. service_role keeps its explicit grants.

REVOKE EXECUTE ON FUNCTION public.mark_audio_feature_backfill_manual_needed(uuid, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.repend_audio_feature_backfill_job(uuid, text, integer, text, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.settle_audio_feature_backfill_job(uuid, text, uuid, text, jsonb, text, text, text, text, text, text, integer, text, text, integer, real, jsonb, jsonb, real[], jsonb, jsonb, jsonb) FROM PUBLIC, anon, authenticated;

-- Re-assert the global default from 20260526091500 so future postgres-owned
-- functions are not callable by PUBLIC (and so anon/authenticated) by default.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
