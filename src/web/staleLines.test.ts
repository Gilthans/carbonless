// @vitest-environment jsdom
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { quietFor } from "../../test/sleep";
import {
	ApiError,
	againUrl,
	contextQuery,
	fetchFollowing,
	hunksQuery,
	REVIEW_KEY,
	staleThenReread,
} from "./api";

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

/** The page's review shown, so it is active and read again; its first read in. */
async function client() {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const review = new QueryObserver(qc, {
		queryKey: [...REVIEW_KEY, "head", "h2"],
		queryFn: () => fetch("/api/review?head=h2").then((r) => r.json()),
	});
	const stop = review.subscribe(() => {});
	await vi.waitFor(() =>
		expect(qc.getQueryState(review.options.queryKey)?.fetchStatus).toBe("idle"),
	);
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
			const { qc, stop } = await client();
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
		const { qc, stop } = await client();
		const error = await qc.fetchQuery(hunksQuery("r1", 0)).catch((e) => e);
		expect(error).toBeInstanceOf(ApiError);
		expect((error as ApiError).status).toBe(409);
		expect(asked.filter((u) => u.includes("/hunks"))).toHaveLength(2);
		stop();
	});

	it("several files' 409s at once: one review read for them all, then each asks once more", async () => {
		const asked = server({ rebuilds: true });
		const { qc, stop } = await client();
		const answers = await Promise.all(
			[0, 1, 2].map((index) => qc.fetchQuery(hunksQuery("r1", index))),
		);
		expect(answers).toEqual([{ hunks: [] }, { hunks: [] }, { hunks: [] }]);
		// The observer's own first read, then the one shared re-read.
		expect(asked.filter((u) => u.includes("/review"))).toHaveLength(2);
		expect(asked.filter((u) => u.includes("/hunks"))).toHaveLength(6);
		stop();
	});

	it("the review read again fails: the lines fail with the 409, no hang", async () => {
		const asked: string[] = [];
		let reads = 0;
		vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
			const url = String(input);
			asked.push(url);
			if (url.includes("/review")) {
				reads++;
				return reads === 1
					? json(200, { revision: "r1", files: [] })
					: json(500, { error: "down" });
			}
			return json(409, { error: "The review moved to another snapshot" });
		});
		const { qc, stop } = await client();
		const error = await qc.fetchQuery(hunksQuery("r1", 0)).catch((e) => e);
		expect(error).toBeInstanceOf(ApiError);
		expect((error as ApiError).status).toBe(409);
		expect(reads).toBe(2);
		expect(asked.filter((u) => u.includes("/hunks"))).toHaveLength(2);
		stop();
	});

	it("a query no longer shown (the page moved on) is cancelled: its 409 makes no review read of its own", async () => {
		const asked: string[] = [];
		let release: (r: Response) => void = () => {};
		vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
			const url = String(input);
			asked.push(url);
			if (url.includes("/review")) return json(200, { revision: "r1" });
			return new Promise<Response>((r) => {
				release = r;
			});
		});
		const { qc, stop } = await client();
		const observer = new QueryObserver(qc, hunksQuery("r1", 0));
		const unsubscribe = observer.subscribe(() => {});
		await vi.waitFor(() =>
			expect(asked.filter((u) => u.includes("/hunks"))).toHaveLength(1),
		);
		// Unobserved before its 409 lands.
		unsubscribe();
		release(json(409, { error: "stale" }));
		await quietFor(50, "a review read after the cancelled ask's 409");
		expect(asked.filter((u) => u.includes("/review"))).toHaveLength(1);
		expect(asked.filter((u) => u.includes("/hunks"))).toHaveLength(1);
		stop();
	});

	it("another failure is not asked again", async () => {
		const asked: string[] = [];
		vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
			asked.push(String(input));
			return json(500, { error: "boom" });
		});
		const { qc, stop } = await client();
		await expect(qc.fetchQuery(hunksQuery("r1", 0))).rejects.toBeInstanceOf(
			ApiError,
		);
		expect(asked.filter((u) => u.includes("/hunks"))).toHaveLength(1);
		expect(asked.filter((u) => u.includes("/review"))).toHaveLength(1);
		stop();
	});
});

describe("a byte read after the review's session is replaced (409)", () => {
	it("fetchFollowing: reads the review again, then asks once more", async () => {
		const asked: string[] = [];
		let known = false;
		vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
			const url = String(input);
			asked.push(url.replace(/\?.*/, ""));
			if (url.includes("/review")) {
				if (asked.some((u) => u.includes("/blob"))) known = true;
				return json(200, { revision: "r1" });
			}
			return known ? new Response("graph TD") : json(409, { error: "stale" });
		});
		const { qc, stop } = await client();
		const response = await fetchFollowing(qc, "/api/files/0/blob?revision=r1");
		expect(response.status).toBe(200);
		expect(asked.filter((u) => u.includes("/blob"))).toHaveLength(2);
		expect(asked.filter((u) => u.includes("/review"))).toHaveLength(2);
		stop();
	});

	it("staleThenReread: only a 409 reads the review again", async () => {
		const asked: string[] = [];
		let status = 404;
		vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
			asked.push(String(input));
			return String(input).includes("/review")
				? json(200, { revision: "r1" })
				: new Response(null, { status });
		});
		const { qc, stop } = await client();
		const url = "/api/files/0/blob?revision=r1&side=old";
		await expect(staleThenReread(qc, url)).resolves.toBe(false);
		expect(asked.filter((u) => u.includes("/review"))).toHaveLength(1);
		status = 409;
		await expect(staleThenReread(qc, url)).resolves.toBe(true);
		expect(asked.filter((u) => u.includes("/review"))).toHaveLength(2);
		expect(againUrl(url)).toBe(`${url}&again=1`);
		stop();
	});
});
