import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	forgetLatestSkills,
	noteLatestSkills,
	parseLatest,
	readLatestSkills,
} from "./latestSkills";

const file = () =>
	join(
		process.env.XDG_STATE_HOME as string,
		"carbonless",
		"latest-skills.json",
	);

describe("the latest skill list (CAR-204)", () => {
	beforeEach(() => {
		forgetLatestSkills();
		rmSync(file(), { force: true });
	});
	afterEach(() => forgetLatestSkills());

	it("is none before any agent reported", async () => {
		expect(await readLatestSkills()).toBeNull();
	});

	it("is written on each report and read again at start", async () => {
		await noteLatestSkills(
			"claude",
			{ skills: [{ name: "a", description: "A" }], rev: "1" },
			new Date("2026-11-30T09:00:00Z"),
		);
		await noteLatestSkills(
			"other agent",
			{
				skills: [{ name: "rereview", description: "R", hint: "focus" }],
				rev: "2",
			},
			new Date("2026-11-30T10:00:00Z"),
		);
		const want = {
			agent: "other agent",
			at: "2026-11-30T10:00:00.000Z",
			skills: [{ name: "rereview", description: "R", hint: "focus" }],
		};
		expect(await readLatestSkills()).toEqual(want);
		expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual(want);
		// A restart: memory is gone, the file isn't.
		forgetLatestSkills();
		expect(await readLatestSkills()).toEqual(want);
	});

	it("a bad file is none; its skills are cleaned as an agent's are", async () => {
		mkdirSync(join(file(), ".."), { recursive: true });
		for (const bad of ["not json", "[]", '{"agent":"x"}', '{"at":"2026"}']) {
			writeFileSync(file(), bad);
			forgetLatestSkills();
			expect(await readLatestSkills(), bad).toBeNull();
		}
		writeFileSync(
			file(),
			JSON.stringify({
				agent: "a\u0007gent\nname",
				at: "2026-11-30T10:00:00Z",
				skills: [
					{ name: "ok", description: "fine" },
					{ name: "bad name", description: "dropped" },
					{ name: "<img src=x>", description: "dropped" },
					{ name: "compact", description: "a built-in: dropped" },
					"junk",
				],
			}),
		);
		forgetLatestSkills();
		const read = await readLatestSkills();
		expect(read?.skills).toEqual([{ name: "ok", description: "fine" }]);
		expect(read?.agent).not.toContain("\n");
		expect(read?.agent).not.toContain(String.fromCharCode(7));
	});

	it("parseLatest takes only a named, dated list", () => {
		expect(parseLatest(null)).toBeNull();
		expect(parseLatest({ agent: "", at: "2026-11-30T10:00:00Z" })).toBeNull();
		expect(parseLatest({ agent: "x", at: "yesterday" })).toBeNull();
		expect(parseLatest({ agent: "x", at: "2026-11-30T10:00:00Z" })).toEqual({
			agent: "x",
			at: "2026-11-30T10:00:00.000Z",
			skills: [],
		});
	});
});
