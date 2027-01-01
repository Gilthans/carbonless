/*
 * A preset's triage (CAR-604, owner decision 23): what a patch set of
 * `crb-preset.json` may hold beside its marks. As untrusted as the rest of
 * the file, and refused whole with it: held to `set_triage`'s strict shape
 * and limits. Evidence and asks go by names the file gives them, the same
 * name the same item on every patch set; applying mints their ids
 * (src/server/preset/triage.ts). Imported by file.ts only for a file that
 * has a triage (its schemas bring zod).
 */
import { z } from "zod";
import { cleanName, lengthProblem, quoted } from "../text.js";
import {
	type Analysis,
	type AnalysisInput,
	type EditInput,
	PATHS,
	type Path,
	type Target,
} from "../triage.js";
import {
	analysisProblem,
	editProblem,
	isRemovable,
	suggestionProblem,
} from "../triageLimits.js";
import { ANALYSIS_SHAPE, editSchema } from "../triageSchema.js";
import { PRESET_LIMITS } from "./file.js";

type Without<T, K extends PropertyKey> = T extends { added: true }
	? Omit<T, K | "target"> & { target: { kind: "ask"; id?: string } }
	: Omit<T, K>;

/**
 * An edit of the reviewer's, as `triage-edit` holds it: crb knows the head
 * and the analysis it is made on. An ask it adds may get a name.
 */
export type PresetEdit = Without<EditInput, "head" | "analysis">;

export interface PresetTriage {
	/** The agent the page names as the analysis's author. */
	agent: string;
	analysis: AnalysisInput;
	/** The reviewer's edits on it, in order. */
	edits?: PresetEdit[];
	/** The path the reviewer chose, posted nowhere. */
	path?: Path;
}

const PRESET_TRIAGE = z.strictObject({
	agent: z.string(),
	analysis: z.strictObject(ANALYSIS_SHAPE),
	edits: z
		.array(editSchema({}, { id: z.string().max(100).optional() }))
		.max(PRESET_LIMITS.editsPerPatchset)
		.optional(),
	path: z.enum(PATHS).optional(),
});

/** Where the first thing wrong is, and what; a union's by the shape nearest to what was sent. */
function shapeProblem(
	issue: z.core.$ZodIssue,
	at: readonly PropertyKey[] = [],
): string {
	const path = [...at, ...issue.path];
	if (issue.code === "invalid_union") {
		const [nearest] = issue.errors.toSorted((a, b) => a.length - b.length);
		const first = nearest?.[0];
		if (first) return shapeProblem(first, path);
	}
	return `${path.length > 0 ? `${path.join(".")}: ` : ""}${issue.message}`;
}

/** Thrown out of the walk: the file is refused. */
class Refused extends Error {}
const refuse = (problem: string | null, where?: string): void => {
	if (problem) throw new Refused(where ? `${where}: ${problem}` : problem);
};

/** What a name of the preset is: evidence, an agent's ask, or one the reviewer added. */
type Group = "evidence" | "ask" | "own";
const groupsOf = (kind: Target["kind"]): readonly Group[] =>
	kind === "ask" ? ["ask", "own"] : ["evidence"];

/**
 * The names of a preset's patch sets so far. Each stands for an id of the
 * right form, so the limits' own checks read the analysis as it will be.
 */
class Names {
	readonly #of = new Map<string, { group: Group; id: string }>();
	readonly #dimensions = new Set<string>();
	#ids = 0;

	mint(): string {
		return String(++this.#ids).padStart(26, "0");
	}

	/** The id of the item called `name` (without one, a new item's); `here`: the names the analysis holds already. */
	item(
		group: Group,
		name: string | undefined,
		where: string,
		here: Set<string> = new Set(this.#of.keys()),
	): string {
		if (name === undefined) return this.mint();
		refuse(lengthProblem("name", name, 100, 1), where);
		if (name !== cleanName(name)) {
			throw new Refused(
				`${where}: the name ${quoted(name)} has hidden characters or spaces around it`,
			);
		}
		const known = this.#of.get(name);
		if (here.has(name) || (known && known.group !== group)) {
			throw new Refused(`${where}: the name ${quoted(name)} is taken`);
		}
		here.add(name);
		const id = known?.id ?? this.mint();
		this.#of.set(name, { group, id });
		return id;
	}

	dimensions(ids: readonly { id: string }[]): void {
		for (const { id } of ids) this.#dimensions.add(id);
	}

	/** Whether the reviewer added the ask called `name`. */
	isOwn(name: string): boolean {
		return this.#of.get(name)?.group === "own";
	}

	/** The id of what `target` names, when it is there. */
	find(target: { kind: Target["kind"]; id: string }): string | undefined {
		const { kind, id } = target;
		if (kind === "dimension") return this.#dimensions.has(id) ? id : undefined;
		const known = this.#of.get(id);
		return known && groupsOf(kind).includes(known.group) ? known.id : undefined;
	}
}

/** `analysis` with its names as ids, for the limits to check; throws on a name that is none. */
function namedAnalysis(input: AnalysisInput, names: Names): Analysis {
	const here = new Set<string>();
	// Before this analysis's own asks are named.
	const previousAsks = input.previousAsks?.map((p, i) => {
		const ask = names.find({ kind: "ask", id: p.ask });
		if (ask === undefined) {
			throw new Refused(
				`previous ask ${i + 1}: no earlier patch set has the ask ${quoted(p.ask)}`,
			);
		}
		return { ...p, ask };
	});
	const items = <T extends { id?: string }>(
		what: string,
		group: Group,
		list: readonly T[],
	) =>
		list.map((x, i) => ({
			...x,
			id: names.item(group, x.id, `${what} ${i + 1}`, here),
		}));
	const value = items("value", "evidence", input.value);
	const safety = items("safety", "evidence", input.safety);
	const asks = items("ask", "ask", input.asks);
	names.dimensions(input.dimensions);
	const suggestions = input.suggestions?.map((s, i) => {
		const { target } = s;
		if (!("id" in target)) return s;
		const { kind, id } = target;
		const held =
			kind === "dimension"
				? input.dimensions.some((d) => d.id === id)
				: here.has(id);
		const found = held ? names.find(target) : undefined;
		if (found === undefined) {
			throw new Refused(
				`suggestion ${i + 1}: the analysis has no ${kind} ${quoted(id)}`,
			);
		}
		return { ...s, target: { kind, id: found } };
	});
	return {
		...input,
		head: "",
		base: "",
		value,
		safety,
		asks,
		...(suggestions ? { suggestions } : {}),
		...(previousAsks ? { previousAsks } : {}),
	};
}

/** Why the edit (`where`) can't be made on what `names` holds by then, or null. */
function presetEditProblem(
	edit: PresetEdit,
	names: Names,
	where: string,
): string | null {
	if ("added" in edit) {
		const id = names.item("own", edit.target.id, where);
		return editProblem({ kind: "ask", id }, "text", edit.value);
	}
	let { target } = edit;
	if ("id" in target) {
		const { kind, id: name } = target;
		const id = names.find(target);
		if (id === undefined) return `there is no ${kind} ${quoted(name)}`;
		if ("cleared" in edit && kind === "ask" && names.isOwn(name)) {
			return "the reviewer's own ask has no text of the agent's";
		}
		target = { kind, id };
	}
	if ("removed" in edit || "restored" in edit) {
		return isRemovable(target.kind)
			? null
			: `a ${target.kind} can't be removed`;
	}
	return "cleared" in edit
		? suggestionProblem(target, edit.field)
		: editProblem(target, edit.field, edit.value);
}

/**
 * The triages of a preset's patch sets, in order (undefined where one has
 * none), or why the file is refused.
 */
export function readTriages(
	raw: readonly unknown[],
): { triages: (PresetTriage | undefined)[] } | { error: string } {
	const names = new Names();
	const triages: (PresetTriage | undefined)[] = [];
	for (const [i, one] of raw.entries()) {
		if (one === undefined) {
			triages.push(undefined);
			continue;
		}
		try {
			const parsed = PRESET_TRIAGE.safeParse(one);
			if (!parsed.success) {
				const [issue] = parsed.error.issues;
				throw new Refused(issue ? shapeProblem(issue) : "bad shape");
			}
			// Whether a target has an id, and a source its one kind, are checked
			// by the limits' own checks below.
			const triage = parsed.data as PresetTriage;
			const { agent, analysis, edits = [] } = triage;
			refuse(
				lengthProblem("agent", cleanName(agent), PRESET_LIMITS.agentChars, 1),
			);
			refuse(analysisProblem(namedAnalysis(analysis, names)));
			for (const [j, edit] of edits.entries()) {
				const where = `edit ${j + 1}`;
				refuse(presetEditProblem(edit, names, where), where);
			}
			triages.push(triage);
		} catch (error) {
			if (!(error instanceof Refused)) throw error;
			return { error: `patch set ${i + 1} triage: ${error.message}` };
		}
	}
	return { triages };
}
