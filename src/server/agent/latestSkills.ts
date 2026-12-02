import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SkillList } from "../../shared/agent.js";
import type { LatestSkills } from "../../shared/quickQuestions.js";
import { writeFileAtomic } from "../atomicFile.js";
import { stateDir } from "../paths.js";
import { oneLine } from "./prompt.js";
import { cleanSkills } from "./skills.js";

/**
 * The latest skill list crb heard from any agent, in any review (CAR-204):
 * the Settings picker lists it, so a one-tap `/name` can be picked where no
 * agent is connected. Kept on disk in the state dir
 * (`$XDG_STATE_HOME/carbonless/latest-skills.json`) so it survives a
 * restart; machine-wide, never in git. The file is read as untrusted (a
 * hand edit, another build's): its skills go through cleanSkills again.
 */

const file = () => join(stateDir(), "latest-skills.json");

/** In memory once read or written: undefined until then. */
let latest: LatestSkills | undefined;
/** One write at a time: each waits for the last. */
let writes: Promise<unknown> = Promise.resolve();

const AGENT_MAX = 80;

/** `raw` as a latest list, or null when it isn't one. */
export function parseLatest(raw: unknown): LatestSkills {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return null;
	}
	const r = raw as Record<string, unknown>;
	const agent = typeof r.agent === "string" ? oneLine(r.agent, AGENT_MAX) : "";
	const at = typeof r.at === "string" ? r.at : "";
	if (!agent || !at || Number.isNaN(Date.parse(at))) return null;
	return {
		agent,
		at: new Date(at).toISOString(),
		skills: cleanSkills(r.skills),
	};
}

/** The latest list: memory, else the file (a missing or bad file: none). */
export async function readLatestSkills(): Promise<LatestSkills> {
	if (latest !== undefined) return latest;
	let read: LatestSkills = null;
	try {
		read = parseLatest(JSON.parse(await readFile(file(), "utf8")));
	} catch {
		read = null;
	}
	// A report that landed while reading wins.
	if (latest === undefined) latest = read;
	return latest;
}

/**
 * Records `list` as the latest, from `agent` (its name), now. Never
 * throws: a list that isn't kept only costs the picker its freshest list.
 */
export function noteLatestSkills(
	agent: string,
	list: SkillList,
	now: Date = new Date(),
): Promise<void> {
	const value: LatestSkills = {
		agent: oneLine(agent, AGENT_MAX) || "agent",
		at: now.toISOString(),
		skills: list.skills,
	};
	latest = value;
	const run = writes.then(async () => {
		try {
			await writeFileAtomic(file(), `${JSON.stringify(value)}\n`);
		} catch (error) {
			console.warn(
				`crb: keeping the latest skill list: ${(error as Error).message}`,
			);
		}
	});
	writes = run;
	return run;
}

/** Tests: forget what memory holds, so the next read is the file's. */
export function forgetLatestSkills(): void {
	latest = undefined;
}
