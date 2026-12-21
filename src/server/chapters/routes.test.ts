/**
 * The reviewer's two chapters writes over HTTP (CAR-539, step 4): a move
 * (`POST /chapters/place`) and a removal (`DELETE /chapters`). Principle
 * 2 is the point: neither touches a mark or the progress, and a forged
 * body is refused before anything is stored.
 */
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS } from "../../../test/git-fixture.js";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture.js";
import type { SplitPage } from "../../shared/chapters.js";
import type { ReviewView } from "../../shared/types.js";
import { buildApp } from "../app.js";
import { buildSnapshot } from "../diff/snapshot.js";
import { SessionRegistry } from "../registry.js";
import { RefStore } from "../review/refStore.js";
import { ReviewService } from "../review/reviews.js";
import type { Session } from "../session.js";
import { ReviewChapters } from "./review.js";
import { ChaptersStore } from "./store.js";

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const ai = {
	kind: "ai",
	agent: { name: "fake-acp", version: "1.0.0", via: "mcp" },
} as const;

type Res = Awaited<ReturnType<FastifyInstance["inject"]>>;

describe("the reviewer's chapters writes", () => {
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
		store = undefined;
		vi.restoreAllMocks();
		await app.close();
		await registry.closeAll();
		await pr.cleanup();
	});

	const get = async <T>(path: string, of = id): Promise<T> => {
		const res = await app.inject({
			method: "GET",
			url: `/api/r/${of}${path}`,
			headers: { host },
		});
		expect(res.statusCode, res.body).toBe(200);
		return res.json();
	};
	const send = (
		method: "POST" | "DELETE",
		path: string,
		body: unknown,
		of = id,
		headers: Record<string, string> = {},
	): Promise<Res> =>
		app.inject({
			method,
			url: `/api/r/${of}${path}`,
			headers: { host, "content-type": "application/json", ...headers },
			payload: JSON.stringify(body),
		});
	const place = (body: unknown, of = id) =>
		send("POST", "/chapters/place", body, of);
	const remove = (body: unknown, of = id) =>
		send("DELETE", "/chapters", body, of);

	const session = async (of = id): Promise<Session> => {
		const s = await registry.get(of);
		if (!s) throw new Error("no session");
		return s;
	};
	const chaptersOf = async () => {
		const ch = (await session()).chapters;
		if (!ch) throw new Error("no chapters");
		return ch;
	};
	/** The reviewer's chapters store, read past the session (a --viewer session may replace it). */
	let store: ChaptersStore | undefined;
	const storeOf = async () => {
		if (!store) {
			const s = await session();
			const repo = (s as unknown as { repo: string }).repo;
			const slug = (s as unknown as { viewer: string }).viewer;
			store = new ChaptersStore(new RefStore(repo), id, slug);
		}
		return store;
	};
	const events = async () => (await (await storeOf()).read()).events;
	const tip = async () => (await (await storeOf()).read()).tip;

	/** Two chapters: a.txt in the first, new.txt in the second (by an agent). */
	const setTwo = async () => {
		const check = await (await chaptersOf()).set(
			{
				head: pr.head(),
				overview: "Two.",
				flow: [],
				chapters: [
					{
						title: "First",
						intro: "",
						files: [{ path: "a.txt", whole: true }],
					},
					{
						title: "Second",
						intro: "",
						files: [{ path: "new.txt", whole: true }],
					},
				],
			},
			ai,
		);
		expect(check.stored).toBe(true);
		const { split } = await get<{ split: SplitPage }>("/chapters");
		const [first, second] = split.chapters;
		if (!first || !second) throw new Error("two chapters");
		return { first: first.id, second: second.id };
	};

	/** The review's marks and progress, as the page reads them: its answer without the chapters' info (their ref's tip moves). */
	const marks = async () => {
		const { chapters: _, ...rest } = await get<ReviewView>("/review");
		return rest;
	};
	/** One cluster marked reviewed, so the marks compared are not empty. */
	const markOne = async () => {
		const view = await get<ReviewView>("/review");
		const key = view.files.flatMap((f) => f.clusters.map((c) => c.key))[0];
		const res = await send("POST", "/review/states", {
			revision: view.revision,
			changes: [{ key, state: "reviewed" }],
		});
		expect(res.statusCode, res.body).toBe(200);
		expect((res.json() as ReviewView).progress.clusters.reviewed).toBe(1);
	};

	const filesOf = (split: SplitPage, chapter: string) =>
		split.chapters.find((c) => c.id === chapter)?.files.map((f) => f.path);

	describe("POST /chapters/place", () => {
		it("moves a file into another chapter, as the reviewer's, and leaves every mark and the progress as they were", async () => {
			const { first, second } = await setTwo();
			await markOne();
			const before = await marks();
			const res = await place({
				head: pr.head(),
				moves: [{ chapter: second, files: [{ path: "a.txt", whole: true }] }],
			});
			expect(res.statusCode, res.body).toBe(200);
			const { split } = res.json() as { split: SplitPage };
			expect(filesOf(split, first)).toEqual([]);
			expect(filesOf(split, second)).toEqual(["new.txt", "a.txt"]);
			expect(split.corrections).toBe(1);
			// As the GET answers it.
			expect(await get("/chapters")).toEqual({ split });
			const last = (await events()).at(-1);
			expect(last).toMatchObject({ type: "rows-placed", by: "human" });
			expect(last).not.toHaveProperty("agent");
			expect(await marks()).toEqual(before);
		});

		it("chapter null puts the file's rows in Unplaced, marks untouched", async () => {
			const { first, second } = await setTwo();
			await markOne();
			const before = await marks();
			const res = await place({
				head: pr.head(),
				moves: [{ chapter: null, files: [{ path: "a.txt", whole: true }] }],
			});
			expect(res.statusCode, res.body).toBe(200);
			const { split } = res.json() as { split: SplitPage };
			expect(filesOf(split, first)).toEqual([]);
			expect(filesOf(split, second)).toEqual(["new.txt"]);
			expect(await marks()).toEqual(before);
		});

		it("a move built on the split the agent has just replaced names a chapter the new split lacks: refused, nothing stored, no line in two chapters", async () => {
			const { second } = await setTwo();
			// The agent replaces the split after the reviewer's page read it.
			const replaced = await (await chaptersOf()).set(
				{
					head: pr.head(),
					overview: "One.",
					flow: [],
					chapters: [
						{
							title: "All",
							intro: "",
							files: [
								{ path: "a.txt", whole: true },
								{ path: "new.txt", whole: true },
							],
						},
					],
					replace: true,
				},
				ai,
			);
			expect(replaced.stored).toBe(true);
			const after = await tip();
			const res = await place({
				head: pr.head(),
				moves: [{ chapter: second, files: [{ path: "a.txt", whole: true }] }],
			});
			expect(res.statusCode, res.body).toBe(400);
			expect((res.json() as { error: string }).error).toMatch(
				/not in the split/,
			);
			expect(await tip()).toBe(after);
			const { split } = await get<{ split: SplitPage }>("/chapters");
			expect(split.chapters.map((c) => c.files.map((f) => f.path))).toEqual([
				["a.txt", "new.txt"],
			]);
			expect(split.corrections).toBe(0);
		});

		it("refuses what the split or the diff doesn't have, and a stale head, storing nothing", async () => {
			const { first, second } = await setTwo();
			// A parent chapter: First gets a subchapter.
			await chapters_nest(first);
			const before = await tip();
			const whole = (path: string) => [{ path, whole: true }];
			const cases: [string, unknown, number, RegExp][] = [
				[
					"a file not in the diff",
					{
						head: pr.head(),
						moves: [{ chapter: second, files: whole("nope.txt") }],
					},
					400,
					/nope\.txt|matches nothing|not in the diff/i,
				],
				[
					"a chapter id the split lacks",
					{
						head: pr.head(),
						moves: [
							{ chapter: "01jf0000000000000000000009", files: whole("a.txt") },
						],
					},
					400,
					/not in the split/,
				],
				[
					"a parent chapter",
					{
						head: pr.head(),
						moves: [{ chapter: first, files: whole("a.txt") }],
					},
					400,
					/subchapters/,
				],
				[
					"a head that is not the review's",
					{
						head: "e".repeat(40),
						moves: [{ chapter: second, files: whole("a.txt") }],
					},
					409,
					/not the review's head/,
				],
			];
			for (const [what, body, status, error] of cases) {
				const res = await place(body);
				expect(res.statusCode, `${what}: ${res.body}`).toBe(status);
				expect((res.json() as { error: string }).error, what).toMatch(error);
			}
			expect(await tip()).toBe(before);
		});

		it("refuses a body with a mark's keys or any other, by the schema, before the store", async () => {
			const { second } = await setTwo();
			const spy = vi.spyOn(ReviewChapters.prototype, "place");
			const before = await tip();
			const entry = { path: "a.txt", whole: true };
			for (const extra of [
				{ state: "reviewed" },
				{ lines: [[1, 2]] },
				{ reviewed: true },
				{ dryRun: true },
			]) {
				for (const body of [
					{
						head: pr.head(),
						moves: [{ chapter: second, files: [entry] }],
						...extra,
					},
					{
						head: pr.head(),
						moves: [{ chapter: second, files: [entry], ...extra }],
					},
					{
						head: pr.head(),
						moves: [{ chapter: second, files: [{ ...entry, ...extra }] }],
					},
				]) {
					const res = await place(body);
					expect(res.statusCode, JSON.stringify(body)).toBe(400);
				}
			}
			expect(spy).not.toHaveBeenCalled();
			expect(await tip()).toBe(before);
		});

		it("takes fileChange on an entry: a boolean reaches the writer, which refuses it on a file with no file-level change; anything else is the schema's 400", async () => {
			const { second } = await setTwo();
			const spy = vi.spyOn(ReviewChapters.prototype, "place");
			const before = await tip();
			const bad = await place({
				head: pr.head(),
				moves: [{ chapter: second, files: [{ path: "a.txt", fileChange: 1 }] }],
			});
			expect(bad.statusCode, bad.body).toBe(400);
			expect(spy).not.toHaveBeenCalled();
			const res = await place({
				head: pr.head(),
				moves: [
					{ chapter: second, files: [{ path: "a.txt", fileChange: true }] },
				],
			});
			expect(res.statusCode, res.body).toBe(400);
			expect((res.json() as { error: string }).error).toMatch(
				/matches nothing|no changed line/i,
			);
			expect(spy).toHaveBeenCalledOnce();
			expect(await tip()).toBe(before);
		});

		it("refuses a head that isn't a commit id, a chapter that isn't an id, and a path with .., a NUL or 5,000 characters, before the store or git", async () => {
			const { second } = await setTwo();
			const spy = vi.spyOn(ReviewChapters.prototype, "place");
			const before = await tip();
			const move = (path: string, chapter: unknown = second) => ({
				head: pr.head(),
				moves: [{ chapter, files: [{ path, whole: true }] }],
			});
			const bodies: unknown[] = [
				{ ...move("a.txt"), head: "--output=x" },
				{ ...move("a.txt"), head: pr.head().slice(0, 7) },
				{ ...move("a.txt"), head: pr.head().toUpperCase() },
				move("a.txt", "../a"),
				move("a.txt", 7),
				move("../a.txt"),
				move("dir/../a.txt"),
				move("a.txt\0"),
				move("/a.txt"),
				move("a".repeat(5000)),
				move(""),
				{ head: pr.head(), moves: [] },
				{ head: pr.head() },
				[],
				null,
			];
			for (const body of bodies) {
				const res = await place(body);
				expect(res.statusCode, JSON.stringify(body)).toBe(400);
			}
			expect(spy).not.toHaveBeenCalled();
			expect(await tip()).toBe(before);
		});

		it("on a session behind a newer patch set: 409 behind, naming the latest, nothing stored", async () => {
			const { second } = await setTwo();
			const first = pr.head();
			const s = await session();
			// Another crb on the clone starts patch set 2.
			const next = pr.moveHead({ "added.txt": "added\n" });
			await s.checkHead();
			const clone = (s as unknown as { repo: string }).repo;
			const slug = (s as unknown as { viewer: string }).viewer;
			await new ReviewService(new RefStore(clone)).ensurePatchset(
				id,
				slug,
				await buildSnapshot(clone, pr.mergeBase, next),
				{
					since: 1,
					shape: "S1",
					baseBranch: "main",
					interdiff: "available",
					carried: [],
				},
			);
			const before = await tip();
			const moved = await place({
				head: first,
				moves: [{ chapter: second, files: [{ path: "a.txt", whole: true }] }],
			});
			expect(moved.statusCode, moved.body).toBe(409);
			expect(moved.json()).toMatchObject({ code: "behind", latest: 2 });
			const removed = await remove({ head: first });
			expect(removed.statusCode, removed.body).toBe(409);
			expect(removed.json()).toMatchObject({ code: "behind", latest: 2 });
			expect(await tip()).toBe(before);
		});

		it("with no split, is refused and stores nothing", async () => {
			const res = await place({
				head: pr.head(),
				moves: [{ chapter: null, files: [{ path: "a.txt", whole: true }] }],
			});
			expect(res.statusCode, res.body).toBe(400);
			expect(await tip()).toBe("");
			// Refused before the patch set would start.
			expect((await get<ReviewView>("/review")).patchset).toBeNull();
		});
	});

	describe("DELETE /chapters", () => {
		it("removes the split; All's files and marks are unchanged; a second removal is refused", async () => {
			await setTwo();
			await markOne();
			const before = await marks();
			const res = await remove({ head: pr.head() });
			expect(res.statusCode, res.body).toBe(200);
			expect(res.json()).toEqual({ split: null });
			expect(await get("/chapters")).toEqual({ split: null });
			expect(await marks()).toEqual(before);
			const last = (await events()).at(-1);
			expect(last).toMatchObject({ type: "chapters-set", by: "human" });
			const stored = await tip();
			const again = await remove({ head: pr.head() });
			expect(again.statusCode, again.body).toBe(400);
			expect((again.json() as { error: string }).error).toMatch(
				/no split to remove/,
			);
			expect(await tip()).toBe(stored);
		});

		it("refuses a stale head (409), a head that isn't a commit id and any other key (400), storing nothing", async () => {
			await setTwo();
			const before = await tip();
			const stale = await remove({ head: "e".repeat(40) });
			expect(stale.statusCode, stale.body).toBe(409);
			const spy = vi.spyOn(ReviewChapters.prototype, "set");
			for (const body of [
				{ head: "HEAD" },
				{ head: pr.head(), replace: false },
				{ head: pr.head(), chapters: [] },
				{ head: pr.head(), state: "reviewed" },
				{},
				null,
			]) {
				const res = await remove(body);
				expect(res.statusCode, JSON.stringify(body)).toBe(400);
			}
			expect(spy).not.toHaveBeenCalled();
			expect(await tip()).toBe(before);
		});

		it("with no split and no patch set, is refused and starts nothing", async () => {
			const res = await remove({ head: pr.head() });
			expect(res.statusCode, res.body).toBe(400);
			expect(await tip()).toBe("");
			expect((await get<ReviewView>("/review")).patchset).toBeNull();
		});
	});

	it("as someone else: both writes are 404, nothing stored", async () => {
		const { second } = await setTwo();
		const before = await tip();
		const other = await registry.open({ pr: pr.arg, viewer: "someone-else" });
		expect((await session(other.id)).chapters).toBeNull();
		const moved = await place(
			{
				head: pr.head(),
				moves: [{ chapter: second, files: [{ path: "a.txt", whole: true }] }],
			},
			other.id,
		);
		expect(moved.statusCode, moved.body).toBe(404);
		expect(moved.json()).toMatchObject({ code: "no-chapters" });
		const removed = await remove({ head: pr.head() }, other.id);
		expect(removed.statusCode, removed.body).toBe(404);
		expect(await tip()).toBe(before);
	});

	it("after a Reset to preset moved the PR on, the old review refuses both writes as it refuses a mark, storing nothing", async () => {
		const { second } = await setTwo();
		const before = await tip();
		// resetToPreset's flag (#resetAway) turns writes() to "old-review"
		// after the session (and its chapters) were made.
		vi.spyOn(await session(), "writes").mockReturnValue("old-review");
		const moved = await place({
			head: pr.head(),
			moves: [{ chapter: second, files: [{ path: "a.txt", whole: true }] }],
		});
		expect(moved.statusCode, moved.body).toBe(409);
		expect(moved.json()).toMatchObject({ code: "read-only" });
		const removed = await remove({ head: pr.head() });
		expect(removed.statusCode, removed.body).toBe(409);
		expect(removed.json()).toMatchObject({ code: "read-only" });
		expect(await tip()).toBe(before);
	});

	it("takes a write only where the reviewer's other writes are taken: another origin is refused", async () => {
		const { second } = await setTwo();
		const before = await tip();
		const res = await send(
			"POST",
			"/chapters/place",
			{
				head: pr.head(),
				moves: [{ chapter: second, files: [{ path: "a.txt", whole: true }] }],
			},
			id,
			{ origin: "http://evil.example" },
		);
		expect(res.statusCode).toBe(403);
		const cross = await send("DELETE", "/chapters", { head: pr.head() }, id, {
			"sec-fetch-site": "cross-site",
		});
		expect(cross.statusCode).toBe(403);
		expect(await tip()).toBe(before);
	});

	/** Gives chapter `parent` a subchapter, so it holds no rows. */
	async function chapters_nest(parent: string) {
		const chapters = await chaptersOf();
		const view = await chapters.read();
		const ids = view.split?.chapters.map((c) => c.id) ?? [];
		await chapters.arrange(
			{
				head: pr.head(),
				chapters: ids.map((cid) =>
					cid === parent
						? { id: cid, chapters: [{ title: "Sub", intro: "" }] }
						: { id: cid },
				),
			},
			ai,
		);
	}
});
