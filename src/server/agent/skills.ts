import { createHash } from "node:crypto";
import {
	type AgentSkill,
	type AgentSkills,
	type AgentSkillsState,
	SKILL_NAME,
	type SkillList,
} from "../../shared/agent.js";
import { oneLine } from "./prompt.js";

/**
 * The agent's own skills (CAR-251), as crb shows them in the `/` picker:
 * from ACP's available_commands_update (a spawned agent) or the `skills`
 * MCP tool (an invited one). Agent-provided, so cleaned here: one token
 * names, one-line capped text, no duplicates, a bounded count, and the
 * agent harness's own commands dropped. The list lives in server memory
 * only.
 */

/**
 * The one place for the built-in commands crb hides from the picker: they
 * act on the agent's session or harness (its context, model, settings,
 * plugins), not on the review. A typed one still goes as plain text, as
 * any message does; crb adds nothing. Seeded from claude-agent-acp's list
 * (the CAR-251 gate, 2026-11-29) and Claude Code's documented commands.
 * Lower case: names are compared case-insensitively.
 */
export const HIDDEN_BUILTINS: ReadonlySet<string> = new Set([
	"add-dir",
	"advisor",
	"agents",
	"auto-mode-setup",
	"autocompact",
	"bug",
	"clear",
	"color",
	"compact",
	"config",
	"context",
	"cost",
	"debug",
	"design",
	"design-consent",
	"design-revoke",
	"design-sync",
	"doctor",
	"effort",
	"exit",
	"export",
	"extra-usage",
	"fast",
	"fewer-permission-prompts",
	"focus",
	"goal",
	"heapdump",
	"help",
	"hooks",
	"ide",
	"import",
	"init",
	"insights",
	"list-agents",
	"login",
	"logout",
	"loop",
	"mcp",
	"memory",
	"model",
	"output-style",
	"permissions",
	"plugin",
	"recap",
	"reload-plugins",
	"reload-skills",
	"remote-control",
	"rename",
	"resume",
	"rewind",
	"schedule",
	"skill-doctor",
	"status",
	"statusline",
	"team-onboarding",
	"todos",
	"ultrareview",
	"update-config",
	"upgrade",
	"usage",
	"usage-credits",
	"vim",
	"workflow-launch-exec",
]);

export const SKILL_CAPS = {
	name: 64,
	description: 200,
	hint: 120,
	count: 500,
} as const;

const record = (v: unknown): Record<string, unknown> | null =>
	typeof v === "object" && v !== null && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: null;

const text = (v: unknown, max: number): string =>
	typeof v === "string" ? oneLine(v, max) : "";

/**
 * Claude Code marks the reviewer's own skills by where they live, at the
 * description's end ("(user)", "(project)"): one named like a built-in is
 * still theirs, and shown.
 */
const ownSkill = (description: unknown): boolean =>
	typeof description === "string" && /\((user|project)\)\s*$/.test(description);

/**
 * An agent's list, cleaned: entries without a one-token name, built-ins
 * and later duplicates (case-insensitive) dropped, a leading `/` taken
 * off, description and hint made one line and capped, at most
 * SKILL_CAPS.count (the agent's order kept: Claude Code lists the
 * reviewer's own skills first, so a cut drops plugins' and built-ins').
 * Takes ACP's shape (`input.hint`) and the skills tool's (`hint`). Never
 * throws: anything else gives [].
 */
export function cleanSkills(raw: unknown): AgentSkill[] {
	if (!Array.isArray(raw)) return [];
	const out: AgentSkill[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (out.length >= SKILL_CAPS.count) break;
		const r = record(item);
		if (!r || typeof r.name !== "string") continue;
		const name = r.name.startsWith("/") ? r.name.slice(1) : r.name;
		if (name.length > SKILL_CAPS.name || !SKILL_NAME.test(name)) continue;
		const key = name.toLowerCase();
		if (seen.has(key)) continue;
		if (HIDDEN_BUILTINS.has(key) && !ownSkill(r.description)) continue;
		seen.add(key);
		const hint = text(record(r.input)?.hint ?? r.hint, SKILL_CAPS.hint);
		out.push({
			name,
			description: text(r.description, SKILL_CAPS.description),
			...(hint ? { hint } : {}),
		});
	}
	return out;
}

/** `raw` cleaned (cleanSkills), with its revision. */
export function skillList(raw: unknown): SkillList {
	const skills = cleanSkills(raw);
	const rev = createHash("sha256")
		.update(JSON.stringify(skills))
		.digest("base64url")
		.slice(0, 16);
	return { skills, rev };
}

/** What the status carries of `s`: its state, and a list's revision and size. */
export function skillsState(s: AgentSkills): AgentSkillsState {
	if (s.state === "listed") {
		return { state: "listed", rev: s.rev, count: s.skills.length };
	}
	return { state: s.state };
}
