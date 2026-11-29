import {
	type AgentSkill,
	type AgentStatus,
	SKILL_NAME,
} from "../../shared/agent";

/**
 * The `/` picker's logic (CAR-251): which skills a typed `/query` shows,
 * what a pick inserts, and which state the picker is in. The skills are
 * the agent's own; crb only lists them and sends `/name …` as typed.
 */

/**
 * The text after a `/` that is the message's first character, up to the
 * caret; null when the message doesn't start with `/`, or the caret is
 * before it or past the first whitespace (a newline too).
 */
export function slashQuery(text: string, caret: number): string | null {
	if (!text.startsWith("/") || caret < 1) return null;
	const query = text.slice(1, caret);
	return /\s/.test(query) ? null : query;
}

/** Prefix matches first, then substring matches, case-insensitive, each in list order. */
export function matchSkills(
	skills: readonly AgentSkill[],
	query: string,
): AgentSkill[] {
	const q = query.toLowerCase();
	const prefix: AgentSkill[] = [];
	const inner: AgentSkill[] = [];
	for (const s of skills) {
		const name = s.name.toLowerCase();
		if (name.startsWith(q)) prefix.push(s);
		else if (name.includes(q)) inner.push(s);
	}
	return [...prefix, ...inner];
}

/** The leading `/query` replaced by `/name `, the rest kept; the caret after the space. */
export function insertSkill(
	text: string,
	name: string,
): { text: string; caret: number } {
	const end = text.search(/\s/);
	const rest = end < 0 ? "" : text.slice(end + 1);
	const head = `/${name} `;
	return { text: head + rest, caret: head.length };
}

/** A message's leading `/word` (a skill's name pattern) and the rest; null without one. */
export function splitCall(
	text: string,
): { command: string; rest: string } | null {
	if (!text.startsWith("/")) return null;
	const end = text.search(/\s/);
	const command = end < 0 ? text.slice(1) : text.slice(1, end);
	if (!SKILL_NAME.test(command)) return null;
	return { command, rest: end < 0 ? "" : text.slice(end + 1) };
}

export type PickerState =
	| { kind: "loading" }
	| { kind: "list"; skills: AgentSkill[] }
	| { kind: "none"; agent: string }
	| { kind: "nolist" };

/**
 * The picker's state from the agent's status: loading until the status
 * is in and while the agent may still report; none once it listed no
 * skills; nolist when it reported none, or no agent is there.
 */
export function pickerState(status: AgentStatus | undefined): PickerState {
	const skills = status?.skills;
	if (!status || skills?.state === "pending") return { kind: "loading" };
	if (!skills || skills.state === "unreported") return { kind: "nolist" };
	if (skills.skills.length === 0) {
		return { kind: "none", agent: status.agent?.name || "Your agent" };
	}
	return { kind: "list", skills: skills.skills };
}
