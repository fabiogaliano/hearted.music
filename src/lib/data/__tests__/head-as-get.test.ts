import { describe, expect, it, vi } from "vite-plus/test";
import { sendHeadAsEmptyGet } from "@/lib/data/head-as-get";

describe("sendHeadAsEmptyGet", () => {
	it("regression: a count query never goes out as HEAD (HEARTED-MUSIC-25: PostgREST closes the connection after a HEAD and the next write through Kong got a 502)", async () => {
		const baseFetch = vi.fn(
			async (_input: RequestInfo | URL, _init?: RequestInit) =>
				new Response("[]", {
					status: 206,
					headers: { "Content-Range": "*/6309" },
				}),
		);
		const wrapped = sendHeadAsEmptyGet(baseFetch);

		const response = await wrapped(
			"http://127.0.0.1:54321/rest/v1/song?select=*&account_id=eq.abc",
			{ method: "HEAD", headers: { Prefer: "count=exact" } },
		);

		const [sentUrl, sentInit] = baseFetch.mock.calls[0];
		const sent = new URL(String(sentUrl));
		expect(sentInit?.method).toBe("GET");
		expect(sent.searchParams.get("limit")).toBe("0");
		expect(sent.searchParams.get("account_id")).toBe("eq.abc");
		expect(new Headers(sentInit?.headers).get("Prefer")).toBe("count=exact");
		expect(response.headers.get("Content-Range")).toBe("*/6309");
		expect(await response.text()).toBe("");
	});

	it("leaves other requests untouched", async () => {
		const baseFetch = vi.fn(async () => new Response("[]"));
		const wrapped = sendHeadAsEmptyGet(baseFetch);
		const init = { method: "POST", body: "{}" };

		await wrapped("http://127.0.0.1:54321/rest/v1/rpc/some_fn", init);

		expect(baseFetch).toHaveBeenCalledWith(
			"http://127.0.0.1:54321/rest/v1/rpc/some_fn",
			init,
		);
	});
});
