import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	NewThreadAnswer,
	NewThreadRequest,
	PrOverview,
	ReviewThread,
	ThreadComments,
	ThreadsView,
	ThreadUpdate,
} from "../../shared/types";
import { ApiError } from "../api";
import { RETRY_DELAYS_MS } from "../files/stateSync";
import { DraftStore, type NewTarget, newThreadKey } from "./drafts";
import { addThread, ThreadWrites } from "./threadWrites";

/** An in-memory Storage. */
function memoryStorage(): Storage {
	const data = new Map<string, string>();
	return {
		get length() {
			return data.size;
		},
		clear: () => data.clear(),
		getItem: (k) => data.get(k) ?? null,
		key: (i) => [...data.keys()][i] ?? null,
		removeItem: (k) => {
			data.delete(k);
		},
		setItem: (k, v) => {
			data.set(k, v);
		},
	};
}

const TARGET: NewTarget = {
	path: "src/a.ts",
	commit: "head1",
	subject: "line",
	startSide: "RIGHT",
	startLine: 3,
	side: "RIGHT",
	line: 3,
	startCol: 4,
	endCol: 9,
};

interface Call {
	req: NewThreadRequest;
	resolve: (a: NewThreadAnswer) => void;
	reject: (e: unknown) => void;
}

let calls: Call[];
let created: NewThreadAnswer[];
let posted: number;
let drafts: DraftStore;

const never = () => new Promise<ThreadUpdate>(() => {});

function setup(store = new DraftStore(() => undefined)) {
	calls = [];
	created = [];
	posted = 0;
	drafts = store;
	return new ThreadWrites({
		reply: never,
		resolve: never,
		edit: never,
		remove: never,
		gone: () => {},
		theirs: () => {},
		applied: () => {},
		drafts,
		knownComments: () => [],
		posted: () => {
			posted++;
		},
		create: (req) =>
			new Promise((resolve, reject) => calls.push({ req, resolve, reject })),
		created: (a) => created.push(a),
	});
}

const thread = (id: string): ReviewThread =>
	({
		id,
		path: "src/a.ts",
		line: 3,
		commit: "head1",
		subject: "line",
		resolved: false,
	}) as ReviewThread;

const answer = (id = "T9"): NewThreadAnswer => ({
	thread: thread(id),
	comments: { threadId: id, comments: [] },
});

const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-01-03T12:00:00Z"));
});
afterEach(() => vi.useRealTimers());

describe("new thread drafts", () => {
	it("is kept from the first keystroke, restored by a reload, and blank is nothing", () => {
		const storage = memoryStorage();
		const a = new DraftStore(() => storage);
		a.bind("k");
		a.setNew("c1", TARGET, "");
		expect(a.get()).toEqual([]);
		a.setNew("c1", TARGET, "W");
		const b = new DraftStore(() => storage);
		b.bind("k");
		expect(b.newThread("c1")).toMatchObject({
			threadId: newThreadKey("c1"),
			text: "W",
			create: { ...TARGET, clientId: "c1" },
		});
		b.setNew("c1", TARGET, "  ");
		expect(b.get()).toEqual([]);
	});

	it("drops a stored new draft it can't read (no lines for a line comment)", () => {
		const storage = memoryStorage();
		storage.setItem(
			"k",
			JSON.stringify([
				{
					threadId: "new:c1",
					text: "x",
					create: {
						clientId: "c1",
						path: "a",
						commit: "h",
						subject: "line",
						createdAt: "t",
					},
				},
				{
					threadId: "new:c2",
					text: "y",
					create: {
						clientId: "c2",
						path: "a",
						commit: "h",
						subject: "file",
						createdAt: "t",
					},
				},
			]),
		);
		const s = new DraftStore(() => storage);
		s.bind("k");
		expect(s.get().map((d) => d.threadId)).toEqual(["new:c2"]);
	});

	it("one started from an agent conversation keeps its link across a reload; a bad one is dropped", () => {
		const storage = memoryStorage();
		const a = new DraftStore(() => storage);
		a.bind("k");
		const agentThread = "01k9e6m2q8x4v7c3n5b0h1j2t6";
		a.setNew("c1", { ...TARGET, agentThread }, "W");
		const b = new DraftStore(() => storage);
		b.bind("k");
		expect(b.newThread("c1")?.create?.agentThread).toBe(agentThread);
		const raw = JSON.parse(storage.getItem("k") ?? "[]");
		raw[0].create.agentThread = 7;
		storage.setItem("k", JSON.stringify(raw));
		const c = new DraftStore(() => storage);
		c.bind("k");
		expect(c.get()).toEqual([]);
	});

	it("isn't anyone's reply box", () => {
		const s = new DraftStore(() => undefined);
		s.setNew("c1", TARGET, "W");
		expect(s.text(newThreadKey("c1"))).toBe("");
	});
});

describe("ThreadWrites: new threads", () => {
	it("posts the draft with its span, shows it as sending, and lists the answer", async () => {
		const w = setup();
		drafts.setNew("c1", TARGET, "Why trim?");
		w.createThread("c1");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.req).toEqual({
			...TARGET,
			clientId: "c1",
			body: "Why trim?",
			attemptedAt: "2026-01-03T12:00:00.000Z",
			retry: false,
		});
		expect(drafts.newThread("c1")?.create?.sending).toMatchObject({
			sentOnce: true,
		});
		expect(w.state().threads.get("new:c1")?.action).toBe("New comment");
		calls[0]?.resolve(answer());
		await flush();
		expect(created.map((a) => a.thread.id)).toEqual(["T9"]);
		expect(drafts.get()).toEqual([]);
		expect(w.state().threads.size).toBe(0);
		expect(posted).toBe(1);
	});

	it("one from an agent conversation posts with it", async () => {
		const w = setup();
		const agentThread = "01k9e6m2q8x4v7c3n5b0h1j2t6";
		drafts.setNew("c1", { ...TARGET, agentThread }, "Why trim?");
		w.createThread("c1");
		expect(calls[0]?.req).toMatchObject({ agentThread, body: "Why trim?" });
		calls[0]?.resolve({ ...answer(), agentThread });
		await flush();
		expect(created[0]?.agentThread).toBe(agentThread);
	});

	it("one from an agent conversation refused (409) keeps its draft and link, and links nothing", async () => {
		const w = setup();
		const agentThread = "01k9e6m2q8x4v7c3n5b0h1j2t6";
		drafts.setNew("c1", { ...TARGET, agentThread }, "Why trim?");
		w.createThread("c1");
		calls[0]?.reject(
			new ApiError(409, "The PR moved on since", undefined, { code: "stale" }),
		);
		await flush();
		expect(created).toEqual([]);
		expect(drafts.newThread("c1")).toMatchObject({
			text: "Why trim?",
			create: { agentThread },
		});
	});

	it("a draft moved to a new head drops its agent conversation (asked on the old one)", () => {
		const w = setup();
		const agentThread = "01k9e6m2q8x4v7c3n5b0h1j2t6";
		drafts.setNew("c1", { ...TARGET, agentThread }, "Why trim?");
		drafts.retarget("c1", "head2");
		expect(drafts.newThread("c1")?.create).toMatchObject({ commit: "head2" });
		expect(drafts.newThread("c1")?.create).not.toHaveProperty("agentThread");
		w.createThread("c1");
		expect(calls[0]?.req).not.toHaveProperty("agentThread");
	});

	it("never sends a blank one, nor one already on its way", () => {
		const w = setup();
		w.createThread("nothing");
		drafts.setNew("c1", TARGET, "x");
		w.createThread("c1");
		w.createThread("c1");
		expect(calls).toHaveLength(1);
	});

	it("a file comment goes without lines", () => {
		const w = setup();
		drafts.setNew(
			"c2",
			{ path: "img.png", commit: "head1", subject: "file" },
			"2x?",
		);
		w.createThread("c2");
		expect(calls[0]?.req).toEqual({
			path: "img.png",
			commit: "head1",
			subject: "file",
			clientId: "c2",
			body: "2x?",
			attemptedAt: "2026-01-03T12:00:00.000Z",
			retry: false,
		});
	});

	it("retries a transient failure with backoff, asking GitHub first", async () => {
		const w = setup();
		drafts.setNew("c1", TARGET, "x");
		w.createThread("c1");
		calls[0]?.reject(new ApiError(502, "Bad gateway"));
		await flush();
		expect(calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] ?? 0);
		expect(calls).toHaveLength(2);
		expect(calls[1]?.req).toMatchObject({
			clientId: "c1",
			retry: true,
			attemptedAt: "2026-01-03T12:00:00.000Z",
		});
	});

	it.each([
		["pending-review", 409, "https://github.com/o/r/pull/1/files"],
		["gone", 404, undefined],
		["stale", 409, undefined],
		["invalid", 400, undefined],
	] as const)(
		"a %s refusal is red, the draft back in its box",
		async (code, status, url) => {
			const w = setup();
			drafts.setNew("c1", TARGET, "Keep me");
			w.createThread("c1");
			calls[0]?.reject(
				new ApiError(status, "no", undefined, {
					code,
					...(url ? { url } : {}),
				}),
			);
			await flush();
			const view = w.state().threads.get("new:c1");
			expect(view?.refused[0]).toMatchObject({ action: "New comment", code });
			expect(drafts.newThread("c1")).toMatchObject({ text: "Keep me" });
			expect(drafts.newThread("c1")?.create?.sending).toBeUndefined();
			expect(w.state().pendingReview).toEqual(url ? { url } : null);
			// Retry sends it again (looking first), the same client id.
			w.retry("new:c1");
			expect(calls[1]?.req).toMatchObject({ clientId: "c1", retry: true });
		},
	);

	it("one left sending by a reload is resent, looked for first", () => {
		const storage = memoryStorage();
		const before = new DraftStore(() => storage);
		before.bind("k");
		before.setNew("c1", TARGET, "x");
		before.markNewSending("c1", "2026-01-03T11:59:00.000Z");
		before.markNewSent("c1");
		const after = new DraftStore(() => storage);
		after.bind("k");
		const w = setup(after);
		w.resume();
		expect(calls[0]?.req).toMatchObject({
			clientId: "c1",
			retry: true,
			attemptedAt: "2026-01-03T11:59:00.000Z",
		});
		expect(w.state().threads.get("new:c1")?.resumed).toBe(true);
	});

	it("discarding drops the draft; one out isn't sent again", async () => {
		const w = setup();
		drafts.setNew("c1", TARGET, "x");
		w.createThread("c1");
		w.discard("new:c1");
		expect(drafts.get()).toEqual([]);
		calls[0]?.reject(new ApiError(502, "Bad gateway"));
		await vi.advanceTimersByTimeAsync(60_000);
		expect(calls).toHaveLength(1);
		expect(w.state().threads.size).toBe(0);
	});
});

describe("ThreadWrites: the hold on a conversation a new thread carries (CAR-492)", () => {
	const CONV = "01k9e6m2q8x4v7c3n5b0h1j2t6";
	let log: string[];

	function setupHold() {
		calls = [];
		created = [];
		log = [];
		drafts = new DraftStore(() => undefined);
		return new ThreadWrites({
			reply: never,
			resolve: never,
			edit: never,
			remove: never,
			gone: () => {},
			theirs: () => {},
			applied: () => {},
			drafts,
			knownComments: () => [],
			create: (req) =>
				new Promise((resolve, reject) => calls.push({ req, resolve, reject })),
			created: (a) => created.push(a),
			hold: (conversation) => {
				log.push(`hold ${conversation}`);
				return (a) => log.push(`release ${a ? a.thread.id : "none"}`);
			},
			landTogether: (a, done, drop) => {
				log.push(`land ${a.thread.id}`);
				done();
				drop();
			},
		});
	}

	it("held from the first send, kept across a transient retry, let go with the answer before it lands", async () => {
		const w = setupHold();
		drafts.setNew("c1", { ...TARGET, agentThread: CONV }, "x");
		w.createThread("c1");
		expect(log).toEqual([`hold ${CONV}`]);
		calls[0]?.reject(new ApiError(502, "Bad gateway"));
		await flush();
		// Waiting out the back-off: still held (a read now could move the card).
		expect(log).toEqual([`hold ${CONV}`]);
		await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] ?? 0);
		expect(calls).toHaveLength(2);
		expect(log).toEqual([`hold ${CONV}`]);
		calls[1]?.resolve(answer("T9"));
		await flush();
		expect(log).toEqual([`hold ${CONV}`, "release T9", "land T9"]);
		expect(created).toHaveLength(1);
	});

	it("refused: let go, no answer", async () => {
		const w = setupHold();
		drafts.setNew("c1", { ...TARGET, agentThread: CONV }, "x");
		w.createThread("c1");
		calls[0]?.reject(new ApiError(409, "no", undefined, { code: "stale" }));
		await flush();
		expect(log).toEqual([`hold ${CONV}`, "release none"]);
		// Retry is a new press: a new hold.
		w.retry("new:c1");
		expect(log.at(-1)).toBe(`hold ${CONV}`);
	});

	it("discarded while it waits out a back-off: let go", async () => {
		const w = setupHold();
		drafts.setNew("c1", { ...TARGET, agentThread: CONV }, "x");
		w.createThread("c1");
		calls[0]?.reject(new ApiError(502, "Bad gateway"));
		await flush();
		w.discard("new:c1");
		expect(log).toEqual([`hold ${CONV}`, "release none"]);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(calls).toHaveLength(1);
	});

	it("discarded while out: let go when its answer fails", async () => {
		const w = setupHold();
		drafts.setNew("c1", { ...TARGET, agentThread: CONV }, "x");
		w.createThread("c1");
		w.discard("new:c1");
		calls[0]?.reject(new ApiError(502, "Bad gateway"));
		await flush();
		expect(log).toEqual([`hold ${CONV}`, "release none"]);
	});

	interface Find {
		resolve: (a: NewThreadAnswer | null) => void;
		reject: (e: unknown) => void;
	}
	let finds: Find[];
	let swaps: string[];
	/** ThreadWrites whose finds (CAR-603) wait for the test, as its posts do. */
	function setupPending() {
		finds = [];
		swaps = [];
		calls = [];
		created = [];
		log = [];
		drafts = new DraftStore(() => undefined);
		return new ThreadWrites({
			reply: never,
			resolve: never,
			edit: never,
			remove: never,
			gone: () => {},
			theirs: () => {},
			applied: () => {},
			drafts,
			knownComments: () => [],
			newId: () => "c2",
			create: (req) =>
				new Promise((resolve, reject) => calls.push({ req, resolve, reject })),
			created: (a) => created.push(a),
			find: (clientId) => {
				log.push(`find ${clientId}`);
				return new Promise((resolve, reject) =>
					finds.push({ resolve, reject }),
				);
			},
			identified: (pendingId, a) =>
				swaps.push(`${pendingId} -> ${a ? a.thread.id : "none"}`),
			hold: (conversation) => {
				log.push(`hold ${conversation}`);
				return (a) => log.push(`release ${a ? a.thread.id : "none"}`);
			},
			landTogether: (a, done, drop) => {
				log.push(`land ${a.thread.id}`);
				done();
				drop();
			},
		});
	}
	/** Posted, answered pending: the stand-in shown, its find out. */
	async function posted(w: ThreadWrites) {
		drafts.setNew("c1", { ...TARGET, agentThread: CONV }, "x");
		w.createThread("c1");
		calls[0]?.resolve({ ...answer("posted:c1"), pending: true });
		await flush();
	}

	it("answered pending (GitHub took it, its id on its way): lands the stand-in at once, keeps the hold, finds the thread (again after a failure), then lets go and swaps it in (CAR-603)", async () => {
		const w = setupPending();
		await posted(w);
		// Shown posted, its draft gone; the conversation still held.
		expect(log).toEqual([`hold ${CONV}`, "find c1", "land posted:c1"]);
		expect(created.map((a) => a.thread.id)).toEqual(["posted:c1"]);
		expect(drafts.newThread("c1")).toBeUndefined();
		finds[0]?.reject(new ApiError(502, "Bad gateway"));
		await flush();
		expect(swaps).toEqual([]);
		await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] ?? 0);
		expect(log.at(-1)).toBe("find c1");
		finds[1]?.resolve({ ...answer("T9"), agentThread: CONV });
		await flush();
		expect(log.slice(-1)).toEqual(["release T9"]);
		expect(swaps).toEqual(["posted:c1 -> T9"]);
		// Never posted again.
		expect(calls).toHaveLength(1);
	});

	it("found without its conversation's link (the server's id read failed): sent again as a retry with the conversation, which links it (CAR-603)", async () => {
		const w = setupPending();
		await posted(w);
		finds[0]?.resolve(answer("T9"));
		await flush();
		expect(calls).toHaveLength(2);
		expect(calls[1]?.req).toMatchObject({
			clientId: "c1",
			agentThread: CONV,
			retry: true,
			body: "x",
		});
		// Still held, nothing swapped until the link is in.
		expect(swaps).toEqual([]);
		calls[1]?.resolve({ ...answer("T9"), agentThread: CONV });
		await flush();
		expect(log.at(-1)).toBe("release T9");
		expect(swaps).toEqual(["posted:c1 -> T9"]);
	});

	it("deleted on GitHub before it was found: the stand-in leaves, the hold is let go, its text back as a draft, and why is listed (CAR-603)", async () => {
		const w = setupPending();
		await posted(w);
		finds[0]?.reject(
			new ApiError(
				404,
				"Posted, but the thread is gone from GitHub",
				undefined,
				{
					code: "gone",
				},
			),
		);
		await flush();
		// A refusal isn't asked again.
		await vi.advanceTimersByTimeAsync(60_000);
		expect(finds).toHaveLength(1);
		expect(swaps).toEqual(["posted:c1 -> none"]);
		expect(log.at(-1)).toBe("release none");
		expect(drafts.newThread("c2")).toMatchObject({
			text: "x",
			create: { ...TARGET, agentThread: CONV, clientId: "c2" },
		});
		expect(drafts.newThread("c2")?.create?.sending).toBeUndefined();
		expect(w.state().threads.get("new:c2")?.refused[0]).toMatchObject({
			action: "New comment",
			error: new Error("GitHub no longer has this comment"),
		});
		expect(calls).toHaveLength(1);
	});

	it("never found as GitHub kept failing: asked a bounded number of times, then the stand-in leaves with why, its text back under the same id (CAR-603)", async () => {
		const w = setupPending();
		await posted(w);
		for (let i = 0; i < 40 && finds.length > i; i++) {
			finds[i]?.reject(new ApiError(502, "Bad gateway"));
			await vi.advanceTimersByTimeAsync(60_000);
		}
		const asked = finds.length;
		expect(asked).toBeLessThan(40);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(finds).toHaveLength(asked);
		expect(swaps).toEqual(["posted:c1 -> none"]);
		expect(log.at(-1)).toBe("release none");
		// Its text back under its own id: Retry looks first, never twice.
		expect(drafts.newThread("c1")).toMatchObject({ text: "x" });
		expect(w.state().threads.get("new:c1")?.refused[0]).toMatchObject({
			action: "New comment",
		});
		expect(calls).toHaveLength(1);
		w.retry("new:c1");
		expect(calls[1]?.req).toMatchObject({ clientId: "c1", retry: true });
	});

	it("not found by its marker (GitHub's list lagging after a restart): never said deleted; its text back under the same id, so Retry goes as a retry that looks first (CAR-603)", async () => {
		const w = setupPending();
		await posted(w);
		finds[0]?.resolve(null);
		await flush();
		expect(swaps).toEqual(["posted:c1 -> none"]);
		expect(log.at(-1)).toBe("release none");
		expect(drafts.newThread("c1")).toMatchObject({
			text: "x",
			create: { ...TARGET, agentThread: CONV, clientId: "c1" },
		});
		expect(drafts.newThread("c2")).toBeUndefined();
		const refusal = w.state().threads.get("new:c1")?.refused[0];
		expect(refusal?.error.message).toBe(
			"Posted, but crb couldn't find it on GitHub yet",
		);
		w.retry("new:c1");
		expect(calls).toHaveLength(2);
		expect(calls[1]?.req).toMatchObject({
			clientId: "c1",
			retry: true,
			body: "x",
		});
	});

	it("a new thread carrying no conversation holds nothing", async () => {
		const w = setupHold();
		drafts.setNew("c1", TARGET, "x");
		w.createThread("c1");
		calls[0]?.resolve(answer("T9"));
		await flush();
		expect(log).toEqual(["land T9"]);
	});
});

describe("addThread", () => {
	it("lists the new thread first in every read's lists, once, with its comments", () => {
		const client = new QueryClient();
		client.setQueryData(["overview"], { readId: "r1" } as PrOverview);
		const view: ThreadsView = { threads: [thread("T1")], complete: true };
		client.setQueryData(["threads", "r1", "summary"], view);
		client.setQueryData(["threads", "r1", "full"], view);
		addThread(client, answer());
		addThread(client, answer());
		for (const stage of ["summary", "full"]) {
			const v = client.getQueryData<ThreadsView>(["threads", "r1", stage]);
			expect(v?.threads.map((t) => t.id)).toEqual(["T9", "T1"]);
		}
		expect(
			client.getQueryData<ThreadComments>(["comments", "r1", "T9"]),
		).toEqual({ threadId: "T9", comments: [] });
	});

	it("an answer that took an agent conversation reads the agent's threads again; one that didn't leaves them", () => {
		const client = new QueryClient();
		client.setQueryData(["agent", "threads"], { threads: [] });
		addThread(client, answer());
		expect(client.getQueryState(["agent", "threads"])?.isInvalidated).toBe(
			false,
		);
		addThread(client, {
			...answer(),
			agentThread: "01k9e6m2q8x4v7c3n5b0h1j2t6",
		});
		expect(client.getQueryState(["agent", "threads"])?.isInvalidated).toBe(
			true,
		);
	});
});
