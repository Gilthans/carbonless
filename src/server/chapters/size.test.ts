/**
 * What a split costs in git (GitDB 22; docs/review-data-storage.md,
 * "Chapters ref"): the largest measured shape (40 chapters, 117 files,
 * 509 ranges, about 26 KB of texts) as one `chapters-set`, five pushes'
 * `chapters-carried` and thirty hand edits, each its own commit through
 * the store, then packed. Every text and path is invented here.
 */
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createBareRepo,
	GIT_TEST_TIMEOUTS,
	testGitEnv,
} from "../../../test/git-fixture.js";
import type {
	ChapterEntry,
	ChapterHolds,
	FileHold,
	FlowStep,
} from "../../shared/chapters.js";
import type { LineRanges } from "../../shared/lineRanges.js";
import {
	type ChaptersEvent,
	type EventPayload,
	newEvent,
} from "../review/events.js";
import { RefStore } from "../review/refStore.js";
import { foldChapters } from "./fold.js";
import { ChaptersStore, chaptersRef } from "./store.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const REVIEW = "01k9e6m2q8x4v7c3n5b0h1j2t6";
const ref = chaptersRef(REVIEW, "dan");
const AGENT = { name: "agent", version: "1.0.0", via: "mcp" as const };
/** Six patch sets: the split's, then one per push. */
const PATCHSETS = [1, 2, 3, 4, 5, 6].map((n) => ({
	number: n,
	revision: n.toString(16).repeat(64),
}));
const rev = (n: number) => (PATCHSETS[n - 1] as { revision: string }).revision;

/** The budget a split, five pushes and thirty edits stay under, packed (the storage doc's promise). */
const BUDGET = 256 * 1024;
/**
 * Tighter bounds near what was measured (148 KiB raw, 32 KiB packed).
 * Raw sees content repeated between events (texts in every carry, the
 * whole split in every edit), which packing hides as deltas; packed sees
 * an event that grows on its own.
 */
const RAW_BOUND = 192 * 1024;
const PACKED_BOUND = 64 * 1024;

/** A seeded generator (mulberry32): the same invented content every run. */
function random(seed: number): () => number {
	let a = seed;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const WORDS =
	"the a reader store event fold carry chapter split file line row patch set head base review mark write read check limit range order tree text guide agent tool page view path side test change push keeps moves takes holds gives names counts drops refuses stores builds folds reads writes server client cache clone commit branch merge rebase query route handler state hook render layout cluster thread comment reply author owner unplaced closed housekeeping overview flow step intro title".split(
		" ",
	);

/** Prose of `length` characters from the word list, with code references now and then. */
function prose(next: () => number, length: number): string {
	let out = "";
	while (out.length < length) {
		const word = WORDS[Math.floor(next() * WORDS.length)] as string;
		const code =
			next() < 0.04
				? ` \`src/${word}/${WORDS[Math.floor(next() * WORDS.length)]}.ts:${Math.floor(next() * 900) + 1}\``
				: "";
		out += `${out ? (next() < 0.08 ? ". " : " ") : ""}${word}${code}`;
	}
	return `${out.slice(0, length - 1).trimEnd()}.`;
}

/** A lowercase ULID for chapter `n`. */
const chapterId = (n: number) =>
	`01jf${"0".repeat(20)}${n.toString().padStart(2, "0")}`;

interface Shape {
	chapters: ChapterEntry[];
	overview: string;
	flow: FlowStep[];
	/** The 32 chapters without subchapters: the ones that hold rows. */
	leaves: string[];
	holds: ChapterHolds[];
	files: FileHold[];
}

/**
 * Eight chapters of four subchapters each (40), 117 files over the 32
 * subchapters, 509 ranges (four or five a file, one in four on the old
 * side), texts of about 26 KB.
 */
function shape(): Shape {
	const next = random(536);
	const chapters: ChapterEntry[] = [];
	const leaves: string[] = [];
	let n = 0;
	for (let top = 0; top < 8; top++) {
		const id = chapterId(n++);
		chapters.push({
			id,
			title: prose(next, 40),
			intro: prose(next, 545),
		});
		for (let sub = 0; sub < 4; sub++) {
			const child = chapterId(n++);
			leaves.push(child);
			chapters.push({
				id: child,
				parent: id,
				title: prose(next, 45),
				intro: prose(next, 545),
			});
		}
	}
	const files: FileHold[] = [];
	for (let f = 0; f < 117; f++) {
		const count = f < 41 ? 5 : 4;
		const old: [number, number][] = [];
		const fresh: [number, number][] = [];
		let line = 1 + Math.floor(next() * 20);
		for (let r = 0; r < count; r++) {
			const end = line + 1 + Math.floor(next() * 24);
			(r % 4 === 3 ? old : fresh).push([line, end]);
			line = end + 3 + Math.floor(next() * 60);
		}
		files.push({
			path: `src/${WORDS[f % WORDS.length]}/${WORDS[(f * 7) % WORDS.length]}-${f}.ts`,
			...(old.length > 0 ? { old } : {}),
			new: fresh,
			...(f % 9 === 0 ? { test: true as const } : {}),
		});
	}
	const holds: ChapterHolds[] = leaves.map((chapter, i) => ({
		chapter,
		files: files.filter((_, f) => f % leaves.length === i),
	}));
	const flow: FlowStep[] = Array.from({ length: 12 }, (_, i) => ({
		step: prose(next, 70),
		chapter: leaves[i * 2] as string,
	}));
	return {
		chapters,
		overview: prose(next, 2_400),
		flow,
		leaves,
		holds,
		files,
	};
}

/** `ranges` with every line moved by `by`: a push's carry, never quite the last one. */
const shifted = (ranges: LineRanges | undefined, by: number) =>
	ranges?.map(([s, e]) => [s + by, e + by] as [number, number]);

let repo: string;
let cleanup: () => void;
let store: ChaptersStore;

const git = (args: string[], input?: string) =>
	execFileSync("git", args, {
		cwd: repo,
		encoding: "utf8",
		env: testGitEnv(),
		...(input !== undefined ? { input } : {}),
	}).trim();

beforeEach(() => {
	({ path: repo, cleanup } = createBareRepo());
	store = new ChaptersStore(new RefStore(repo), REVIEW, "dan");
});
afterEach(() => cleanup());

/** One commit of one event, through the store. */
const write = (event: ChaptersEvent) =>
	store.append(() => ({ summary: `crb: ${event.type}`, events: [event] }));

const human = <T extends "chapter-text" | "rows-placed" | "chapters-arranged">(
	type: T,
	payload: EventPayload<T>,
) => newEvent(type, "dan", payload, "human", 1) as ChaptersEvent;

describe("the chapters ref's size", () => {
	it("a split of the largest measured shape, five pushes and thirty edits stay under 256 KiB packed", async () => {
		const s = shape();
		const ranges = s.files.reduce(
			(m, f) => m + (f.old?.length ?? 0) + (f.new?.length ?? 0),
			0,
		);
		const texts =
			s.overview.length +
			s.flow.reduce((m, f) => m + f.step.length, 0) +
			s.chapters.reduce((m, c) => m + c.title.length + c.intro.length, 0);
		expect(ranges).toBe(509);
		expect(texts).toBeGreaterThan(25_500);
		expect(texts).toBeLessThan(27_000);

		// The agent's split, on patch set 1.
		await write(
			newEvent(
				"chapters-set",
				"dan",
				{
					patchset: rev(1),
					overview: s.overview,
					flow: s.flow,
					chapters: s.chapters,
					holds: s.holds,
					agent: AGENT,
				} as EventPayload<"chapters-set">,
				"ai",
				1,
			) as ChaptersEvent,
		);
		// Five pushes: each carries every hold, its lines moved.
		for (let push = 2; push <= 6; push++) {
			await write(
				newEvent(
					"chapters-carried",
					"dan",
					{
						patchset: rev(push),
						from: rev(push - 1),
						holds: s.holds.map((h) => ({
							chapter: h.chapter,
							files: h.files.map((f) => ({
								...f,
								...(f.old ? { old: shifted(f.old, push) } : {}),
								...(f.new ? { new: shifted(f.new, push * 2) } : {}),
							})),
						})),
					},
					"auto",
					1,
				) as ChaptersEvent,
			);
		}
		// Thirty hand edits on the last patch set: ten of each kind.
		const next = random(537);
		for (let i = 0; i < 10; i++) {
			await write(
				human("chapter-text", {
					patchset: rev(6),
					chapter: s.leaves[i * 3] as string,
					intro: prose(next, 545),
				} as EventPayload<"chapter-text">),
			);
			const file = s.files[i * 11] as FileHold;
			await write(
				human("rows-placed", {
					patchset: rev(6),
					moves: [
						{
							chapter: s.leaves[(i * 5 + 1) % s.leaves.length] as string,
							files: [{ path: file.path, new: shifted(file.new, 12) }],
						},
					],
				} as EventPayload<"rows-placed">),
			);
			// The top-level chapters rotated, each with its subchapters.
			const tops = s.chapters.filter((c) => c.parent === undefined);
			// By one at least: every arrange changes the order it finds.
			const by = (i + 1) % 8;
			const order = [...tops.slice(by), ...tops.slice(0, by)];
			await write(
				human("chapters-arranged", {
					patchset: rev(6),
					chapters: order.flatMap((top) => [
						{ id: top.id },
						...s.chapters
							.filter((c) => c.parent === top.id)
							.map((c) => ({ id: c.id, parent: top.id })),
					]),
				} as EventPayload<"chapters-arranged">),
			);
		}

		// Every event was kept: the split folds whole on the last patch set.
		const events = await store.events();
		expect(events).toHaveLength(36);
		const last = foldChapters(events, PATCHSETS).get(rev(6));
		expect(last?.carried).toBe(true);
		expect(last?.split?.chapters).toHaveLength(40);
		expect(last?.split?.corrections).toBe(30);

		// Packed (`git gc`), then the objects this ref alone reaches, as they sit in the pack.
		// Loose first: the size until git packs (4 KiB blocks, as `count-objects` counts).
		const loose = Number(
			/^size: (\d+)$/m.exec(git(["count-objects", "-v"]))?.[1] ?? Number.NaN,
		);
		git(["gc", "--quiet"]);
		const objects = git(["rev-list", "--objects", ref])
			.split("\n")
			.map((line) => line.split(" ")[0])
			.join("\n");
		const sizes = git(
			["cat-file", "--batch-check=%(objectsize) %(objectsize:disk)"],
			`${objects}\n`,
		)
			.split("\n")
			.map((line) => line.split(" ").map(Number) as [number, number]);
		const raw = sizes.reduce((m, [r]) => m + r, 0);
		const packed = sizes.reduce((m, [, d]) => m + d, 0);
		console.info(
			`chapters ref (texts ${(texts / 1000).toFixed(1)} KB, holds ${(Buffer.byteLength(JSON.stringify(s.holds)) / 1000).toFixed(1)} KB): ${events.length} commits, ${sizes.length} objects, ${(raw / 1024).toFixed(1)} KiB raw, ${loose} KiB loose, ${(packed / 1024).toFixed(1)} KiB packed (budget ${BUDGET / 1024} KiB)`,
		);
		expect(packed).toBeLessThan(BUDGET);
		expect(raw).toBeLessThan(RAW_BOUND);
		expect(packed).toBeLessThan(PACKED_BOUND);
	});
});
