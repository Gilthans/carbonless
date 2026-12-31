import { describe, expect, it } from "vitest";
import type { TriageView } from "../../shared/triage";
import type { PressError } from "./pathError";
import type { PressProblem } from "./pathNote";
import { pressSays } from "./pressSays";

const HEAD = "a".repeat(40);
const BEFORE = "2026-01-05T10:00:00Z";
const AFTER = "2026-01-05T11:00:00Z";
type Path = NonNullable<TriageView["path"]>;

/** A Send Back of A and B on HEAD, pressed as the ref's latest path was BEFORE's. */
const kept = (
	sure: PressError["sure"],
	press: Partial<PressProblem["press"]> = {},
): PressProblem => ({
	text: "K",
	sure,
	press: { path: "send-back", head: HEAD, asks: ["A", "B"], ...press },
	heads: [HEAD],
	pathAt: BEFORE,
});
const ref = (
	state: "posting" | "posted" | "failed",
	at: string,
	asks = ["A", "B"],
	more: Partial<Path> = {},
): Path => ({
	path: "send-back",
	head: HEAD,
	at,
	post: { state, asks, ...(state === "failed" ? { error: "422" } : {}) },
	...more,
});
const OTHER = ["C"];
const FAILED = "Not posted: 422";
const LATER =
	"Not posted: an earlier one was on its way. Press again to send these.";

describe("pressSays", () => {
	it.each([
		// The press may have posted.
		["no-answer", "no path", null, "K"],
		["no-answer", "being posted", ref("posting", AFTER), "K"],
		["no-answer", "posted", ref("posted", AFTER), null],
		["no-answer", "posted before, the same", ref("posted", BEFORE), null],
		["no-answer", "posted before, others", ref("posted", BEFORE, OTHER), "K"],
		["no-answer", "failed", ref("failed", AFTER), FAILED],
		["no-answer", "failed before", ref("failed", BEFORE), "K"],
		// It was refused for an earlier one in doubt.
		["earlier-first", "in doubt", ref("posting", BEFORE), "K"],
		["earlier-first", "posted, the same", ref("posted", BEFORE), null],
		["earlier-first", "posted, others", ref("posted", BEFORE, OTHER), LATER],
		["earlier-first", "failed", ref("failed", BEFORE), FAILED],
		// It certainly isn't posted.
		["refused", "failed", ref("failed", AFTER), "K"],
		["refused", "posted before, others", ref("posted", BEFORE, OTHER), "K"],
	] as const)("%s, the ref's latest %s", (sure, _, path, says) => {
		expect(pressSays(kept(sure), path, HEAD)?.text ?? null).toBe(says);
	});

	it("a Prepare of the same asks isn't the Send Back's review", () => {
		const prepare = kept("no-answer", { path: "prepare" });
		expect(pressSays(prepare, ref("posted", BEFORE), HEAD)?.text).toBe("K");
	});

	it("nothing pressed here: the ref's failure on this head alone", () => {
		expect(pressSays(null, ref("failed", BEFORE), HEAD)?.text).toBe(FAILED);
		expect(pressSays(null, ref("posted", BEFORE), HEAD)).toBeNull();
		expect(pressSays(null, ref("failed", BEFORE), "b".repeat(40))).toBeNull();
	});

	it("a press on another version is old news", () => {
		expect(pressSays(kept("refused"), null, "b".repeat(40))).toBeNull();
	});
});
