/**
 * PostgREST closes the connection right after answering a HEAD, and Kong can
 * hand that dying connection to the next request, which then fails with a 502
 * (docs/ops/kong-postgrest-keepalive-502.md). A GET with `limit=0` carries the
 * same count in Content-Range and leaves the connection open, so `head: true`
 * count queries go out as that instead.
 */
export function sendHeadAsEmptyGet(
	baseFetch: (
		input: RequestInfo | URL,
		init?: RequestInit,
	) => Promise<Response>,
): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
	return async (input, init) => {
		const method = (
			init?.method ?? (input instanceof Request ? input.method : "GET")
		).toUpperCase();
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (method !== "HEAD" || !url.pathname.includes("/rest/v1/")) {
			return baseFetch(input, init);
		}

		url.searchParams.set("limit", "0");
		const headers =
			init?.headers ?? (input instanceof Request ? input.headers : undefined);
		const response = await baseFetch(url, { ...init, method: "GET", headers });
		// Read the empty array so the connection returns to the pool; the caller
		// asked for HEAD and gets a bodiless response either way.
		await response.arrayBuffer();
		return new Response(null, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});
	};
}
