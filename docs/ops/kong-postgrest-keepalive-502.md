# Kong → PostgREST keep-alive 502s

## Symptom

A supabase-js write (insert or RPC, i.e. any POST to `/rest/v1/...`) fails with

```
502: An invalid response was received from the upstream server
```

and Kong's log shows, for the same request:

```
recv() failed (104: Connection reset by peer) while reading response header from upstream
```

Rare, and most likely when traffic is low. The request usually never reached Postgres.

## Cause

Kong and PostgREST disagree about how long an idle connection lives:

- PostgREST (Warp) closes idle connections on a 30s sweep, so a connection dies after 30–60s idle.
- Kong keeps idle upstream connections for 60s by default (`upstream_keepalive_idle_timeout`) and
  reuses them.

When Kong reuses a connection in the instant Warp closes it, the request is reset. nginx silently
retries GETs but not POSTs, so only writes surface as 502s.

## Production setting

The `supabase-kong` service in Coolify must carry:

```
KONG_UPSTREAM_KEEPALIVE_IDLE_TIMEOUT=20
```

Any value below Warp's 30s minimum works: Kong then drops the connection before Warp can. Set it in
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
default and an integration test can hit this 502 on a write. It is not a test bug: re-run. Don't
retry-wrap the test.

## Why the app doesn't retry

A reset doesn't prove the write was skipped, so a blanket POST retry in the Supabase client could
double-write. Writes that must survive a transient failure are made idempotent and retried at the
job level instead.
