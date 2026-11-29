import type { AgentSkill } from "../../shared/agent.js";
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
	count: 200,
} as const;

/** A skill's name: one token, as `/name` is typed. */
export const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

const record = (v: unknown): Record<string, unknown> | null =>
	typeof v === "object" && v !== null && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: null;

const text = (v: unknown, max: number): string =>
	typeof v === "string" ? oneLine(v, max) : "";

/**
 * An agent's list, cleaned: entries without a one-token name, built-ins
 * and later duplicates (case-insensitive) dropped, a leading `/` taken
 * off, description and hint made one line and capped, at most
 * SKILL_CAPS.count. Takes ACP's shape (`input.hint`) and the skills
 * tool's (`hint`). Never throws: anything else gives [].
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
		if (HIDDEN_BUILTINS.has(key) || seen.has(key)) continue;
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
