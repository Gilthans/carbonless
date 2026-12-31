/*
 * PR presets (CAR-334): `crb-preset.json`, the one file of a preset
 * branch's tip. It is untrusted (GitDB 18): read whole, checked whole, and
 * refused whole on the first problem.
 */
import { unhidden } from "../text.js";
import { type Mark, markProblems, pathProblem } from "./marks.js";
import type { PresetTriage } from "./triage.js";

export const PRESET_FILE = "crb-preset.json";

export const PRESET_LIMITS = {
	patchsets: 20,
	marksPerPatchset: 500,
	fileBytes: 256 * 1024,
	reasonChars: 500,
	/** A triage's: the reviewer's edits on it. */
	editsPerPatchset: 100,
	/** A triage's: the agent's name. */
	agentChars: 64,
} as const;

/** A mark of a preset: in the full diff, or with `since` in that since view. */
export type PresetMark = Mark & { since?: number };

interface PresetPatchset {
	/** The patch set's head commit. */
	head: string;
	/** The base branch's tip when this patch set was pushed. */
	base: string;
	marks: PresetMark[];
	/** The triage it is given once started (CAR-604). */
	triage?: PresetTriage;
}

export interface PresetFile {
	v: 1;
	patchsets: PresetPatchset[];
}

/** A preset mark, or a patch set's whole triage, that didn't apply, for the banner. */
export interface DroppedMark {
	/** The patch set's triage, not a mark: `file` and `line` are null. */
	triage?: true;
	/** 1-based. */
	patchset: number;
	file: string | null;
	line: string | null;
	why: string;
}

const OID = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

/** The keys a mark may have; any other (a typo) refuses the file. */
const MARK_KEYS = new Set([
	"do",
	"file",
	"cluster",
	"lines",
	"reason",
	"since",
]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

function markProblem(
	where: string,
	raw: unknown,
	patchset: number,
): string | null {
	const first = markProblems(where, raw)[0];
	if (first) return first;
	const m = raw as Record<string, unknown>;
	for (const k of Object.keys(m)) {
		if (!MARK_KEYS.has(k)) return `${where}: unknown key "${k}"`;
	}
	const pathWhy = typeof m.file === "string" ? pathProblem(m.file) : null;
	if (pathWhy) return `${where}: file ${pathWhy}`;
	if (m.reason !== undefined) {
		if (typeof m.reason !== "string") return `${where}: reason must be text`;
		if (m.reason.length > PRESET_LIMITS.reasonChars) {
			return `${where}: reason over ${PRESET_LIMITS.reasonChars} characters`;
		}
	}
	if (m.since !== undefined) {
		const s = m.since;
		if (
			typeof s !== "number" ||
			!Number.isInteger(s) ||
			s < 1 ||
			s >= patchset
		) {
			return `${where}: since must be an earlier patch set`;
		}
	}
	return null;
}

/** A refusal's length: it names keys and values of the file's own. */
const ERROR_CHARS = 300;

/** The preset in `bytes`, or why it is refused, fit to show. */
export async function parsePresetFile(
	bytes: Uint8Array,
): Promise<{ preset: PresetFile } | { error: string }> {
	const read = await parse(bytes);
	return "error" in read ? { error: unhidden(read.error, ERROR_CHARS) } : read;
}

async function parse(
	bytes: Uint8Array,
): Promise<{ preset: PresetFile } | { error: string }> {
	if (bytes.length > PRESET_LIMITS.fileBytes) return { error: "too large" };
	let raw: unknown;
	try {
		raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		return { error: "not JSON" };
	}
	if (!isRecord(raw) || raw.v !== 1) return { error: "unknown format" };
	const list = raw.patchsets;
	if (!Array.isArray(list) || list.length === 0) {
		return { error: "no patch sets" };
	}
	if (list.length > PRESET_LIMITS.patchsets) {
		return {
			error: `too many patch sets (${list.length} > ${PRESET_LIMITS.patchsets})`,
		};
	}
	const seen = new Map<string, number>();
	const patchsets: PresetPatchset[] = [];
	for (const [i, ps] of list.entries()) {
		const n = i + 1;
		const where = `patch set ${n}`;
		if (!isRecord(ps)) return { error: `${where}: not an object` };
		for (const k of Object.keys(ps)) {
			if (!["head", "base", "marks", "triage"].includes(k)) {
				return { error: `${where}: unknown key "${k}"` };
			}
		}
		for (const side of ["head", "base"] as const) {
			const oid = ps[side];
			if (typeof oid !== "string" || !OID.test(oid)) {
				return { error: `${where}: ${side} is not a commit id` };
			}
		}
		const head = ps.head as string;
		const base = ps.base as string;
		const earlier = seen.get(`${head} ${base}`);
		if (earlier !== undefined) {
			return { error: `${where} repeats patch set ${earlier}` };
		}
		seen.set(`${head} ${base}`, n);
		const marks = ps.marks ?? [];
		if (!Array.isArray(marks))
			return { error: `${where}: marks must be a list` };
		if (marks.length > PRESET_LIMITS.marksPerPatchset) {
			return {
				error: `${where}: too many marks (${marks.length} > ${PRESET_LIMITS.marksPerPatchset})`,
			};
		}
		for (const [j, m] of marks.entries()) {
			const why = markProblem(`${where} mark ${j + 1}`, m, n);
			if (why) return { error: why };
		}
		patchsets.push({ head, base, marks: marks as PresetMark[] });
	}
	const triages: unknown[] = list.map((ps) => ps.triage);
	if (triages.some((t) => t !== undefined)) {
		// Its schemas are loaded for a file that has one only.
		const { readTriages } = await import("./triage.js");
		const read = readTriages(triages);
		if ("error" in read) return read;
		for (const [i, triage] of read.triages.entries()) {
			const ps = patchsets[i];
			if (ps && triage) ps.triage = triage;
		}
	}
	return { preset: { v: 1, patchsets } };
}

/** Every commit a preset names (heads and bases), each once. */
export function presetOids(p: PresetFile): string[] {
	return [...new Set(p.patchsets.flatMap((ps) => [ps.head, ps.base]))];
}
