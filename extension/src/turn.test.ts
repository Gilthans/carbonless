import { describe, expect, it } from "vitest";
import { TURN_PATH, type TurnAnswer } from "../../src/shared/extension";
import type { StoredTurn } from "./storage";
import {
	type Fetched,
	fetchTurn,
	nextTurn,
	type TurnState,
	turnBadgeText,
	turnTitle,
} from "./turn";

const NOW = Date.parse("2026-12-03T10:00:00Z");
const answer = (over: Partial<TurnAnswer> = {}): TurnAnswer => ({
	mine: 0,
	others: 0,
	pending: false,
	asOf: new Date(NOW).toISOString(),
	failed: 0,
	gh: "ok",
	...over,
});
const ok = (over: Partial<TurnAnswer> = {}): TurnState => ({
	kind: "ok",
	answer: answer(over),
});
const crb = { origin: "http://crb.test:4747", key: "k&y=1" };

function stub(status: number, body: unknown = answer()) {
	const calls: { url: string; init: RequestInit }[] = [];
	const fn = (async (url: string, init: RequestInit) => {
		calls.push({ url, init });
		return new Response(JSON.stringify(body), { status });
	}) as unknown as typeof fetch;
	return { fn, calls };
}

describe("fetchTurn", () => {
	it("asks ?key= (encoded), with credentials omitted", async () => {
		const s = stub(200);
		await fetchTurn(crb, s.fn);
		expect(s.calls[0]?.url).toBe(
			`http://crb.test:4747${TURN_PATH}?key=k%26y%3D1`,
		);
		expect(s.calls[0]?.init.credentials).toBe("omit");
	});

	it("leaves ?key out when there is no key", async () => {
		const s = stub(200);
		await fetchTurn({ ...crb, key: null }, s.fn);
		expect(s.calls[0]?.url).toBe(`http://crb.test:4747${TURN_PATH}`);
	});

	it.each<[string, number, unknown, Fetched["kind"]]>([
		["a settled answer", 200, answer({ mine: 1 }), "ok"],
		["a pending one", 200, answer({ pending: true }), "pending"],
		["GitHub unreadable", 200, answer({ gh: "unreadable" }), "gh-unreadable"],
		["a wrong key", 401, {}, "reconnect"],
		["no Home", 404, {}, "unsupported"],
		["a server error", 500, {}, "unreachable"],
		["a body that isn't an answer", 200, { mine: "x" }, "unreachable"],
	])("%s is %s", async (_n, status, body, kind) => {
		expect((await fetchTurn(crb, stub(status, body).fn)).kind).toBe(kind);
	});

	it("gives the answer itself for ok", async () => {
		const a = answer({ mine: 2, others: 5, failed: 1 });
		expect(await fetchTurn(crb, stub(200, a).fn)).toEqual({
			kind: "ok",
			answer: a,
		});
	});

	it("a network error is unreachable", async () => {
		const fn = (async () => {
			throw new TypeError("Failed to fetch");
		}) as unknown as typeof fetch;
		expect(await fetchTurn(crb, fn)).toEqual({ kind: "unreachable" });
	});

	it("a request that outlasts the timeout is unreachable", async () => {
		const fn = ((_url: string, init: RequestInit) =>
			new Promise((_res, rej) => {
				init.signal?.addEventListener("abort", () => rej(new Error("abort")));
			})) as unknown as typeof fetch;
		expect(await fetchTurn(crb, fn, 5)).toEqual({ kind: "unreachable" });
	});
});

describe("turnBadgeText", () => {
	it.each([
		[0, ""],
		[1, "1"],
		[9, "9"],
		[10, "9+"],
	])("a total of %i is %j", (n, text) => {
		expect(
			turnBadgeText(ok({ mine: Math.min(n, 1), others: Math.max(n - 1, 0) })),
		).toBe(text);
	});

	it("is empty in every state but ok", () => {
		for (const kind of [
			"none",
			"loading",
			"unreachable",
			"reconnect",
			"unsupported",
			"gh-unreadable",
		] as const)
			expect(turnBadgeText({ kind })).toBe("");
	});
});

describe("turnTitle", () => {
	const title = (s: TurnState) => turnTitle(s, NOW);

	it.each([
		[{ kind: "none" }, "Open in crb"],
		[{ kind: "unsupported" }, "Open in crb"],
		[{ kind: "loading" }, "Open in crb · loading your turn…"],
		[{ kind: "unreachable" }, "crb isn't reachable"],
		[{ kind: "reconnect" }, "Reconnect in crb's settings"],
		[{ kind: "gh-unreadable" }, "crb can't read GitHub"],
	] as [TurnState, string][])("%j reads %s", (state, text) => {
		expect(title(state)).toBe(text);
	});

	it("lists the counts, dropping a zero part", () => {
		expect(title(ok({ mine: 2, others: 5 }))).toBe(
			"Your turn: 2 of yours, 5 to review",
		);
		expect(title(ok({ others: 5 }))).toBe("Your turn: 5 to review");
		expect(title(ok({ mine: 2 }))).toBe("Your turn: 2 of yours");
		expect(title(ok())).toBe("Open in crb");
	});

	it("says how many repos couldn't be read", () => {
		expect(title(ok({ others: 5, failed: 1 }))).toBe(
			"Your turn: 5 to review · 1 repo couldn't be read",
		);
		expect(title(ok({ others: 5, failed: 2 }))).toBe(
			"Your turn: 5 to review · 2 repos couldn't be read",
		);
	});

	it("says how old the answer is past 3 minutes, not before", () => {
		const at = (min: number) => new Date(NOW - min * 60_000).toISOString();
		expect(title(ok({ others: 5, asOf: at(3) }))).toBe(
			"Your turn: 5 to review",
		);
		expect(title(ok({ others: 5, asOf: at(8) }))).toBe(
			"Your turn: 5 to review · checked 8 min ago",
		);
		expect(title(ok({ others: 5, failed: 1, asOf: at(8) }))).toBe(
			"Your turn: 5 to review · 1 repo couldn't be read · checked 8 min ago",
		);
	});
});

describe("nextTurn", () => {
	const good = (over: Partial<TurnAnswer>): StoredTurn => ({
		answer: answer(over),
		good: true,
	});
	const got = (over: Partial<TurnAnswer>): Fetched => ok(over) as Fetched;

	it("pops on a rise between two good answers, not on a drop or equal", () => {
		const prev = good({ mine: 1, others: 1 });
		expect(nextTurn(prev, got({ others: 2, mine: 1 })).pop).toBe(true);
		expect(nextTurn(prev, got({ mine: 1 })).pop).toBe(false);
		expect(nextTurn(prev, got({ mine: 1, others: 1 })).pop).toBe(false);
	});

	it("a rise counts across the split (mine + others)", () => {
		expect(nextTurn(good({ mine: 2 }), got({ others: 3 })).pop).toBe(true);
	});

	it("doesn't pop when a repo has just come back (failed fell), pops when none did", () => {
		expect(
			nextTurn(
				good({ mine: 1, others: 1, failed: 1 }),
				got({ mine: 2, others: 2 }),
			).pop,
		).toBe(false);
		expect(
			nextTurn(good({ mine: 1, others: 1 }), got({ mine: 2, others: 1 })).pop,
		).toBe(true);
	});

	it("never pops on the first good answer", () => {
		expect(nextTurn(null, got({ mine: 3 })).pop).toBe(false);
	});

	it("never pops on the first good answer after a non-good state", () => {
		let s = nextTurn(good({ mine: 1 }), { kind: "unreachable" });
		expect(s.state).toEqual({ kind: "unreachable" });
		expect(s.store?.good).toBe(false);
		s = nextTurn(s.store, got({ mine: 5 }));
		expect(s.pop).toBe(false);
		expect(s.store).toEqual(good({ mine: 5 }));
		expect(nextTurn(s.store, got({ mine: 6 })).pop).toBe(true);
	});

	it.each([
		{ kind: "reconnect" },
		{ kind: "unsupported" },
		{ kind: "gh-unreadable" },
	] as const)("%j is a non-good state", (state) => {
		const s = nextTurn(good({ mine: 1 }), state);
		expect(s.state).toEqual(state);
		expect(s.store?.good).toBe(false);
		expect(s.pop).toBe(false);
		expect(nextTurn(null, state).store).toBeNull();
	});

	it("pending keeps the last good answer on show, and good", () => {
		const prev = good({ mine: 1 });
		const s = nextTurn(prev, { kind: "pending" });
		expect(s).toEqual({
			state: { kind: "ok", answer: prev.answer },
			store: prev,
			pop: false,
		});
	});

	it("pending with no stored answer is loading, not an empty count", () => {
		expect(nextTurn(null, { kind: "pending" })).toEqual({
			state: { kind: "loading" },
			store: null,
			pop: false,
		});
	});

	it("pending after a non-good state shows the stored answer, and the next higher good one doesn't pop", () => {
		const stale: StoredTurn = { answer: answer({ mine: 4 }), good: false };
		const s = nextTurn(stale, { kind: "pending" });
		expect(s.state).toEqual({ kind: "ok", answer: stale.answer });
		expect(s.store).toEqual(stale);
		expect(nextTurn(s.store, got({ mine: 9 })).pop).toBe(false);
	});

	it("a pending answer between two good ones doesn't break a later rise", () => {
		const a = nextTurn(null, got({ mine: 1 }));
		const p = nextTurn(a.store, { kind: "pending" });
		expect(nextTurn(p.store, got({ mine: 2 })).pop).toBe(true);
	});

	it("after a restart a stored good answer then a higher one pops", () => {
		expect(nextTurn(good({ mine: 2 }), got({ mine: 3 })).pop).toBe(true);
	});
});
