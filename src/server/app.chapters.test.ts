import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS } from "../../test/git-fixture.js";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture.js";
import { spawnsOf } from "../../test/spawn-count.js";
import type { SplitPage } from "../shared/chapters.js";
import type { ReviewView } from "../shared/types.js";
import { buildApp } from "./app.js";
import { ChaptersCarryError, ReviewChapters } from "./chapters/review.js";
import { ChaptersStore } from "./chapters/store.js";
import { SessionRegistry } from "./registry.js";
import { type ChaptersEvent, newEvent } from "./review/events.js";
import { RefStore } from "./review/refStore.js";
import type { Session } from "./session.js";

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const ai = {
	kind: "ai",
	agent: { name: "fake-acp", version: "1.0.0", via: "mcp" },
} as const;

describe("GET /chapters", () => {
	let pr: PrFixture;
	let registry: SessionRegistry;
	let id: string;
	let app: FastifyInstance;
	let host: string;

	beforeEach(async () => {
		pr = createPrFixture();
		registry = new SessionRegistry();
		({ id } = await registry.open({ pr: pr.arg }));
		app = await buildApp(registry, { accessKey: null });
		// The loopback Host check needs the real listening port.
		await app.listen({ port: 0, host: "127.0.0.1" });
		const address = app.server.address();
		if (!address || typeof address === "string") throw new Error("no port");
		host = `127.0.0.1:${address.port}`;
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await app.close();
		await registry.closeAll();
		await pr.cleanup();
	});

	const call = (path: string, of = id) =>
		app.inject({
			method: "GET",
			url: `/api/r/${of}${path}`,
			headers: { host },
		});
	const ok = async <T>(path: string, of = id): Promise<T> => {
		const res = await call(path, of);
		expect(res.statusCode, res.body).toBe(200);
		return res.json();
	};
	const session = async (): Promise<Session> => {
		const s = await registry.get(id);
		if (!s) throw new Error("no session");
		return s;
	};
	const chaptersOf = async () => {
		const ch = (await session()).chapters;
		if (!ch) throw new Error("no chapters");
		return ch;
	};
	const setOne = async () =>
		(await chaptersOf()).set(
			{
				head: pr.head(),
				overview: "One.",
				flow: [],
				chapters: [
					{
						title: "All of it",
						intro: "",
						files: [{ path: "a.txt", whole: true }],
					},
				],
			},
			ai,
		);

	it("answers the split of what a review read shows, addressed as /review is", async () => {
		expect(await ok("/chapters")).toEqual({ split: null });
		expect((await ok<ReviewView>("/review")).chapters).toEqual({
			rev: "",
			split: false,
		});
		await setOne();
		const { split } = await ok<{ split: SplitPage }>("/chapters");
		const view = await ok<ReviewView>("/review");
		expect(split).toMatchObject({
			revision: view.revision,
			patchset: 1,
			overview: { text: "One.", by: "ai", patchset: 1 },
		});
		expect(split.chapters.map((c) => [c.number, c.title])).toEqual([
			["1", "All of it"],
		]);
		expect(view.chapters).toMatchObject({ split: true });
		expect(view.chapters?.rev).toMatch(/^[0-9a-f]{40,64}$/);
		expect(await ok("/chapters?patchset=1")).toEqual({ split });
		expect(await ok(`/chapters?head=${pr.head()}`)).toEqual({ split });
		expect((await ok<ReviewView>("/review?patchset=1")).chapters).toEqual(
			view.chapters,
		);
	});

	it("with no chapters ref: an unknown patch set is /review's 404, and a head is never resolved", async () => {
		expect((await call("/chapters?patchset=9")).statusCode).toBe(404);
		expect((await call("/review?patchset=9")).statusCode).toBe(404);
		// A commit the clone lacks: no process starts for it. Only the
		// request's own count: the open's headings run and /review's ref
		// listing may still be starting theirs.
		const lacking = () => call(`/chapters?head=${"e".repeat(40)}`);
		const { answer: res, calls } = await spawnsOf(lacking);
		expect(res.statusCode, res.body).toBe(200);
		expect(res.json()).toEqual({ split: null });
		expect(calls).toEqual([]);
		// With a ref the same request does resolve it, and that is counted.
		await setOne();
		expect((await spawnsOf(lacking)).calls).not.toEqual([]);
	});

	it("refuses an address that isn't one, before anything reaches git", async () => {
		await setOne();
		const page = vi.spyOn(ReviewChapters.prototype, "page");
		for (const query of [
			"patchset=abc",
			"patchset=0",
			`patchset=1&head=${pr.head()}`,
			"head=xyz",
			"head=--output=x",
			`head=${pr.head().slice(0, 7)}`,
		]) {
			const res = await call(`/chapters?${query}`);
			expect(res.statusCode, query).toBe(400);
		}
		expect(page).not.toHaveBeenCalled();
		// A patch set the reviewer hasn't: as /review answers it.
		expect((await call("/chapters?patchset=9")).statusCode).toBe(404);
		expect((await call("/review?patchset=9")).statusCode).toBe(404);
	});

	it("answers a text as stored: raw HTML, a javascript: link, a bidi override, a newline in a title", async () => {
		await setOne();
		const s = await session();
		const { revision } = await ok<ReviewView>("/review");
		const repo = (s as unknown as { repo: string }).repo;
		const slug = (s as unknown as { viewer: string }).viewer;
		const forged = {
			title: "<img src=x onerror=alert(1)>\nSecond line",
			intro: "[go](javascript:alert(1)) \u202eevil\u202c",
			overview: "<script>alert(1)</script>",
			step: "\u202estep",
		};
		// Straight to the ref, past the writer that would clean it.
		await new ChaptersStore(new RefStore(repo), id, slug).append(() => ({
			summary: "forged",
			events: [
				newEvent(
					"chapters-set",
					slug,
					{
						patchset: revision,
						overview: forged.overview,
						flow: [{ step: forged.step }],
						chapters: [
							{
								id: "01jf0000000000000000000009",
								title: forged.title,
								intro: forged.intro,
							},
						],
						holds: [],
					},
					"human",
				) as ChaptersEvent,
			],
		}));
		const res = await call("/chapters");
		expect(res.statusCode, res.body).toBe(200);
		expect(res.headers["content-type"]).toMatch(/^application\/json/);
		const { split } = res.json() as { split: SplitPage };
		expect(split.overview.text).toBe(forged.overview);
		expect(split.flow).toEqual([{ step: forged.step }]);
		expect(split.chapters[0]?.title).toBe(forged.title);
		expect(split.chapters[0]?.intro.text).toBe(forged.intro);
	});

	it("a carry that can't be computed is an error with its sentence and nothing of its cause, never no split", async () => {
		await setOne();
		vi.spyOn(ReviewChapters.prototype, "page").mockRejectedValue(
			new ChaptersCarryError(
				2,
				new Error("fatal: bad object in /home/someone/.cache/clone.git"),
			),
		);
		const res = await call("/chapters");
		expect(res.statusCode).toBe(500);
		expect(res.json()).toEqual({
			error: "The split can't be carried to patch set 2.",
		});
		expect(res.body).not.toMatch(/bad object|home/);
	});

	it("a review with no chapters (as someone else) answers no split, and its review read says nothing of chapters", async () => {
		await setOne();
		const other = await registry.open({ pr: pr.arg, viewer: "someone-else" });
		const s = await registry.get(other.id);
		expect(s?.chapters).toBeNull();
		expect(await ok("/chapters", other.id)).toEqual({ split: null });
		expect(await ok("/chapters?patchset=1", other.id)).toEqual({
			split: null,
		});
		expect(await ok<ReviewView>("/review", other.id)).not.toHaveProperty(
			"chapters",
		);
	});
});
