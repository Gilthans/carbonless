import { describe, expect, it } from "vitest";
import {
	type AttentionHolder,
	type AttentionKind,
	nextPrefill,
	nextProblem,
	type PrAttention,
	reasonText,
	sameLogin,
} from "./attention";

const holder = (
	login: string,
	kind: AttentionKind = "requested",
	team = false,
): AttentionHolder => ({
	login,
	kind,
	reason: reasonText(kind, "ann"),
	since: null,
	...(team ? { team: true as const } : {}),
});

const set = (p: Partial<PrAttention>): PrAttention => ({
	holders: [],
	author: "ann",
	reviewers: [],
	state: "OPEN",
	draft: false,
	...p,
});

describe("nextPrefill", () => {
	it("author pre-fill: every reviewer who hasn't approved, dismissed approvals included", () => {
		const a = set({
			holders: [holder("ann", "changes-requested")],
			reviewers: [
				{ login: "alice", opinion: "approved" },
				{ login: "bob", opinion: "changes-requested" },
				{ login: "carol", opinion: "commented" },
				{ login: "dave", opinion: "dismissed" },
				{ login: "erin", opinion: "requested" },
				{ login: "acme/core", opinion: "requested", team: true },
			],
		});
		const want = {
			logins: ["bob", "carol", "dave", "erin", "acme/core"],
			locked: [],
			disabled: [],
		};
		expect(nextPrefill(a, "Ann", "review")).toEqual(want);
		// Passing while the set is theirs: the same.
		expect(nextPrefill(a, "ann", "pass")).toEqual(want);
	});

	it("author review pre-fill with everyone approved: the author's own chip, locked", () => {
		const a = set({
			holders: [holder("ann", "merge")],
			reviewers: [{ login: "alice", opinion: "approved" }],
		});
		expect(nextPrefill(a, "ann", "review")).toEqual({
			logins: ["ann"],
			locked: ["ann"],
			disabled: [],
		});
		expect(nextPrefill(a, "ann", "pass").logins).toEqual([]);
	});

	it("the author passing while others hold: the holders", () => {
		const a = set({
			holders: [holder("bob"), holder("acme/core", "requested", true)],
			reviewers: [{ login: "bob", opinion: "requested" }],
		});
		expect(nextPrefill(a, "ann", "pass")).toEqual({
			logins: ["bob", "acme/core"],
			locked: [],
			disabled: [],
		});
	});

	it("reviewer review pre-fill: author locked, other pending reviewers kept, viewer off", () => {
		const a = set({
			holders: [
				holder("alice"),
				holder("bob"),
				holder("acme/core", "requested", true),
			],
		});
		expect(nextPrefill(a, "Alice", "review")).toEqual({
			logins: ["ann", "bob", "acme/core"],
			locked: ["ann"],
			disabled: [],
		});
	});

	it("reviewer pass: author disabled when not a holder, locked when holding", () => {
		expect(
			nextPrefill(
				set({ holders: [holder("alice"), holder("bob")] }),
				"alice",
				"pass",
			),
		).toEqual({ logins: ["bob"], locked: [], disabled: ["ann"] });
		expect(
			nextPrefill(
				set({ holders: [holder("alice"), holder("ann", "author")] }),
				"alice",
				"pass",
			),
		).toEqual({ logins: ["ann"], locked: ["ann"], disabled: [] });
	});

	it("an author GitHub lost (no login) gets no chip", () => {
		const a = set({ author: "", holders: [holder("alice")] });
		expect(nextPrefill(a, "alice", "review")).toEqual({
			logins: [],
			locked: [],
			disabled: [],
		});
	});
});

describe("nextProblem and sameLogin", () => {
	it("takes 1 to 20 logins or org/team names, nothing else", () => {
		expect(nextProblem(["alice", "acme/core-team", "a-b"])).toBeNull();
		for (const bad of [
			undefined,
			"alice",
			[],
			Array(21).fill("a"),
			["-alice"],
			["<img src=x>"],
			["a/b/c"],
			[3],
		]) {
			expect(nextProblem(bad), JSON.stringify(bad)).not.toBeNull();
		}
	});

	it("compares logins as their slugs: any case", () => {
		expect(sameLogin("Alice", "alice")).toBe(true);
		expect(sameLogin("Octo_Cat", "octo-cat")).toBe(true);
		expect(sameLogin("alice", "alicia")).toBe(false);
	});
});
