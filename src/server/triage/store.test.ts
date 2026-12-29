import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createBareRepo,
	GIT_TEST_TIMEOUTS,
	testGitEnv,
} from "../../../test/git-fixture.js";
import {
	type ChaptersEvent,
	type EventPayload,
	newEvent,
	type TriageEvent,
} from "../review/events.js";
import { RefStore } from "../review/refStore.js";
import { TriageStore, triageRef } from "./store.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const REVIEW = "01k9e6m2q8x4v7c3n5b0h1j2t6";
const HEAD = "1".repeat(40);
const ref = triageRef(REVIEW, "dan");

let repo: string;
let cleanup: () => void;
let refs: RefStore;
let store: TriageStore;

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
	store = new TriageStore(refs, REVIEW, "dan");
});
afterEach(() => cleanup());

const path = (p: string): TriageEvent =>
	newEvent(
		"triage-path",
		"dan",
		{ head: HEAD, path: p } as never,
		"human",
	) as unknown as TriageEvent;

describe("TriageStore", () => {
	it("the ref is the reviewer's own, beside the chapters'", () => {
		expect(ref).toBe(`refs/crb/reviews/${REVIEW}/reviewers/dan/triage`);
	});

	it("no ref before the first write", async () => {
		expect(await store.revision()).toBe("");
		expect(await store.events()).toEqual([]);
		await store.append(() => null);
		expect(exists()).toBe(false);
	});

	it("appends a triage-path and reads it back", async () => {
		await store.append(() => ({ summary: "path", events: [path("quick")] }));
		const rev = await store.revision();
		expect(rev).toBe(git("rev-parse", ref));
		const { tip, events } = await store.read();
		expect(tip).toBe(rev);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			type: "triage-path",
			by: "human",
			head: HEAD,
			path: "quick",
		});
	});

	it("stamps after the tip's events, in the order built", async () => {
		await store.append(() => ({
			summary: "s",
			events: [path("quick"), path("send-back")],
		}));
		const ts = (await store.events()).map((e) => e.ts);
		expect(ts[1]).toBeGreaterThan(ts[0] as number);
	});

	it("refuses a chapters event", async () => {
		const stray = newEvent(
			"chapters-set",
			"dan",
			{
				patchset: "1".repeat(64),
				overview: "",
				flow: [],
				chapters: [],
				holds: [],
			} as EventPayload<"chapters-set">,
			"human",
		) as ChaptersEvent;
		await expect(
			store.append(() => ({
				summary: "s",
				events: [stray as unknown as TriageEvent],
			})),
		).rejects.toThrow(
			/Refusing to write a chapters-set event to the triage ref/,
		);
		expect(exists()).toBe(false);
	});

	it("rejects a review id that isn't a lowercase ULID", () => {
		expect(() => new TriageStore(refs, "../x", "dan")).toThrow(/review id/);
		expect(() => new TriageStore(refs, REVIEW.toUpperCase(), "dan")).toThrow();
		expect(() => new TriageStore(refs, REVIEW, "Dan/x")).toThrow(/slug/);
	});
});
