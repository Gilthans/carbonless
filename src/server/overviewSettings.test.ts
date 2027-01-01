import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	DEFAULT_ANALYSIS_PROMPT,
	DEFAULT_PREP_PROMPT,
	OVERVIEW_PROMPT_MAX,
} from "../shared/triage.js";
import { ConfigUnreadableError } from "./config.js";
import {
	readOverviewSettings,
	saveOverviewSettings,
} from "./overviewSettings.js";

describe("overview settings (CAR-604)", () => {
	let dir: string;
	let saved: string | undefined;
	const file = () => join(dir, "carbonless", "config.json");
	const write = (text: string) => {
		mkdirSync(join(dir, "carbonless"), { recursive: true });
		writeFileSync(file(), text);
	};
	const onDisk = () => JSON.parse(readFileSync(file(), "utf8"));
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "crb-overview-"));
		saved = process.env.XDG_CONFIG_HOME;
		process.env.XDG_CONFIG_HOME = dir;
	});
	afterEach(() => {
		if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
		else process.env.XDG_CONFIG_HOME = saved;
		rmSync(dir, { recursive: true, force: true });
	});

	it("reads the defaults with nothing own", async () => {
		expect(await readOverviewSettings()).toEqual({
			auto: false,
			agent: false,
			analysisPrompt: DEFAULT_ANALYSIS_PROMPT,
			prepPrompt: DEFAULT_PREP_PROMPT,
			own: { analysisPrompt: false, prepPrompt: false },
		});
	});

	it("saves a prompt trimmed; the other stays the default", async () => {
		const saved = await saveOverviewSettings({
			analysisPrompt: "\n\n/triage-it please  \n",
		});
		expect(saved).toEqual({
			auto: false,
			agent: false,
			analysisPrompt: "/triage-it please",
			prepPrompt: DEFAULT_PREP_PROMPT,
			own: { analysisPrompt: true, prepPrompt: false },
		});
		expect(onDisk()).toEqual({
			serve: expect.anything(),
			views: [],
			refresh: expect.anything(),
			agent: null,
			updates: expect.anything(),
			overview: { analysisPrompt: "/triage-it please" },
		});
	});

	it("refuses 8,001 characters and a non-text prompt, writing nothing", async () => {
		const long = await saveOverviewSettings({
			prepPrompt: "x".repeat(OVERVIEW_PROMPT_MAX + 1),
		});
		expect(long).toEqual({ error: expect.stringMatching(/prepPrompt.*8000/) });
		expect(await saveOverviewSettings({ prepPrompt: 4 })).toEqual({
			error: expect.stringMatching(/prepPrompt/),
		});
		expect(await saveOverviewSettings({})).toHaveProperty("error");
		expect(await saveOverviewSettings([])).toHaveProperty("error");
		expect((await readOverviewSettings()).own.prepPrompt).toBe(false);
		// Exactly 8,000 is fine.
		const ok = await saveOverviewSettings({
			prepPrompt: "y".repeat(OVERVIEW_PROMPT_MAX),
		});
		expect(ok).toMatchObject({ own: { prepPrompt: true } });
	});

	it("null or blank resets a prompt; so does the default's own text", async () => {
		await saveOverviewSettings({ analysisPrompt: "A", prepPrompt: "B" });
		const one = await saveOverviewSettings({ analysisPrompt: null });
		expect(one).toMatchObject({
			analysisPrompt: DEFAULT_ANALYSIS_PROMPT,
			prepPrompt: "B",
			own: { analysisPrompt: false, prepPrompt: true },
		});
		const two = await saveOverviewSettings({ prepPrompt: "  \n " });
		expect(two).toMatchObject({
			own: { analysisPrompt: false, prepPrompt: false },
		});
		await saveOverviewSettings({ analysisPrompt: "A" });
		const three = await saveOverviewSettings({
			analysisPrompt: ` ${DEFAULT_ANALYSIS_PROMPT}\n`,
		});
		expect(three).toMatchObject({ own: { analysisPrompt: false } });
		expect(onDisk().overview).toEqual({});
	});

	it("keeps auto, autoSince and a hand-written unknown key through a save", async () => {
		write(
			JSON.stringify({
				overview: {
					auto: true,
					autoSince: "2026-12-30T00:00:00Z",
					note: "mine",
				},
			}),
		);
		const saved = await saveOverviewSettings({ prepPrompt: "B" });
		expect(saved).toMatchObject({ auto: true });
		expect(onDisk().overview).toEqual({
			auto: true,
			autoSince: "2026-12-30T00:00:00Z",
			note: "mine",
			prepPrompt: "B",
		});
		await saveOverviewSettings({ prepPrompt: null });
		expect(onDisk().overview).toEqual({
			auto: true,
			autoSince: "2026-12-30T00:00:00Z",
			note: "mine",
		});
	});

	it("a bad prompt shows the default as own; another save keeps it; its own reset clears it", async () => {
		write(JSON.stringify({ overview: { prepPrompt: ["typo"] } }));
		expect(await readOverviewSettings()).toMatchObject({
			prepPrompt: DEFAULT_PREP_PROMPT,
			own: { analysisPrompt: false, prepPrompt: true },
		});
		await saveOverviewSettings({ analysisPrompt: "A" });
		expect(onDisk().overview).toEqual({
			prepPrompt: ["typo"],
			analysisPrompt: "A",
		});
		await saveOverviewSettings({ prepPrompt: null });
		expect(onDisk().overview).toEqual({ analysisPrompt: "A" });
		// A whole bad section: kept through another save too.
		write(JSON.stringify({ overview: "oops" }));
		expect((await readOverviewSettings()).own).toEqual({
			analysisPrompt: true,
			prepPrompt: true,
		});
	});

	it("refuses a config.json that doesn't read, leaving it as written", async () => {
		write("{ not json");
		await expect(saveOverviewSettings({ prepPrompt: "B" })).rejects.toThrow(
			ConfigUnreadableError,
		);
		expect(readFileSync(file(), "utf8")).toBe("{ not json");
	});

	it("two saves at once (one per prompt) keep both", async () => {
		write(JSON.stringify({ overview: { auto: true, note: "mine" } }));
		const [a, b] = await Promise.all([
			saveOverviewSettings({ analysisPrompt: "A" }),
			saveOverviewSettings({ prepPrompt: "B" }),
		]);
		expect(a).not.toHaveProperty("error");
		expect(b).not.toHaveProperty("error");
		expect(onDisk().overview).toEqual({
			auto: true,
			note: "mine",
			analysisPrompt: "A",
			prepPrompt: "B",
		});
		expect(await readOverviewSettings()).toMatchObject({
			analysisPrompt: "A",
			prepPrompt: "B",
			own: { analysisPrompt: true, prepPrompt: true },
		});
		// A reset and a save at once, too.
		await Promise.all([
			saveOverviewSettings({ analysisPrompt: null }),
			saveOverviewSettings({ prepPrompt: "C" }),
		]);
		expect(onDisk().overview).toEqual({
			auto: true,
			note: "mine",
			prepPrompt: "C",
		});
	});

	describe("auto", () => {
		const agent = { command: "claude-agent-acp", args: [], env: {} };
		/** Hears of each step, with what config.json held then. */
		const heard = () => {
			const steps: [string, unknown][] = [];
			const say = (step: string) =>
				steps.push([step, onDisk().overview?.auto ?? null]);
			return {
				steps,
				begin: async () => void say("begin"),
				began: () => void say("began"),
				end: async () => void say("end"),
			};
		};

		it("on: noted first, then saved with its start; off drops the start; the prompts stay", async () => {
			write(JSON.stringify({ agent, overview: { prepPrompt: "/mine" } }));
			const auto = heard();
			expect(await saveOverviewSettings({ auto: true }, auto)).toMatchObject({
				auto: true,
				agent: true,
				prepPrompt: "/mine",
			});
			expect(auto.steps).toEqual([
				["begin", null],
				["began", true],
			]);
			expect(onDisk().overview).toEqual({
				auto: true,
				autoSince: expect.stringMatching(/^\d{4}-.*Z$/),
				prepPrompt: "/mine",
			});
			// On already, or a prompt saved: nothing starts again.
			const { autoSince } = onDisk().overview;
			await saveOverviewSettings({ auto: true, prepPrompt: "/other" }, auto);
			expect(auto.steps).toHaveLength(2);
			expect(onDisk().overview).toMatchObject({
				autoSince,
				prepPrompt: "/other",
			});
			await saveOverviewSettings({ auto: false }, auto);
			expect(auto.steps[2]).toEqual(["end", false]);
			expect(onDisk().overview).toEqual({ auto: false, prepPrompt: "/other" });
		});

		it("a start that can't be noted leaves it off", async () => {
			write(JSON.stringify({ agent }));
			const auto = {
				...heard(),
				begin: () => Promise.reject(new Error("disk full")),
			};
			await expect(saveOverviewSettings({ auto: true }, auto)).rejects.toThrow(
				"disk full",
			);
			expect((await readOverviewSettings()).auto).toBe(false);
		});

		it("refuses anything but true or false, and on with no agent", async () => {
			write("{}");
			const auto = heard();
			expect(await saveOverviewSettings({ auto: "yes" }, auto)).toEqual({
				error: "auto must be true or false",
			});
			expect(await saveOverviewSettings({ auto: null }, auto)).toHaveProperty(
				"error",
			);
			expect(await saveOverviewSettings({ auto: true }, auto)).toEqual({
				error: "No agent is configured",
			});
			expect(auto.steps).toEqual([]);
			expect(onDisk()).toEqual({});
		});
	});
});
