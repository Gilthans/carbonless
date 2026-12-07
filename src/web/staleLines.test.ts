// @vitest-environment jsdom
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, contextQuery, hunksQuery, REVIEW_KEY } from "./api";

afterEach(() => vi.unstubAllGlobals());

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

/**
 * A server whose session lost revision "r1" until the review is read
 * again (CAR-489): the review's answer builds the viewed snapshot.
 */
function server(opts: { rebuilds: boolean }) {
	const asked: string[] = [];
	let known = false;
	// The page's own first read (before the replacement) builds nothing.
	let replaced = false;
	vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
		const url = String(input);
		asked.push(url.replace(/\?.*/, ""));
		if (url.includes("/review")) {
			if (replaced) known = opts.rebuilds;
			return json(200, { revision: "r1", files: [] });
		}
		if (url.includes("/hunks") || url.includes("/context")) {
			if (known) return json(200, { hunks: [] });
			replaced = true;
			return json(409, { error: "The review moved to another snapshot" });
		}
		return json(200, {});
	});
	return asked;
}

/** The page's review shown, so it is active and read again. */
function client() {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const review = new QueryObserver(qc, {
		queryKey: [...REVIEW_KEY, "head", "h2"],
		queryFn: () => fetch("/api/review?head=h2").then((r) => r.json()),
	});
	const stop = review.subscribe(() => {});
	return { qc, stop };
}

describe("a snapshot's lines after the review's session is replaced (409)", () => {
	const asks: [string, (qc: QueryClient) => Promise<unknown>][] = [
		["hunks", (qc) => qc.fetchQuery(hunksQuery("r1", 0))],
		["since view's hunks", (qc) => qc.fetchQuery(hunksQuery("r1", 0, 1))],
		["context", (qc) => qc.fetchQuery(contextQuery("r1", 0, 1, 5))],
	];
	for (const [name, ask] of asks) {
		it(`${name}: reads the review again, then asks once more and loads`, async () => {
			const asked = server({ rebuilds: true });
			const { qc, stop } = client();
			await expect(ask(qc)).resolves.toEqual({ hunks: [] });
			const lines = asked.filter((u) => !u.includes("/review"));
			expect(lines).toHaveLength(2);
			// The review read between the two asks.
			const second = asked.lastIndexOf(lines[1] as string);
			expect(asked.slice(0, second).some((u) => u.includes("/review"))).toBe(
				true,
			);
			stop();
		});
	}

	it("still stale after the re-read: fails once, never loops", async () => {
		const asked = server({ rebuilds: false });
		const { qc, stop } = client();
		const error = await qc.fetchQuery(hunksQuery("r1", 0)).catch((e) => e);
		expect(error).toBeInstanceOf(ApiError);
		expect((error as ApiError).status).toBe(409);
		expect(asked.filter((u) => u.includes("/hunks"))).toHaveLength(2);
		stop();
	});

	it("another failure is not asked again", async () => {
		const asked: string[] = [];
		vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
			asked.push(String(input));
			return json(500, { error: "boom" });
		});
		const { qc, stop } = client();
		await expect(qc.fetchQuery(hunksQuery("r1", 0))).rejects.toBeInstanceOf(
			ApiError,
		);
		expect(asked.filter((u) => u.includes("/hunks"))).toHaveLength(1);
		expect(asked.filter((u) => u.includes("/review"))).toHaveLength(1);
		stop();
	});
});
