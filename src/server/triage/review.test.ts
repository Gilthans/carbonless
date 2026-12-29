import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createBareRepo,
	GIT_TEST_TIMEOUTS,
} from "../../../test/git-fixture.js";
import { RefStore } from "../review/refStore.js";
import { ReviewTriage } from "./review.js";
import { TriageStore } from "./store.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const REVIEW = "01k9e6m2q8x4v7c3n5b0h1j2t6";
const HEAD = "1".repeat(40);
const OTHER = "2".repeat(40);

let cleanup: () => void;
let store: TriageStore;
let triage: ReviewTriage;
let head = HEAD;

beforeEach(() => {
	let path: string;
	({ path, cleanup } = createBareRepo());
	store = new TriageStore(new RefStore(path), REVIEW, "dan");
	head = HEAD;
	triage = new ReviewTriage({
		store,
		slug: "dan",
		pinned: null,
		head: () => head,
	});
});
afterEach(() => cleanup());

describe("ReviewTriage.recordPath", () => {
	it("the same head and path again leaves the ref's tip where it was", async () => {
		await triage.recordPath(HEAD, "quick");
		const tip = await store.revision();
		expect(tip).not.toBe("");
		await triage.recordPath(HEAD, "quick");
		expect(await store.revision()).toBe(tip);
	});

	it("another path, or another head, still appends", async () => {
		await triage.recordPath(HEAD, "quick");
		let tip = await store.revision();
		await triage.recordPath(HEAD, "send-back");
		expect(await store.revision()).not.toBe(tip);
		tip = await store.revision();
		head = OTHER;
		await triage.recordPath(OTHER, "send-back");
		expect(await store.revision()).not.toBe(tip);
		tip = await store.revision();
		// Back to the first path after another: a new choice.
		await triage.recordPath(OTHER, "quick");
		expect(await store.revision()).not.toBe(tip);
	});
});
