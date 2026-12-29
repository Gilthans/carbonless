import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createBareRepo,
	GIT_TEST_TIMEOUTS,
	testGitEnv,
} from "../../../test/git-fixture.js";
import {
	type ChaptersEvent,
	type CrbEvent,
	type EventPayload,
	newEvent,
} from "../review/events.js";
import { RefStore } from "../review/refStore.js";
import { ChaptersStore, chaptersRef } from "./store.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const REVIEW = "01k9e6m2q8x4v7c3n5b0h1j2t6";
const PS1 = "1".repeat(64);
const ref = chaptersRef(REVIEW, "dan");

let repo: string;
let cleanup: () => void;
let refs: RefStore;
let store: ChaptersStore;

const git = (...args: string[]) =>
	execFileSync("git", args, {
		cwd: repo,
		encoding: "utf8",
		env: testGitEnv(),
	}).trim();
const exists = () => {
	try {
		git("rev-parse", "--verify", "--quiet", ref);
		return true;
	} catch {
		return false;
	}
};

beforeEach(() => {
	({ path: repo, cleanup } = createBareRepo());
	refs = new RefStore(repo);
	store = new ChaptersStore(refs, REVIEW, "dan");
});
afterEach(() => cleanup());

/** A chapter text on PS1 by the reviewer, stamped `ts` (the store restamps it). */
const text = (title: string, ts = 1): ChaptersEvent =>
	newEvent(
		"chapter-text",
		"dan",
		{
			patchset: PS1,
			chapter: "01jf0000000000000000000001",
			title,
		} as EventPayload<"chapter-text">,
		"human",
		ts,
	) as ChaptersEvent;

describe("ChaptersStore", () => {
	it("the ref is the reviewer's own, beside the glossary's", () => {
		expect(ref).toBe(`refs/crb/reviews/${REVIEW}/reviewers/dan/chapters`);
		expect(() => new ChaptersStore(refs, "../x", "dan")).toThrow();
		expect(() => new ChaptersStore(refs, REVIEW, "Dan/x")).toThrow();
	});

	it("the revision is empty before the first write and moves with each", async () => {
		expect(await store.revision()).toBe("");
		await store.append(() => ({ summary: "one", events: [text("a")] }));
		const first = await store.revision();
		expect(first).toBe(git("rev-parse", ref));
		await store.append(() => ({ summary: "two", events: [text("b")] }));
		const second = await store.revision();
		expect(second).not.toBe(first);
		expect(second).toBe(git("rev-parse", ref));
		expect((await store.events()).map((e) => e.type)).toEqual([
			"chapter-text",
			"chapter-text",
		]);
	});

	it("no ref until the first write", async () => {
		expect(await store.events()).toEqual([]);
		// A build that writes nothing leaves no ref, and neither does a refusal.
		await store.append(() => null);
		await expect(
			store.append(() => {
				throw new Error("refused");
			}),
		).rejects.toThrow("refused");
		expect(exists()).toBe(false);
		expect(await store.revision()).toBe("");
	});

	it("events are stamped after the tip's, in the order built", async () => {
		// A first event stamped in the future, written past the store.
		const future = Date.now() + 10 * 60_000;
		await refs.appendEvents(ref, "s", [text("a", future)], "dan");
		await store.append(() => ({
			summary: "s",
			events: [text("b", 5), text("c", 5)],
		}));
		const ts = (await store.events()).map((e) => e.ts);
		expect(ts[0]).toBe(future);
		expect(ts[1]).toBeGreaterThan(future);
		expect(ts[2]).toBeGreaterThan(ts[1] as number);
	});

	it("two appends at once both land, the second built on the first", async () => {
		const seen: CrbEvent[][] = [];
		const build = (title: string) => (events: CrbEvent[]) => {
			seen.push(events);
			return { summary: title, events: [text(title)] };
		};
		await Promise.all([store.append(build("a")), store.append(build("b"))]);
		const events = await store.events();
		expect(
			events.map((e) => (e.type === "chapter-text" ? e.title : "")),
		).toEqual(["a", "b"]);
		// The second's build saw the first's event.
		const last = seen.at(-1) ?? [];
		expect(last.map((e) => (e.type === "chapter-text" ? e.title : ""))).toEqual(
			["a"],
		);
	});

	it("a refused write doesn't block the next", async () => {
		await expect(
			store.append(() => {
				throw new Error("no");
			}),
		).rejects.toThrow("no");
		await store.append(() => ({ summary: "s", events: [text("a")] }));
		expect(await store.events()).toHaveLength(1);
	});

	it("an event that is not a chapters event lands nothing", async () => {
		const mark = newEvent(
			"line-marks",
			"dan",
			{
				patchset: PS1,
				files: [
					{ path: "a.txt", marks: [{ state: "reviewed", new: [[1, 2]] }] },
				],
			},
			"human",
		) as unknown as ChaptersEvent;
		await expect(
			store.append(() => ({ summary: "s", events: [text("a"), mark] })),
		).rejects.toThrow(/line-marks event to the chapters ref/);
		expect(exists()).toBe(false);
	});

	it("an event the writer would refuse lands nothing", async () => {
		// A mark field on a chapters event: validateForWrite refuses it.
		const bad = { ...text("a"), state: "reviewed" } as unknown as ChaptersEvent;
		await expect(
			store.append(() => ({ summary: "s", events: [bad] })),
		).rejects.toThrow(/mark/);
		expect(exists()).toBe(false);
	});
});
