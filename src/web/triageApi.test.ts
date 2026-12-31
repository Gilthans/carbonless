// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyTriage, type TriageRun, type TriageView } from "../shared/triage";
import {
	ApiError,
	choosePath,
	decideTriage,
	editTriage,
	landingQuery,
	recordPath,
	triageQuery,
} from "./api";
import { newQueryClient } from "./queryClient";

const HEAD = "1".repeat(40);
/** What was read: more than the landing, which a path keeps. */
const NEW: TriageView = {
	...emptyTriage("overview"),
	rev: "1".repeat(40),
	writable: true,
	run: { state: "waiting" } satisfies TriageRun,
};

/** The triage routes: GET answers `view` (or what `get` gives), POST `status`. */
function serve({
	get = async () => Response.json(NEW),
	status = 204,
}: {
	get?: () => Promise<Response>;
	status?: number;
} = {}) {
	const sent: { url: string; method: string; body: unknown }[] = [];
	const fetch = vi.fn(async (url: string, init?: RequestInit) => {
		const method = init?.method ?? "GET";
		const body = init?.body ? JSON.parse(String(init.body)) : undefined;
		sent.push({ url, method, body });
		if (method === "GET") return get();
		return status === 204
			? new Response(null, { status })
			: Response.json({ error: "Not that head" }, { status });
	});
	vi.stubGlobal("fetch", fetch);
	return sent;
}

afterEach(() => vi.unstubAllGlobals());

describe("recordPath", () => {
	it("posts the path, and a later landing reads it without asking again", async () => {
		const sent = serve();
		const client = newQueryClient();
		expect(await client.fetchQuery(triageQuery)).toEqual(NEW);
		await recordPath(client, { head: HEAD, path: "quick" });
		expect(await client.fetchQuery(triageQuery)).toEqual({
			...NEW,
			landing: "files",
			path: { path: "quick", head: HEAD, at: expect.any(String) },
		});
		expect(sent).toEqual([
			{ url: "/api/triage", method: "GET", body: undefined },
			{
				url: "/api/triage/path",
				method: "POST",
				body: { head: HEAD, path: "quick" },
			},
		]);
	});

	it("send-back lands on the overview", async () => {
		serve();
		const client = newQueryClient();
		await client.fetchQuery(triageQuery);
		await recordPath(client, { head: HEAD, path: "send-back" });
		expect(client.getQueryData(triageQuery.queryKey)).toMatchObject({
			landing: "overview",
			path: { path: "send-back" },
		});
	});

	it("with nothing read, only the landing is kept, apart: no triage is made up", async () => {
		const sent = serve();
		const client = newQueryClient();
		await recordPath(client, { head: HEAD, path: "quick" });
		expect(client.getQueryData(triageQuery.queryKey)).toBeUndefined();
		expect(client.getQueryData(landingQuery.queryKey)).toBe("files");
		expect(await client.fetchQuery(triageQuery)).toEqual(NEW);
		expect(sent.map((r) => r.method)).toEqual(["POST", "GET"]);
		// Read since: the next path is kept there, and nothing apart from it.
		await recordPath(client, { head: HEAD, path: "send-back" });
		expect(client.getQueryData(landingQuery.queryKey)).toBeUndefined();
		expect(client.getQueryData(triageQuery.queryKey)?.landing).toBe("overview");
	});

	it("a read still out from before the write never says where to land", async () => {
		let answer: (r: Response) => void = () => {};
		serve({
			get: () =>
				new Promise((resolve) => {
					answer = resolve;
				}),
		});
		const client = newQueryClient();
		const read = client.fetchQuery(triageQuery).catch(() => {});
		await recordPath(client, { head: HEAD, path: "quick" });
		answer(Response.json(NEW));
		await read;
		expect(client.getQueryData(triageQuery.queryKey)).toBeUndefined();
		expect(client.getQueryData(landingQuery.queryKey)).toBe("files");
	});

	it("the ref's landing still being read never replaces the path chosen since", async () => {
		let answer: (r: Response) => void = () => {};
		serve({
			get: () =>
				new Promise((resolve) => {
					answer = resolve;
				}),
		});
		const client = newQueryClient();
		const read = client.fetchQuery(landingQuery).catch(() => {});
		await recordPath(client, { head: HEAD, path: "quick" });
		answer(Response.json({ landing: "overview" }));
		await read;
		expect(client.getQueryData(landingQuery.queryKey)).toBe("files");
		// Known: a page that lands now asks nothing.
		expect(await client.fetchQuery(landingQuery)).toBe("files");
	});

	it("a refused write rejects and leaves what was read", async () => {
		serve({ status: 409 });
		const client = newQueryClient();
		await client.fetchQuery(triageQuery);
		const error = await recordPath(client, { head: HEAD, path: "quick" }).catch(
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(ApiError);
		expect((error as ApiError).status).toBe(409);
		expect(client.getQueryData(triageQuery.queryKey)).toEqual(NEW);
	});
});

describe("editTriage and decideTriage", () => {
	/** A triage as answered after `n` writes. */
	const written = (n: number): TriageView => ({
		...NEW,
		rev: String(n).repeat(40),
	});
	const edit = {
		head: HEAD,
		analysis: null,
		target: { kind: "ask" },
		added: true,
		value: "Please split it",
	} as const;
	/** Every request, answered by hand in any order. */
	const byHand = () => {
		const out: {
			url: string;
			method: string;
			body: unknown;
			answer: (r: Response) => void;
		}[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(
				(url: string, init?: RequestInit) =>
					new Promise<Response>((answer) => {
						const body = init?.body ? JSON.parse(String(init.body)) : undefined;
						out.push({ url, method: init?.method ?? "GET", body, answer });
					}),
			),
		);
		return out;
	};
	const cached = (client: ReturnType<typeof newQueryClient>) =>
		client.getQueryData(triageQuery.queryKey);

	it("post the body and keep the answer, whole", async () => {
		const out = byHand();
		const client = newQueryClient();
		client.setQueryData(landingQuery.queryKey, "files");
		const editing = editTriage(client, edit);
		await vi.waitFor(() => expect(out).toHaveLength(1));
		expect(out[0]).toMatchObject({
			url: "/api/triage/edit",
			method: "POST",
			body: edit,
		});
		// Nothing is made up while it is out.
		expect(cached(client)).toBeUndefined();
		out[0]?.answer(Response.json(written(1)));
		expect(await editing).toEqual(written(1));
		expect(cached(client)).toEqual(written(1));
		expect(client.getQueryData(landingQuery.queryKey)).toBeUndefined();
		const decision = {
			head: HEAD,
			analysis: "a",
			target: { kind: "summary" },
			field: "text",
			decision: "dismissed",
			value: "x",
		} as const;
		const deciding = decideTriage(client, decision);
		await vi.waitFor(() => expect(out).toHaveLength(2));
		expect(out[1]).toMatchObject({
			url: "/api/triage/suggestion",
			body: decision,
		});
		out[1]?.answer(Response.json(written(2)));
		await deciding;
		expect(cached(client)).toEqual(written(2));
	});

	it("two at once go one after the other: the later answer is the newer one", async () => {
		const out = byHand();
		const client = newQueryClient();
		const first = editTriage(client, edit);
		const second = editTriage(client, { ...edit, value: "And a test" });
		await vi.waitFor(() => expect(out).toHaveLength(1));
		out[0]?.answer(Response.json(written(1)));
		await first;
		expect(cached(client)).toEqual(written(1));
		await vi.waitFor(() => expect(out).toHaveLength(2));
		out[1]?.answer(Response.json(written(2)));
		await second;
		expect(cached(client)).toEqual(written(2));
	});

	it("a refused one rejects, keeps what was read, and lets the next go", async () => {
		const out = byHand();
		const client = newQueryClient();
		client.setQueryData(triageQuery.queryKey, NEW);
		const first = editTriage(client, edit).catch((e: unknown) => e);
		const second = editTriage(client, edit);
		await vi.waitFor(() => expect(out).toHaveLength(1));
		out[0]?.answer(Response.json({ error: "No" }, { status: 400 }));
		expect(await first).toBeInstanceOf(ApiError);
		expect(cached(client)).toEqual(NEW);
		await vi.waitFor(() => expect(out).toHaveLength(2));
		out[1]?.answer(Response.json(written(1)));
		await second;
		expect(cached(client)).toEqual(written(1));
	});

	it("a read out from before the write never overwrites its answer", async () => {
		const out = byHand();
		const client = newQueryClient();
		const read = client.fetchQuery(triageQuery).catch(() => {});
		await vi.waitFor(() => expect(out).toHaveLength(1));
		const editing = editTriage(client, edit);
		await vi.waitFor(() => expect(out).toHaveLength(2));
		out[1]?.answer(Response.json(written(1)));
		await editing;
		out[0]?.answer(Response.json(NEW));
		await read;
		expect(cached(client)).toEqual(written(1));
	});

	it("a path chosen while an edit is out stays chosen", async () => {
		const out = byHand();
		const client = newQueryClient();
		client.setQueryData(triageQuery.queryKey, NEW);
		const editing = editTriage(client, edit);
		const choosing = recordPath(client, { head: HEAD, path: "quick" });
		await vi.waitFor(() => expect(out).toHaveLength(1));
		out[0]?.answer(Response.json(written(1)));
		await editing;
		await vi.waitFor(() => expect(out).toHaveLength(2));
		out[1]?.answer(new Response(null, { status: 204 }));
		await choosing;
		expect(cached(client)).toMatchObject({
			rev: written(1).rev,
			landing: "files",
		});
	});
});

describe("choosePath", () => {
	const input = {
		head: HEAD,
		path: "send-back",
		asks: [{ id: "a", text: "Split it" }],
		clientId: "tri.a",
	} as const;
	const body = { ...input, asks: [...input.asks] };

	it("posts the asks and keeps the triage answered with them", async () => {
		const view: TriageView = { ...NEW, rev: "2".repeat(40), landing: "files" };
		const fetch = vi.fn(async () => Response.json({ view, review: {} }));
		vi.stubGlobal("fetch", fetch);
		const client = newQueryClient();
		client.setQueryData(landingQuery.queryKey, "overview");
		expect(await choosePath(client, body)).toEqual({ view, review: {} });
		expect(fetch).toHaveBeenCalledTimes(1);
		const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("/api/triage/path");
		expect(JSON.parse(String(init.body))).toEqual(body);
		expect(client.getQueryData(triageQuery.queryKey)).toEqual(view);
		expect(client.getQueryData(landingQuery.queryKey)).toBeUndefined();
	});

	it("answered with no triage (it couldn't be read after): the post stands, and the triage is read again", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ review: { url: "https://x/1" } })),
		);
		const client = newQueryClient();
		client.setQueryData(triageQuery.queryKey, NEW);
		expect(await choosePath(client, body)).toEqual({
			review: { url: "https://x/1" },
		});
		expect(client.getQueryData(triageQuery.queryKey)).toEqual(NEW);
		expect(client.getQueryState(triageQuery.queryKey)?.isInvalidated).toBe(
			true,
		);
	});

	it("a refused one rejects with its code, keeps what was read, and marks it to be read again", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json(
					{ error: "Not yet", code: "triage-posting" },
					{ status: 409 },
				),
			),
		);
		const client = newQueryClient();
		client.setQueryData(triageQuery.queryKey, NEW);
		const error = await choosePath(client, body).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ApiError);
		expect((error as ApiError).body).toMatchObject({ code: "triage-posting" });
		expect(client.getQueryData(triageQuery.queryKey)).toEqual(NEW);
		expect(client.getQueryState(triageQuery.queryKey)?.isInvalidated).toBe(
			true,
		);
	});
});
