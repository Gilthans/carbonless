import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFileAtomic } from "../../../test/fake-gh/atomic.mjs";
import {
	type FakeArtifacts,
	prView,
	release,
	type Scenario,
} from "../../../test/fake-gh/scenario.js";
import { GIT_TEST_TIMEOUTS } from "../../../test/git-fixture.js";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture.js";
import { quietFor } from "../../../test/sleep.js";
import { PUSH_HOLD_MS, SessionRegistry } from "../registry.js";
import { startServer } from "../serve.js";
import { Session } from "../session.js";
import { TEST_HOOKS_ENV } from "../testHooks.js";
import { RETRY_FIRST_MS } from "./push.js";
import { artifactSyncOn, SYNC_EVERY_MS, startArtifactSync } from "./tick.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

type Item = FakeArtifacts["items"][number];

/** Past the registry's idle time (30 min). */
const IDLE = 31 * 60_000;

/** GitHub's artifacts for the PR, in the fake gh's scenario. */
const editGithub = (edit: (a: FakeArtifacts, s: Scenario) => void) => {
	const path = process.env.CRB_FAKE_GH ?? "";
	const s = JSON.parse(readFileSync(path, "utf8")) as Scenario;
	const entry = s.prs["12"];
	if (!entry) throw new Error("no PR 12");
	entry.artifacts ??= { items: [] };
	edit(entry.artifacts, s);
	writeFileAtomic(path, JSON.stringify(s, null, "\t"));
};
const onGithub = (): Item[] =>
	(JSON.parse(readFileSync(process.env.CRB_FAKE_GH ?? "", "utf8")) as Scenario)
		.prs["12"]?.artifacts?.items ?? [];
const report = (number: number, name: string): Item => ({
	number,
	creator: "perf-bot",
	name,
	type: "generic",
	versions: [
		{
			commit_oid: null,
			body: `${name}\n`,
			actor: "perf-bot",
			created_at: "2026-12-15T10:00:00Z",
		},
	],
});

/** `s` seconds from now, as GitHub names a time (epoch seconds). */
const inSeconds = (s: number) => Math.floor(Date.now() / 1000) + s;

/** gh's calls about the PR's artifacts, one per line. */
const artifactCalls = (pr: PrFixture) =>
	pr
		.ghLog()
		.split("\n")
		.filter((l) => /pulls\/12\/artifacts/.test(l));

describe("the background sync of the open reviews' artifacts (CAR-617)", () => {
	let pr: PrFixture;
	let registry: SessionRegistry;
	let session: Session;
	let sync: ReturnType<typeof startArtifactSync>;
	let logged: string[];

	beforeEach(async () => {
		// The clock moves by hand (the idle times, the pull's gap, a retry's
		// wait); it also runs on, for what waits on a real process.
		vi.useFakeTimers({
			toFake: ["Date", "setTimeout", "clearTimeout"],
			shouldAdvanceTime: true,
		});
		pr = createPrFixture();
		registry = new SessionRegistry();
		({ session } = await registry.open({ pr: pr.arg }));
		logged = [];
		sync = startArtifactSync({
			open: () => registry.list(),
			log: (m) => logged.push(m),
		});
	});
	afterEach(async () => {
		sync.stop();
		await registry.closeAll();
		await pr.cleanup();
		vi.useRealTimers();
		expect(logged).toEqual([]);
	});

	/** Time passes with no timer firing. */
	const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);
	/** One tick, a minute after the last, and everything it started. */
	const tick = async () => {
		pass(SYNC_EVERY_MS);
		await sync.tick();
		await session.githubArtifactsIdle();
	};
	const storeOf = (s = session) => {
		if (!s.artifactStore) throw new Error("no store");
		return s.artifactStore;
	};
	/** A version the reviewer attached, the session's push not told of it. */
	const version = (text: string) =>
		storeOf().attach({
			commit: pr.head(),
			side: "head",
			path: "notes.md",
			content: new TextEncoder().encode(text),
			mediaType: "text/markdown",
		});
	/** `notes.md` with sync on, as a session finds it after a restart. */
	const synced = async () => {
		await version("one\n");
		await storeOf().setSync("notes.md", true, "notes.md");
	};
	const bodies = () =>
		onGithub()
			.find((a) => a.name === "notes.md")
			?.versions.map((v) => v.body) ?? [];
	const imports = async () =>
		(await storeOf().read()).flatMap((v) => (v.origin ? [v.origin.name] : []));
	const isOpen = async () => {
		await registry.sweep();
		return registry.openIds().includes(session.id);
	};
	const failPushes = () =>
		editGithub((_, s) => {
			s.failNext = { op: "artifact-push", status: 502, times: 1000 };
		});

	it("pulls a new GitHub artifact with no page request", async () => {
		editGithub((a) => a.items.push(report(1, "Perf")));
		await tick();
		expect(await imports()).toEqual(["Perf"]);
		editGithub((a) => a.items.push(report(2, "Coverage")));
		await tick();
		expect(await imports()).toEqual(["Perf", "Coverage"]);
	});

	it("checks a synced path once: what GitHub lacks is pushed", async () => {
		await synced();
		await tick();
		expect(bodies()).toEqual(["one\n"]);
	});

	it("an unchanged list costs one conditional GET and nothing else", async () => {
		editGithub((a) => a.items.push(report(1, "Perf")));
		await synced();
		await tick();
		// The push changed GitHub's list: read and checked once more.
		await tick();
		const before = pr.ghLog().length;
		await tick();
		const calls = pr.ghLog().slice(before).trim().split("\n");
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatch(/artifacts\?commit_oid=all.* If-None-Match: /);
	});

	it("a changed list checks the synced paths", async () => {
		await synced();
		await tick();
		await tick();
		// A version that reached this machine from another, not pushed there.
		await version("two\n");
		await tick();
		expect(bodies()).toEqual(["one\n"]);
		editGithub((a) => a.items.push(report(9, "Other")));
		await tick();
		expect(bodies()).toEqual(["one\n", "two\n"]);
	});

	it("a change the page's own pull read is checked by the next tick", async () => {
		await synced();
		await tick();
		await tick();
		await version("two\n");
		editGithub((a) => a.items.push(report(9, "Other")));
		pass(SYNC_EVERY_MS);
		await session.artifacts();
		await session.githubArtifactsIdle();
		expect(bodies()).toEqual(["one\n"]);
		await tick();
		expect(bodies()).toEqual(["one\n", "two\n"]);
	});

	it("a list asked again for an artifact that can't be read is not a change", async () => {
		editGithub((a) =>
			a.items.push({ ...report(1, "Broken"), failRead: "http" }),
		);
		await synced();
		await tick();
		await tick();
		const checks = () =>
			artifactCalls(pr).filter((l) => /\?per_page=1 /.test(l)).length;
		const before = checks();
		await tick();
		await tick();
		expect(checks()).toBe(before);
	});

	it("is no use of a review: an idle one still closes, and none is opened again", async () => {
		const used = registry.list()[0]?.lastUsed;
		await tick();
		pass(IDLE);
		await tick();
		expect(registry.list()[0]?.lastUsed).toBe(used);
		expect(await isOpen()).toBe(false);
		const before = pr.ghLog().length;
		await tick();
		expect(pr.ghLog().slice(before)).toBe("");
		expect(registry.openIds()).toEqual([]);
	});

	it("a failed push waiting to retry holds its review open, until it has landed", async () => {
		failPushes();
		await synced();
		await tick();
		pass(IDLE);
		expect(await isOpen()).toBe(true);
		editGithub((_, s) => {
			delete s.failNext;
		});
		await vi.advanceTimersByTimeAsync(RETRY_FIRST_MS);
		await session.githubArtifactsIdle();
		expect(bodies()).toEqual(["one\n"]);
		expect(await isOpen()).toBe(false);
	});

	it("holds it for 24 h after its last use at most; no retry after the close", async () => {
		failPushes();
		await synced();
		await tick();
		const used = registry.list()[0]?.lastUsed ?? 0;
		vi.setSystemTime(used + PUSH_HOLD_MS - 60_000);
		expect(await isOpen()).toBe(true);
		vi.setSystemTime(used + PUSH_HOLD_MS + 1);
		expect(await isOpen()).toBe(false);
		await session.close();
		const before = pr.ghLog().length;
		await vi.advanceTimersByTimeAsync(20 * 60_000);
		expect(pr.ghLog().slice(before)).toBe("");
	});

	it("a push under way holds its review open", async () => {
		editGithub((_, s) => {
			s.hold = [...(s.hold ?? []), "artifact-push"];
		});
		await synced();
		pass(SYNC_EVERY_MS);
		await sync.tick();
		await vi.waitFor(
			() =>
				expect(artifactCalls(pr).some((l) => / -X PUT /.test(l))).toBe(true),
			{ timeout: 10_000 },
		);
		pass(IDLE);
		expect(await isOpen()).toBe(true);
		release(process.env.CRB_FAKE_GH ?? "", "artifact-push");
		await session.githubArtifactsIdle();
		expect(await isOpen()).toBe(false);
	});

	it("a push GitHub refuses for good doesn't hold it", async () => {
		editGithub((a) => {
			a.writeDenied = true;
		});
		await synced();
		await tick();
		expect(artifactCalls(pr).some((l) => / -X PUT /.test(l))).toBe(true);
		pass(IDLE);
		expect(await isOpen()).toBe(false);
	});

	/** Reads of one artifact's newest version: a push's check of a side. */
	const checks = () =>
		artifactCalls(pr).filter((l) => /\?per_page=1 /.test(l)).length;
	/** `notes.md`'s sync as a page would show it. */
	const syncState = async () =>
		(await session.artifacts()).sync.find((s) => s.path === "notes.md");
	/** GitHub's read of the viewer's own artifact fails from now on. */
	const failOurRead = () =>
		editGithub((a) => {
			const ours = a.items.find((x) => x.name === "notes.md");
			if (!ours) throw new Error("no artifact of ours");
			ours.failRead = "http";
		});

	it("a check that only failed to read GitHub owes nothing: the idle review closes", async () => {
		await synced();
		await tick();
		await tick();
		failOurRead();
		editGithub((a) => a.items.push(report(9, "Other")));
		await tick();
		expect(await syncState()).toMatchObject({
			state: "failed",
			retrying: true,
		});
		pass(IDLE);
		expect(await isOpen()).toBe(false);
	});

	it("a version attached while GitHub can't be read is owed: it holds", async () => {
		await synced();
		await tick();
		await tick();
		failOurRead();
		await session.attachArtifact({
			side: "head",
			path: "notes.md",
			content: new TextEncoder().encode("two\n"),
			mediaType: "text/markdown",
		});
		await session.githubArtifactsIdle();
		pass(IDLE);
		expect(await isOpen()).toBe(true);
	});

	it("the first tick after a page's read doesn't check again what that read checked", async () => {
		// GitHub holds what there is already: the check writes nothing.
		editGithub((a) =>
			a.items.push({
				number: 5,
				creator: "Octo_Cat",
				name: "notes.md",
				type: "generic",
				versions: [
					{
						commit_oid: null,
						body: "one\n",
						actor: "Octo_Cat",
						created_at: "2026-12-15T10:00:00Z",
					},
				],
			}),
		);
		await synced();
		pass(SYNC_EVERY_MS);
		await session.artifacts();
		await session.githubArtifactsIdle();
		const before = checks();
		expect(before).toBeGreaterThan(0);
		await tick();
		expect(checks()).toBe(before);
	});

	it("after a first list that failed, the answer is a change: checked", async () => {
		editGithub((a) => {
			a.unavailable = 404;
		});
		// No synced path yet: the session's first check reads nothing.
		await tick();
		// Turned on, with a version, as from another machine: not sent.
		await synced();
		editGithub((a) => {
			delete a.unavailable;
		});
		pass(10 * 60_000);
		await tick();
		expect(bodies()).toEqual(["one\n"]);
	});

	it("a failing list isn't asked again for 10 minutes; a Refresh asks", async () => {
		editGithub((_, s) => {
			s.failNext = { op: "artifacts", status: 502, times: 1000 };
		});
		await tick();
		const asked = artifactCalls(pr).length;
		expect(asked).toBeGreaterThan(0);
		for (let i = 0; i < 9; i++) await tick();
		expect(artifactCalls(pr)).toHaveLength(asked);
		await session.refresh();
		await session.githubArtifactsIdle();
		const refreshed = artifactCalls(pr).length;
		expect(refreshed).toBeGreaterThan(asked);
		// The Refresh's failure starts its own wait.
		for (let i = 0; i < 10; i++) await tick();
		expect(artifactCalls(pr).length).toBeGreaterThan(refreshed);
	});

	it.each([
		["x-ratelimit-reset", () => ({ rateLimitReset: inSeconds(20 * 60) })],
		["retry-after", () => ({ retryAfter: 20 * 60 })],
	])("a rate-limited list waits for the time %s names", async (_, named) => {
		editGithub((a) => Object.assign(a, { rateLimited: true }, named()));
		await tick();
		const asked = artifactCalls(pr).length;
		for (let i = 0; i < 18; i++) await tick();
		expect(artifactCalls(pr)).toHaveLength(asked);
		await tick();
		await tick();
		expect(artifactCalls(pr).length).toBeGreaterThan(asked);
	});

	it("skips a merged or closed PR, as the session last read it", async () => {
		editGithub((_, s) => {
			const entry = s.prs["12"];
			if (!entry) throw new Error("no PR 12");
			entry.view = prView({
				headRefOid: pr.head(),
				baseRefName: "main",
				state: "CLOSED",
			});
		});
		await synced();
		// Still open as far as the session has read: ticked.
		await tick();
		expect(artifactCalls(pr).length).toBeGreaterThan(0);
		await session.checkHead();
		const before = pr.ghLog().length;
		await tick();
		expect(pr.ghLog().slice(before)).toBe("");
	});

	it("skips a review that writes no artifacts (--viewer someone else)", async () => {
		await registry.closeAll();
		registry = new SessionRegistry();
		({ session } = await registry.open({ pr: pr.arg, viewer: "someone" }));
		const before = pr.ghLog().length;
		await tick();
		expect(pr.ghLog().slice(before)).toBe("");
	});

	/**
	 * A tick with GitHub's list held: resolves once gh is asked, with the
	 * tick still running (boxed, so that awaiting this doesn't await it).
	 */
	const heldTick = async () => {
		editGithub((_, s) => {
			s.hold = [...(s.hold ?? []), "artifacts"];
		});
		pass(SYNC_EVERY_MS);
		const running = sync.tick();
		await vi.waitFor(() => expect(artifactCalls(pr)).toHaveLength(1), {
			timeout: 10_000,
		});
		return { running };
	};

	it("stopped mid-tick, it starts nothing more", async () => {
		await synced();
		const { running } = await heldTick();
		sync.stop();
		release(process.env.CRB_FAKE_GH ?? "", "artifacts");
		await running;
		await session.githubArtifactsIdle();
		await tick();
		// The list asked before the stop: no check, no push, no further tick.
		expect(artifactCalls(pr)).toHaveLength(1);
	});

	it("closeAll waits for a pull under way, and no gh follows it", async () => {
		editGithub((a) => a.items.push(report(1, "Perf")));
		// Held in a read of the store, which the close's abort doesn't end.
		const store = storeOf();
		const importState = store.importState.bind(store);
		let letGo = () => {};
		const held = new Promise<void>((resolve) => {
			letGo = resolve;
		});
		const asked = vi
			.spyOn(store, "importState")
			.mockImplementation(async () => {
				await held;
				return importState();
			});
		pass(SYNC_EVERY_MS);
		const running = sync.tick();
		await vi.waitFor(() => expect(asked).toHaveBeenCalled(), {
			timeout: 10_000,
		});
		let closed = false;
		const closing = registry.closeAll().then(() => {
			closed = true;
		});
		await quietFor(500, "a close that didn't wait for the pull");
		expect(closed).toBe(false);
		letGo();
		await closing;
		const before = pr.ghLog().length;
		await running;
		await tick();
		expect(pr.ghLog().slice(before)).toBe("");
	});
});

describe("startArtifactSync's ticks", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	/** A review whose sync ends when told to. */
	const review = () => {
		let end: () => void = () => {};
		const syncArtifacts = vi.fn(
			(_stop?: AbortSignal) =>
				new Promise<void>((resolve) => {
					end = resolve;
				}),
		);
		return { session: { syncArtifacts }, end: () => end() };
	};

	it("every minute; a review still syncing is skipped and delays no other; none after stop", async () => {
		vi.useFakeTimers();
		const slow = review();
		const quick = { session: { syncArtifacts: vi.fn(async () => {}) } };
		const sync = startArtifactSync({ open: () => [slow, quick] });
		const calls = () => [
			slow.session.syncArtifacts.mock.calls.length,
			quick.session.syncArtifacts.mock.calls.length,
		];
		await vi.advanceTimersByTimeAsync(SYNC_EVERY_MS - 1);
		expect(calls()).toEqual([0, 0]);
		await vi.advanceTimersByTimeAsync(1);
		expect(calls()).toEqual([1, 1]);
		// The slow one is still under way: not again, and the other isn't held.
		await vi.advanceTimersByTimeAsync(SYNC_EVERY_MS);
		expect(calls()).toEqual([1, 2]);
		slow.end();
		await vi.advanceTimersByTimeAsync(SYNC_EVERY_MS);
		expect(calls()).toEqual([2, 3]);
		slow.end();
		sync.stop();
		await vi.advanceTimersByTimeAsync(5 * SYNC_EVERY_MS);
		await sync.tick();
		expect(calls()).toEqual([2, 3]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("one review's failure is logged and stops neither the others nor the next tick", async () => {
		const logged: string[] = [];
		const bad = {
			session: {
				syncArtifacts: vi.fn(async () => {
					throw new Error("boom");
				}),
			},
		};
		const good = { session: { syncArtifacts: vi.fn(async () => {}) } };
		const sync = startArtifactSync({
			open: () => [bad, good],
			log: (m) => logged.push(m),
		});
		await sync.tick();
		await sync.tick();
		sync.stop();
		expect(good.session.syncArtifacts).toHaveBeenCalledTimes(2);
		expect(logged).toEqual([
			"artifact sync failed: boom",
			"artifact sync failed: boom",
		]);
	});

	it("is off under the test harness", () => {
		expect(artifactSyncOn(null)).toBe(true);
		expect(artifactSyncOn("0123456789abcdef0123456789abcdef")).toBe(false);
	});
});

describe("crb serve's artifact sync (CAR-617)", () => {
	let pr: PrFixture;
	let server: Awaited<ReturnType<typeof startServer>> | null = null;
	const hooks = process.env[TEST_HOOKS_ENV];

	beforeEach(() => {
		pr = createPrFixture();
		// The ticks' clock alone: everything else runs as it does.
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	});
	afterEach(async () => {
		await server?.close();
		server = null;
		await pr.cleanup();
		vi.useRealTimers();
		if (hooks === undefined) delete process.env[TEST_HOOKS_ENV];
		else process.env[TEST_HOOKS_ENV] = hooks;
	});

	/** A started server with the PR's review open over its API, a minute on. */
	const served = async () => {
		server = await startServer({ port: 0 });
		await server.background;
		const res = await fetch(`${server.url}/api/reviews`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ pr: pr.arg }),
		});
		expect(res.status, await res.text()).toBe(200);
		expect(artifactCalls(pr)).toEqual([]);
		await vi.advanceTimersByTimeAsync(SYNC_EVERY_MS);
	};

	it("reads an open review's GitHub artifacts with no page", async () => {
		delete process.env[TEST_HOOKS_ENV];
		await served();
		await vi.waitFor(() => expect(artifactCalls(pr)).toHaveLength(1), {
			timeout: 10_000,
		});
		await server?.close();
		await vi.advanceTimersByTimeAsync(5 * SYNC_EVERY_MS);
		expect(artifactCalls(pr)).toHaveLength(1);
	});

	it("not under the test harness", async () => {
		process.env[TEST_HOOKS_ENV] = "0123456789abcdef0123456789abcdef";
		// A tick calls this as its timer fires: nothing to wait for.
		const ticked = vi.spyOn(Session.prototype, "syncArtifacts");
		await served();
		expect(ticked).not.toHaveBeenCalled();
		ticked.mockRestore();
	});
});
