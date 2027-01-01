/**
 * What a review's triage costs in git (GitDB 22;
 * docs/review-data-storage.md, "Triage ref"): the spec's typical scenario
 * ("Size"), 20 pushes each analyzed twice, 60 ask edits, 10 dismissals and
 * 3 Send Backs, each event its own commit through the store, then packed.
 * Every text is drawn at random from invented words: a pessimistic case
 * for packing.
 */
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createBareRepo,
	GIT_TEST_TIMEOUTS,
	testGitEnv,
} from "../../../test/git-fixture.js";
import { itemId } from "../../../test/triage.js";
import type { Analysis, Score } from "../../shared/triage.js";
import { newEvent, type TriageEvent } from "../review/events.js";
import { RefStore } from "../review/refStore.js";
import { foldTriage } from "./fold.js";
import { TriageStore, triageRef } from "./store.js";

// Real git processes, a few for each of its 156 commits.
vi.setConfig({
	...GIT_TEST_TIMEOUTS,
	testTimeout: 4 * GIT_TEST_TIMEOUTS.testTimeout,
});

const REVIEW = "01k9e6m2q8x4v7c3n5b0h1j2t6";
const ref = triageRef(REVIEW, "dan");
const AGENT = { name: "agent", version: "1.0.0", via: "mcp" as const };
const PUSHES = 20;
/** The spec's bounds. */
const RAW_BOUND = 512 * 1024;
const PACKED_BOUND = 160 * 1024;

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
const next = random(604);
const pick = <T>(list: readonly T[]): T =>
	list[Math.floor(next() * list.length)] as T;

/** 5,000 invented words of 2 to 10 letters. */
const WORDS = Array.from({ length: 5000 }, () =>
	Array.from(
		{ length: 1 + Math.floor(next() * 5) },
		() => `${pick([..."bcdfghjklmnprstvwz"])}${pick([..."aeiou"])}`,
	).join(""),
);
function prose(length: number): string {
	let out = pick(WORDS);
	while (out.length < length) out += ` ${pick(WORDS)}`;
	return out.slice(0, length).trim();
}

/** A text of `length`: 7 in 10 times the one before. */
const again = (before: string | undefined, length: number) =>
	before !== undefined && next() < 0.7 ? before : prose(length);

/** An analysis of about 9.4 KB: five dimensions with their examples, three items a side, five asks. */
function typical(head: string, before?: Analysis): Analysis {
	const side = (from: number, was?: Analysis["value"]) =>
		Array.from({ length: 3 }, (_, i) => ({
			id: itemId(from + i),
			title: again(was?.[i]?.title, 70),
			details: again(was?.[i]?.details, 280),
			sources: [
				{ file: `src/${WORDS[i]}/${WORDS[from + i]}.test.ts`, range: [10, 42] },
				{ artifact: `shots/${WORDS[from + i]}.png`, side: "head" },
			] as Analysis["value"][number]["sources"],
		}));
	return {
		head,
		base: "b".repeat(40),
		summary: again(before?.summary, 350),
		dimensions: Array.from({ length: 5 }, (_, i) => ({
			id: `dimension-${i}`,
			name: before?.dimensions[i]?.name ?? prose(15),
			question: before?.dimensions[i]?.question ?? prose(70),
			score: (1 + Math.floor(next() * 5)) as Score,
			headline: again(before?.dimensions[i]?.headline, 90),
			details: again(before?.dimensions[i]?.details, 350),
			examples: before?.dimensions[i]?.examples ?? {
				low: prose(60),
				mid: prose(60),
				high: prose(60),
			},
		})),
		value: side(10, before?.value),
		safety: side(20, before?.safety),
		asks: Array.from({ length: 5 }, (_, i) => ({
			id: itemId(30 + i),
			text: again(before?.asks[i]?.text, 120),
			why: again(before?.asks[i]?.why, 90),
			...(i < 4 ? { dimension: `dimension-${i}` } : {}),
		})),
		recommendation: {
			path: "prepare",
			reason: again(before?.recommendation.reason, 90),
		},
	};
}

let repo: string;
let cleanup: () => void;
let store: TriageStore;

const git = (args: string[], input?: string) =>
	execFileSync("git", args, {
		cwd: repo,
		encoding: "utf8",
		env: testGitEnv(),
		...(input !== undefined ? { input } : {}),
	}).trim();

beforeEach(() => {
	({ path: repo, cleanup } = createBareRepo());
	store = new TriageStore(new RefStore(repo), REVIEW, "dan");
});
afterEach(() => cleanup());

/** One commit of one event, through the store; its id. */
async function write(
	type: TriageEvent["type"],
	payload: object,
	by: "human" | "ai" | "auto" = "human",
): Promise<string> {
	const event = newEvent(type, "dan", payload as never, by, 1) as TriageEvent;
	await store.append(() => ({ summary: `crb: ${type}`, events: [event] }));
	return event.id;
}

describe("the triage ref's size", () => {
	it("twenty pushes analyzed twice, with their edits, stay under 512 KiB raw and 160 KiB packed", async () => {
		let last: Analysis | undefined;
		let bytes = 0;
		for (let push = 0; push < PUSHES; push++) {
			const head = (push + 1).toString(16).padStart(40, "0");
			let on = "";
			for (const by of ["auto", "human"] as const) {
				const request = await write(
					"triage-requested",
					{ head, thread: itemId(1), message: itemId(2) },
					by,
				);
				last = { ...typical(head, last), request };
				bytes += Buffer.byteLength(JSON.stringify(last));
				on = await write("triage-set", { ...last, agent: AGENT }, "ai");
			}
			for (let i = 0; i < 3; i++) {
				await write("triage-edit", {
					head,
					analysis: on,
					target: { kind: "ask", id: itemId(30 + i) },
					field: "text",
					value: prose(120),
				});
			}
			if (push % 2 === 0) {
				await write("triage-suggestion", {
					analysis: on,
					target: { kind: "ask", id: itemId(30) },
					field: "text",
					decision: "dismissed",
					value: last?.asks[0]?.text,
				});
			}
			if (push % 7 === 0) {
				const clientId = `tri.${itemId(500 + push)}`;
				await write("triage-path", {
					head,
					path: "send-back",
					post: {
						clientId,
						asks: last?.asks.map(({ id, text }) => ({ id, text })),
						next: "author",
					},
				});
				await write("triage-posted", {
					clientId,
					review: `PRR_${push}`,
					url: `https://github.com/acme/widget/pull/7#pullrequestreview-${push}`,
				});
			}
		}
		const mean = bytes / (2 * PUSHES);
		expect(mean).toBeGreaterThan(7_600);
		expect(mean).toBeLessThan(10_000);

		// Every event was kept.
		const events = await store.events();
		expect(events).toHaveLength(156);
		const fold = foldTriage(events);
		expect(fold.analyses.size).toBe(2 * PUSHES);
		expect(fold.posts.size).toBe(3);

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
			`triage ref (${(mean / 1000).toFixed(1)} KB an analysis): ${events.length} commits, ${sizes.length} objects, ${(raw / 1024).toFixed(1)} KiB raw, ${(packed / 1024).toFixed(1)} KiB packed`,
		);
		expect(raw).toBeLessThan(RAW_BOUND);
		expect(packed).toBeLessThan(PACKED_BOUND);
	});
});
