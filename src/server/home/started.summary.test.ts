import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	type CrbEvent,
	newEvent,
	parseEventLines,
	serializeCommitMessage,
} from "../review/events.js";
import { SUMMARY_VERSION, summary } from "./started.js";

/*
 * Summaries kept on disk outlive the build that made them (CAR-367): only
 * SUMMARY_VERSION says they're stale. These tests pin what `summary` makes
 * from a fixed history, and the source of everything it reads, so a change
 * to either is a decision (bump the version, or say why not) rather than
 * kept summaries silently disagreeing with a fresh read.
 */

const ID = "01jz0000000000000000000000";
const T0 = 1_700_000_000_000;
const oid = (c: string) => c.repeat(40);

/** Events as the refs give them: written, then parsed back. */
const asRead = (events: CrbEvent[]) =>
	parseEventLines(serializeCommitMessage("crb: x", events));

/** `e` with a fixed id, so ties sort the same every run. */
const withId = <T extends CrbEvent>(e: T, id: string): T => ({ ...e, id });

const created = (details?: Record<string, unknown>, ts = T0, id = ID) =>
	withId(
		newEvent(
			"review-created",
			"octo",
			{
				source: "github-pr",
				key: "acme/widget#12",
				pr: {
					owner: "acme",
					repo: "widget",
					number: 12,
					url: "https://github.com/acme/widget/pull/12",
					baseBranch: "main",
					headBranch: "feature",
					headRepo: "acme/widget",
				},
				...(details ? { details } : {}),
			} as never,
			"human",
			ts,
		),
		id,
	);

const started = (n: number, head: string, ts: number, id: string) =>
	withId(
		newEvent(
			"patchset-started",
			"octo",
			{
				patchset: n,
				revision: `rev${n}-${head.slice(0, 4)}`,
				mergeBase: oid("b"),
				head,
				...(n > 1 ? { since: n - 1 } : {}),
			} as never,
			"human",
			ts,
		),
		id,
	);

const mark = (ts: number, id: string) =>
	withId(
		newEvent(
			"cluster-state",
			"octo",
			{
				patchset: "rev1-1111",
				cluster: "d".repeat(64),
				path: "a.txt",
				state: "reviewed",
			} as never,
			"human",
			ts,
		),
		id,
	);

const compacted = (ts: number, id: string) =>
	withId(
		newEvent("compacted", "octo", { commits: 9 } as never, "auto", ts),
		id,
	);

describe("summary (pinned: SUMMARY_VERSION, CAR-367)", () => {
	it("makes the same summary from a fixed history", () => {
		const meta = asRead([
			created({ head: "abcdef1" }, T0 + 5, "01jz0000000000000000000009"),
			// The earliest creation wins, a later one is ignored.
			created(undefined, T0, "01jz0000000000000000000001"),
		]);
		const progress = asRead([
			started(1, oid("1"), T0 + 10, "01jz0000000000000000000010"),
			// Two starts of PS2 at the same moment: the lower id wins.
			started(2, oid("3"), T0 + 20, "01jz0000000000000000000022"),
			started(2, oid("2"), T0 + 20, "01jz0000000000000000000021"),
			mark(T0 + 30, "01jz0000000000000000000030"),
			// Compaction's marker is no action of the reviewer's.
			compacted(T0 + 99, "01jz0000000000000000000099"),
		]);
		expect(summary(ID, meta, progress)).toEqual({
			owner: "acme",
			repo: "widget",
			number: 12,
			id: ID,
			pinnedHead: null,
			head: oid("2"),
			asOf: null,
			lastActedAt: new Date(T0 + 30).toISOString(),
		});
		// The pinned head of the creation that wins.
		const pinned = asRead([created({ head: "abcdef1" })]);
		expect(summary(ID, pinned, progress)?.pinnedHead).toBe("abcdef1");
	});

	it("is null when not started, as-of, or not created", () => {
		const progress = asRead([
			started(1, oid("1"), T0 + 10, "01jz0000000000000000000010"),
		]);
		const asOf = asRead([created({ asOf: "2026-01-01T00:00:00Z" })]);
		expect(summary(ID, asOf, progress)).toBeNull();
		expect(summary(ID, asRead([created()]), [])).toBeNull();
		expect(
			summary(
				ID,
				asRead([created()]),
				asRead([mark(T0 + 30, "01jz0000000000000000000030")]),
			),
		).toBeNull();
		expect(summary(ID, [], progress)).toBeNull();
	});

	/*
	 * The source of everything `summary` reads, comments and whitespace
	 * left out. When this fails: if what `summary` returns for the same refs
	 * can now differ (another patch set chosen, events kept or dropped,
	 * another last action), bump SUMMARY_VERSION in started.ts. Either way,
	 * put the new hash below (and the version, when bumped).
	 */
	const PINNED = {
		version: 1,
		// CAR-373 moved the fold (patch sets now from foldLegacy over the
		// events that aren't old marks): the same summary, no bump. CAR-443
		// added foldProgress's verdicts and its unchecked set (marks only,
		// never the patch set chosen): no bump. CAR-536's chapters events
		// (dropped as unknown before) neither reach the progress fold
		// (orderEvents drops them) nor count as activity: the same summary,
		// no bump.
		// CAR-604's triage events likewise (orderEvents and isActivity drop
		// them; none existed before): the same summary, no bump. Its five
		// analysis, edit and post events the same way, their types now
		// TRIAGE_BY's keys: no bump.
		sources: "74e6738189e23ac528f0fb6525bdce40e84558cd5c5dae9ad4427175aefabb91",
	};

	it("what summary reads hasn't changed since SUMMARY_VERSION was set", () => {
		const src = (file: string) =>
			readFileSync(join(import.meta.dirname, "..", file), "utf8");
		/** From `start` to the first `end` after it, both required. */
		const slice = (text: string, start: string, end: string) => {
			const from = text.indexOf(start);
			const to = text.indexOf(end, from + start.length);
			if (from < 0 || to < 0) {
				throw new Error(`summary source not found: ${start} … ${end}`);
			}
			return text.slice(from, to);
		};
		/** A top-level function: its signature to its closing brace. */
		const fn = (text: string, name: string) =>
			slice(text, `function ${name}(`, "\n}\n");
		const started = src("home/started.ts");
		const events = src("review/events.ts");
		const reviews = src("review/reviews.ts");
		const fold = src("review/fold.ts");
		const parts = [
			fn(started, "summary"),
			fn(started, "progressSummary"),
			fn(reviews, "reviewCreated"),
			fn(events, "isActivity"),
			// What isActivity and orderEvents leave out (CAR-536).
			slice(events, "const CHAPTERS_TYPES", ";\n"),
			slice(events, "export const isChaptersEvent", ";\n"),
			slice(events, "const TRIAGE_BY", ";\n"),
			slice(events, "const TRIAGE_TYPES", ";\n"),
			slice(events, "export const isTriageEvent", ";\n"),
			fn(events, "parseEventLines"),
			// parseEvent's common checks and the two events summary reads.
			slice(events, "function parseEvent(", "switch (raw.type)"),
			slice(events, 'case "review-created": {', "\n\t\tcase "),
			slice(events, 'case "patchset-started": {', "\n\t\tcase "),
			// foldProgress's order and its choice of patch set: since CAR-373
			// foldLegacy's, over the events that aren't old-format marks.
			fn(fold, "orderEvents"),
			slice(fold, "export function foldLegacy(", "// A line carry a reset"),
			slice(fold, "const patchset = patchsets.at(-1)", "\n"),
			slice(fold, "export function foldProgress(", "// Each patch set's cut"),
			slice(fold, "patchset: read.patchset", "\n"),
		];
		const bare = parts
			.join("\n")
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.replace(/\/\/[^\n]*/g, "")
			.replace(/\s+/g, "");
		const hash = createHash("sha256").update(bare).digest("hex");
		expect(
			{ version: SUMMARY_VERSION, sources: hash },
			"What summary() reads changed: bump SUMMARY_VERSION in started.ts if summaries of the same refs can differ, then update PINNED here.",
		).toEqual(PINNED);
	});
});
