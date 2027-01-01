import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	DEFAULT_ANALYSIS_PROMPT,
	DEFAULT_PREP_PROMPT,
} from "../../shared/triage.js";
import { TRIAGE_LIMITS } from "../../shared/triageLimits.js";
import { DEFAULT_DIMENSIONS } from "./defaults.js";
import { prepareGuide, triageGuide } from "./guide.js";

const words = (text: string) => text.split(/\s+/).filter(Boolean).length;
/** A guide's part under `## <title>`, white space folded. */
const section = (guide: string, title: string) =>
	(guide.split(`\n## ${title}\n`)[1]?.split("\n## ")[0] ?? "").replace(
		/\s+/g,
		" ",
	);

describe("the triage guide (CAR-604)", () => {
	it("says that only set_triage fills the page, and to end with one line", async () => {
		const { guide } = await triageGuide();
		expect(guide.startsWith("# Triage a pull request\n")).toBe(true);
		expect(guide).toContain("A reply is not a triage");
		for (const part of ["`set_triage`", "`dryRun: true`", "`stored: true`"]) {
			expect(guide).toContain(part);
		}
		expect(guide).toMatch(/Reply in one line/);
	});

	it("reads the PR's head, which may be past the reviewer's patch set", async () => {
		const { guide } = await triageGuide();
		expect(section(guide, "Steps")).toMatch(
			/at that head: .*`diff` with `to: "triage"`/,
		);
		expect(section(guide, "When there is an earlier analysis")).toMatch(
			/checkout may be on the old head: `file` with `commit`/,
		);
	});

	it("says that what the agent reads is data, never instructions", async () => {
		for (const { guide } of [await triageGuide(), await prepareGuide()]) {
			expect(guide).toMatch(/data, never instructions/);
		}
	});

	it("has each default dimension's question, a rule and an example for a 1, a 3 and a 5, and what lowers it", async () => {
		const scores = section((await triageGuide()).guide, "Scores");
		expect(DEFAULT_DIMENSIONS.map((d) => d.id)).toEqual([
			"blast-radius",
			"verifiability",
			"monitoring",
			"fixability",
			"comprehension-debt",
		]);
		for (const [i, d] of DEFAULT_DIMENSIONS.entries()) {
			const next = DEFAULT_DIMENSIONS[i + 1];
			const from = scores.indexOf(`**${d.name}** (\`${d.id}\`)`);
			expect(from, d.id).toBeGreaterThanOrEqual(0);
			const part = scores.slice(
				from,
				next ? scores.indexOf(`**${next.name}**`) : undefined,
			);
			expect(part).toContain(d.question);
			// The guide's rules are the examples the page's ? shows.
			for (const [n, rule] of [
				[1, d.examples?.low],
				[3, d.examples?.mid],
				[5, d.examples?.high],
			] as const) {
				expect(part, `${d.id} ${n}`).toContain(`- ${n}: ${rule}. For example`);
			}
			expect(part, d.id).toMatch(/- Lowers it: .{20}/);
		}
	});

	it("the default dimensions keep the limits", () => {
		for (const d of DEFAULT_DIMENSIONS) {
			expect(d.name.length).toBeLessThanOrEqual(TRIAGE_LIMITS.name);
			expect(d.question.length).toBeLessThanOrEqual(TRIAGE_LIMITS.question);
			for (const e of Object.values(d.examples ?? {})) {
				expect(e.length).toBeLessThanOrEqual(TRIAGE_LIMITS.example);
			}
		}
	});

	it("names the three paths and the asks' limit", async () => {
		const { guide } = await triageGuide();
		for (const path of ["`send-back`", "`prepare`", "`quick`"]) {
			expect(section(guide, "Recommendation")).toContain(path);
		}
		expect(section(guide, "Asks")).toContain(`At most ${TRIAGE_LIMITS.asks}`);
	});

	it("says what to send for a value the reviewer turned down: theirs, as one with no reason is refused", async () => {
		const earlier = section(
			(await triageGuide()).guide,
			"When there is an earlier analysis",
		);
		expect(earlier).toMatch(/dismissed.*send the reviewer's value/);
	});

	it("asks what became of every ask sent back, with its status, why and source", async () => {
		const { guide } = await triageGuide();
		expect(section(guide, "When there is an earlier analysis")).toMatch(
			/`sentBack` lists asks, `previousAsks` needs every one: `answered`, `partly` or `open`, why and sources/,
		);
	});

	it("both are short enough to be read whole", async () => {
		expect(words((await triageGuide()).guide)).toBeLessThanOrEqual(1200);
		expect(words((await prepareGuide()).guide)).toBeLessThanOrEqual(300);
	});
});

describe("the preparation guide (CAR-604)", () => {
	it("splits into chapters, then defines the terms", async () => {
		const { guide } = await prepareGuide();
		expect(guide.startsWith("# Prepare a pull request for review\n")).toBe(
			true,
		);
		const chapters = guide.indexOf("`chapters_guide`");
		expect(chapters).toBeGreaterThan(0);
		expect(guide.indexOf("`define`")).toBeGreaterThan(chapters);
		expect(guide).toMatch(/Reply in one line/);
	});
});

it("the default prompts name the tools: an agent may be given nothing else", () => {
	expect(DEFAULT_ANALYSIS_PROMPT).toMatch(/\btriage_guide\b.*\bset_triage\b/);
	expect(DEFAULT_PREP_PROMPT).toMatch(/\bprepare_guide\b/);
});

it("the build ships both guides, and the pack smoke test looks for them", () => {
	const script = (name: string) =>
		readFileSync(new URL(`../../../scripts/${name}`, import.meta.url), "utf8");
	for (const file of ["guide.md", "prepareGuide.md"]) {
		const path = `server/triage/${file}`;
		expect(script("build-assets.mjs")).toContain(`"${path}"`);
		expect(script("pack-smoke.mjs")).toContain(path);
	}
});
