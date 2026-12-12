-- Re-open songs parked for 30 days because no genre source knew their artist.
-- Run after a new genre source ships (Discogs fallback, Dec 2026: about 1,500
-- parked songs), so they are retried now instead of when the window expires.
-- Resolving the failure row lifts the suppression; the worker's
-- idle-enrichment sweep then schedules genre tagging again, and songs that
-- still have no genres are parked again.
--
--   bun run prod:sql -f scripts/ops/requeue-genre-misses.sql --write
--
-- Idempotent: a second run matches nothing.

UPDATE job_item_failure
SET resolved_at = now()
WHERE is_terminal = FALSE
  AND resolved_at IS NULL
  AND suppress_until > now()
  AND item_type = 'song'
  AND stage = 'genre_tagging'
  AND failure_code = 'source_not_found'
RETURNING id;
