import { describe, expect, it } from "vitest";
import {
	cleanSkills,
	HIDDEN_BUILTINS,
	SKILL_CAPS,
	skillList,
	skillsState,
} from "./skills.js";

describe("cleanSkills", () => {
	it("keeps name, description and hint from an ACP list", () => {
		expect(
			cleanSkills([
				{
					name: "rereview",
					description: "Re-review since my last patch set",
					input: { hint: "what to focus on" },
				},
			]),
		).toEqual([
			{
				name: "rereview",
				description: "Re-review since my last patch set",
				hint: "what to focus on",
			},
		]);
	});

	it("takes a flat hint too (the skills tool's shape)", () => {
		expect(
			cleanSkills([{ name: "rereview", description: "d", hint: "h" }]),
		).toEqual([{ name: "rereview", description: "d", hint: "h" }]);
	});

	it("drops a leading slash and known built-ins", () => {
		const names = cleanSkills([
			{ name: "/compact", description: "" },
			{ name: "clear", description: "" },
			{ name: "init", description: "" },
			{ name: "/rereview", description: "" },
		]).map((s) => s.name);
		expect(names).toEqual(["rereview"]);
		expect(HIDDEN_BUILTINS.has("compact")).toBe(true);
	});

	it("keeps a built-in's name when the agent marks the skill the reviewer's own", () => {
		expect(
			cleanSkills([
				{ name: "focus", description: "My focus pass (user)" },
				{ name: "recap", description: "Recap the PR (project)" },
				{ name: "compact", description: "Free up context" },
			]).map((s) => s.name),
		).toEqual(["focus", "recap"]);
	});

	it("drops built-ins whatever their case", () => {
		expect(cleanSkills([{ name: "Compact", description: "" }])).toEqual([]);
	});

	it("drops names that aren't one token", () => {
		const names = cleanSkills([
			{ name: "re review", description: "" },
			{ name: "<img src=x onerror=alert(1)>", description: "" },
			{ name: "", description: "" },
			{ name: 42, description: "" },
			{ name: "superpowers:brainstorming", description: "" },
			{ name: "release-notes", description: "" },
			{ name: "x".repeat(SKILL_CAPS.name + 1), description: "" },
		]).map((s) => s.name);
		expect(names).toEqual(["superpowers:brainstorming", "release-notes"]);
	});

	it("caps text and makes it one line", () => {
		const long = `line one\n${"word ".repeat(2048)}`;
		const [skill] = cleanSkills([
			{ name: "big", description: long, input: { hint: long } },
		]);
		expect(skill?.description.length).toBeLessThanOrEqual(200);
		expect(skill?.description).not.toContain("\n");
		expect(skill?.description.startsWith("line one word")).toBe(true);
		expect(skill?.hint?.length).toBeLessThanOrEqual(120);
		expect(skill?.hint).not.toContain("\n");
	});

	it("drops a non-string description or hint, keeping the skill", () => {
		expect(
			cleanSkills([
				{ name: "a", description: { x: 1 }, input: { hint: 7 } },
				{ name: "b", input: null },
				{ name: "c", description: "d", hint: "   " },
			]),
		).toEqual([
			{ name: "a", description: "" },
			{ name: "b", description: "" },
			{ name: "c", description: "d" },
		]);
	});

	it("keeps the first of a duplicate name and at most 500", () => {
		const many = Array.from({ length: 5000 }, (_, i) => ({
			name: `s${i}`,
			description: "",
		}));
		expect(cleanSkills(many)).toHaveLength(SKILL_CAPS.count);
		expect(SKILL_CAPS.count).toBe(500);
		expect(
			cleanSkills([
				{ name: "Rereview", description: "first" },
				{ name: "rereview", description: "second" },
			]),
		).toEqual([{ name: "Rereview", description: "first" }]);
	});

	it("counts the cap after built-ins are dropped", () => {
		const list = [
			...[...HIDDEN_BUILTINS].map((name) => ({ name, description: "" })),
			...Array.from({ length: SKILL_CAPS.count }, (_, i) => ({
				name: `s${i}`,
				description: "",
			})),
		];
		expect(cleanSkills(list)).toHaveLength(SKILL_CAPS.count);
	});

	it("never throws", () => {
		for (const raw of [null, undefined, {}, "x", [1, null], [[]], 5]) {
			expect(cleanSkills(raw)).toEqual([]);
		}
	});
});

describe("skillList and skillsState", () => {
	it("a list's revision moves with the list, and the status carries only its size", () => {
		const a = skillList([{ name: "a", description: "d" }]);
		expect(skillList([{ name: "a", description: "d" }]).rev).toBe(a.rev);
		expect(skillList([{ name: "b", description: "d" }]).rev).not.toBe(a.rev);
		expect(skillsState({ state: "listed", ...a })).toEqual({
			state: "listed",
			rev: a.rev,
			count: 1,
		});
		expect(skillsState({ state: "pending" })).toEqual({ state: "pending" });
	});
});
