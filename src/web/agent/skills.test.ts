import { describe, expect, it } from "vitest";
import type { AgentSkill, AgentStatus } from "../../shared/agent";
import {
	insertSkill,
	latestPickerState,
	matchSkills,
	pickerState,
	slashQuery,
	splitCall,
} from "./skills";

const skill = (name: string): AgentSkill => ({ name, description: "" });

describe("slashQuery", () => {
	it("is the text after a leading / up to the caret, while it is one word", () => {
		expect(slashQuery("/re", 3)).toBe("re");
		expect(slashQuery("/", 1)).toBe("");
		expect(slashQuery("/rereview", 3)).toBe("re");
		expect(slashQuery("/re x", 5)).toBeNull();
		expect(slashQuery("a /re", 5)).toBeNull();
		expect(slashQuery("/re\nx", 6)).toBeNull();
		expect(slashQuery("/re", 0)).toBeNull();
		expect(slashQuery("", 0)).toBeNull();
	});
});

describe("matchSkills", () => {
	it("puts prefix matches first, then substring ones, case-insensitive, in list order", () => {
		const list = [
			skill("review-security"),
			skill("rereview"),
			skill("prerelease"),
		];
		expect(matchSkills(list, "re").map((s) => s.name)).toEqual([
			"review-security",
			"rereview",
			"prerelease",
		]);
		expect(matchSkills(list, "RELEASE").map((s) => s.name)).toEqual([
			"prerelease",
		]);
		expect(matchSkills(list, "").map((s) => s.name)).toEqual([
			"review-security",
			"rereview",
			"prerelease",
		]);
		expect(matchSkills(list, "zz")).toEqual([]);
	});
});

describe("insertSkill", () => {
	it("replaces the leading /query with /name and a space, keeping the rest", () => {
		expect(insertSkill("/re focus", "rereview")).toEqual({
			text: "/rereview focus",
			caret: 10,
		});
		expect(insertSkill("/re", "rereview")).toEqual({
			text: "/rereview ",
			caret: 10,
		});
		expect(insertSkill("/", "x")).toEqual({ text: "/x ", caret: 3 });
	});
});

describe("splitCall", () => {
	it("splits any leading /word from the rest", () => {
		expect(splitCall("/rereview focus")).toEqual({
			command: "rereview",
			rest: "focus",
		});
		expect(splitCall("/x")).toEqual({ command: "x", rest: "" });
		expect(splitCall("/x\nmore")).toEqual({ command: "x", rest: "more" });
		expect(splitCall("hi /x")).toBeNull();
		expect(splitCall("/ x")).toBeNull();
		expect(splitCall("/<b>x</b>")).toBeNull();
	});
});

describe("pickerState", () => {
	const status = (over: Partial<AgentStatus>): AgentStatus => ({
		state: "ready",
		configured: true,
		since: "2026-11-29T00:00:00Z",
		waiting: 0,
		agent: { name: "Claude Code", version: "1" },
		...over,
	});
	it("one state per answer", () => {
		expect(pickerState(undefined)).toEqual({ kind: "loading" });
		expect(pickerState(undefined, { statusError: true })).toEqual({
			kind: "error",
		});
		expect(pickerState(status({ skills: { state: "pending" } }))).toEqual({
			kind: "loading",
		});
		expect(
			pickerState(status({ skills: { state: "listed", rev: "r", count: 0 } })),
		).toEqual({ kind: "none", agent: "Claude Code" });
		expect(pickerState(status({ skills: { state: "unreported" } }))).toEqual({
			kind: "nolist",
		});
		expect(pickerState(status({}))).toEqual({ kind: "nolist" });
		const listed = status({ skills: { state: "listed", rev: "r", count: 1 } });
		// The list's own read: loading while out, an error when it failed.
		expect(pickerState(listed)).toEqual({ kind: "loading" });
		expect(pickerState(listed, { listError: true })).toEqual({ kind: "error" });
		const skills = [skill("rereview")];
		expect(
			pickerState(listed, { list: { state: "listed", rev: "r", skills } }),
		).toEqual({ kind: "list", skills });
		expect(
			pickerState(listed, { list: { state: "listed", rev: "r", skills: [] } }),
		).toEqual({ kind: "none", agent: "Claude Code" });
	});
});

describe("latestPickerState (CAR-204: Settings' picker)", () => {
	it("loading, none yet, the latest's skills or none, and an error apart", () => {
		expect(latestPickerState(false, undefined)).toEqual({ kind: "loading" });
		expect(latestPickerState(false, null)).toEqual({ kind: "nolatest" });
		const at = "2026-11-30T10:00:00Z";
		expect(
			latestPickerState(false, { agent: "claude", at, skills: [] }),
		).toEqual({ kind: "none", agent: "claude" });
		expect(
			latestPickerState(false, {
				agent: "claude",
				at,
				skills: [skill("rereview")],
			}),
		).toEqual({ kind: "list", skills: [skill("rereview")] });
		expect(latestPickerState(true, undefined)).toEqual({ kind: "error" });
	});
});
