# Kong → PostgREST keep-alive 502s

## Symptom

A supabase-js write (insert or RPC, i.e. any POST to `/rest/v1/...`) fails with

```
502: An invalid response was received from the upstream server
```

and Kong's log shows, for the same request, one of:

```
upstream prematurely closed connection while reading response header from upstream
recv() failed (104: Connection reset by peer) while reading response header from upstream
```

Rare. The request usually never reached Postgres.

## Cause

Kong reuses a connection that PostgREST has already decided to close. nginx silently retries GETs
but not POSTs or PATCHes, so only writes and RPCs surface as 502s. PostgREST closes connections in
two cases:

1. **After every HEAD response** (measured on v14.6: closed 0.1s after a HEAD, ~56s after a GET).
   supabase-js sends a HEAD for `select(..., { count: "exact", head: true })`. Kong puts the
   connection back in its pool and can hand it to the next request before the close arrives. This
   was the main source: every 502 in Kong's log directly followed a HEAD.
2. **After 30–60s idle** (Warp's sweep), while Kong keeps idle connections for 60s by default.

## App-side fix for HEAD

`src/lib/data/head-as-get.ts` wraps the admin client's fetch and sends every PostgREST HEAD as a
GET with `limit=0`, which returns the same count in `Content-Range` and keeps the connection open.
Any other client that talks to PostgREST through Kong (scripts, the control panel) and sends HEAD
can still trigger a 502 for whoever uses the connection next.

## Production setting

The `supabase-kong` service in Coolify must carry:

```
KONG_UPSTREAM_KEEPALIVE_IDLE_TIMEOUT=20
```

This covers the idle case only. Any value below Warp's 30s minimum works: Kong then drops the
connection before Warp can. Set it in
the Supabase service's compose file, under the Kong service's `environment:` (a variable that the
compose file doesn't reference is not passed to the container), then restart the service. REST is
unavailable for a few seconds while Kong restarts.

Verify on the VPS:

```sh
docker exec <kong-container> printenv KONG_UPSTREAM_KEEPALIVE_IDLE_TIMEOUT   # → 20
```

A Supabase stack upgrade or a regenerated compose file can drop the line. Re-check after either, and
if the 502 above reappears in Sentry.

## Local and CI

The Supabase CLI exposes neither Kong's nor PostgREST's timeouts, so the local stack keeps the 60s
default and an integration test can hit the idle-case 502 on a write. It is not a test bug: re-run. Don't
retry-wrap the test.

## Why the app doesn't retry

A reset doesn't prove the write was skipped, so a blanket POST retry in the Supabase client could
double-write. Writes that must survive a transient failure are made idempotent and retried at the
job level instead.
