import {
	type AgentSkill,
	type AgentSkills,
	type AgentStatus,
	SKILL_NAME,
} from "../../shared/agent";
import type { LatestSkills } from "../../shared/quickQuestions";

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
	| { kind: "nolist" }
	| { kind: "nolatest" }
	| { kind: "error" };

/**
 * Settings' picker state from the latest list crb has (CAR-204): loading
 * while it's read, nolatest before any agent reported one, none when the
 * latest listed no skills, error when the read failed.
 */
export function latestPickerState(
	failed: boolean,
	latest: LatestSkills | undefined,
): PickerState {
	if (failed) return { kind: "error" };
	if (latest === undefined) return { kind: "loading" };
	if (latest === null) return { kind: "nolatest" };
	return latest.skills.length === 0
		? { kind: "none", agent: latest.agent }
		: { kind: "list", skills: latest.skills };
}

/**
 * The picker's state from the agent's status and the list's own read
 * (CAR-251): loading while either is on its way, or while the agent may
 * still report; none once it listed no skills; nolist when it reported
 * none, or no agent is there; error when a read failed (principle 8:
 * never the spinner, never empty).
 */
export function pickerState(
	status: AgentStatus | undefined,
	read: {
		statusError?: boolean;
		list?: AgentSkills;
		/** The list's read failed (not a moved revision: that is still loading). */
		listError?: boolean;
	} = {},
): PickerState {
	if (!status)
		return read.statusError ? { kind: "error" } : { kind: "loading" };
	const skills = status.skills;
	if (!skills || skills.state === "unreported") return { kind: "nolist" };
	if (skills.state === "pending") return { kind: "loading" };
	const agent = status.agent?.name || "Your agent";
	if (skills.count === 0) return { kind: "none", agent };
	// Only the list of the revision the status names: any other (an older
	// agent's, an answer read before a respawn) is still loading.
	const list = read.list;
	if (list?.state === "listed" && list.rev === skills.rev) {
		return list.skills.length === 0
			? { kind: "none", agent }
			: { kind: "list", skills: list.skills };
	}
	return read.listError ? { kind: "error" } : { kind: "loading" };
}
