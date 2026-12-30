// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyTriage, type TriageRun, type TriageView } from "../shared/triage";
import { ApiError, keptLandingQuery, recordPath, triageQuery } from "./api";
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
		expect(client.getQueryData(keptLandingQuery.queryKey)).toBe("files");
		expect(await client.fetchQuery(triageQuery)).toEqual(NEW);
		expect(sent.map((r) => r.method)).toEqual(["POST", "GET"]);
		// Read since: the next path is kept there, and nothing apart from it.
		await recordPath(client, { head: HEAD, path: "send-back" });
		expect(client.getQueryData(keptLandingQuery.queryKey)).toBeUndefined();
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
		expect(client.getQueryData(keptLandingQuery.queryKey)).toBe("files");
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
