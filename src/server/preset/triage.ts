/*
 * A preset's triage (CAR-604, owner decision 23, spec "A preset's triage"):
 * the analysis, the reviewer's edits and the path a patch set of the preset
 * holds, written as that patch set's events. Checked as `set_triage` and
 * the page's edits are, by the same functions; what fails drops that patch
 * set's triage whole, with why, and nothing else of the preset. A patch
 * set's triage is one commit: all of it lands, or none. Nothing here marks
 * a line (principle 2).
 */
import type { PresetEdit, PresetTriage } from "../../shared/preset/triage.js";
import { cleanName, quoted } from "../../shared/text.js";
import type { EditInput, Target } from "../../shared/triage.js";
import { stampAfter } from "../agent/store.js";
import { oneError } from "../oneError.js";
import {
	type CrbEvent,
	isTriageEvent,
	newEvent,
	type TriageEvent,
} from "../review/events.js";
import {
	checkOn,
	type Draft,
	draftOf,
	type TriageCheck,
} from "../triage/check.js";
import { editEvent, mintAsk, TriageRefusedError } from "../triage/edits.js";
import { foldTriage } from "../triage/fold.js";
import { type SourceContext, sourceRefusals } from "../triage/sources.js";
import type { TriageStore } from "../triage/store.js";
import type { PresetSources } from "./sources.js";
import { presetTagOf } from "./status.js";

/** What crb names as a preset's analysis's agent's version. */
const VERSION = "preset";

/** One patch set's triage, checked but for what the ref then holds. */
interface Ready {
	triage: PresetTriage;
	draft: Draft;
	edits: { input: EditInput; minted: string }[];
	/** Its sources that didn't check out. */
	refused: TriageCheck["refused"];
	/** The names it gives something. */
	gives: ReadonlySet<string>;
	/** The names it speaks of: its edits' targets, its previous asks. */
	speaksOf: readonly string[];
}

export class PresetTriages {
	/** The id minted for each name of the preset: the same on every patch set. */
	readonly #ids = new Map<string, string>();
	#ready: (Ready | undefined)[] = [];
	/** The names of the triages written so far. */
	readonly #written = new Set<string>();

	constructor(
		private readonly to: { store: TriageStore; slug: string; tag: string },
	) {}

	/** Mints the ids and looks up every source, before anything is written. */
	async prepare(
		patchsets: readonly {
			triage?: PresetTriage;
			at: Pick<SourceContext, "head" | "base" | "files">;
		}[],
		sources: PresetSources,
	): Promise<void> {
		// In order: a name's id is minted where it is first given.
		const named = patchsets.map(
			({ triage, at }) => triage && this.#named(triage, at),
		);
		this.#ready = await Promise.all(
			named.map(async (n, i) => {
				const at = patchsets[i]?.at;
				if (!n || !at) return undefined;
				// It answers for every source; anything else thrown drops this one too.
				const refused = await (async () =>
					sourceRefusals(n.draft.analysis, sources.at(at)))().catch(
					(error: unknown) => [
						{ item: "sources", why: `couldn't be checked: ${oneError(error)}` },
					],
				);
				return { ...n, refused };
			}),
		);
	}

	/** Writes the triage of the `i`th patch set, if it has one; why it was dropped, or null. */
	async write(i: number): Promise<string | null> {
		const ready = this.#ready[i];
		if (!ready) return null;
		const lost = ready.speaksOf.find(
			(name) => !ready.gives.has(name) && !this.#written.has(name),
		);
		if (lost !== undefined) {
			return `it names ${quoted(lost)}, of an earlier triage that didn't apply`;
		}
		const out: { why: string | null } = { why: null };
		try {
			await this.to.store.append((events) => {
				const built = this.#build(ready, events);
				out.why = "why" in built ? built.why : null;
				return "why" in built
					? null
					: { summary: "crb: preset triage", events: built.events };
			});
		} catch (error) {
			out.why = `couldn't be saved: ${oneError(error)}`;
		}
		if (out.why !== null) return this.#inNames(out.why);
		for (const name of ready.gives) this.#written.add(name);
		return null;
	}

	#id(name: string): string {
		const id = this.#ids.get(name) ?? mintAsk();
		this.#ids.set(name, id);
		return id;
	}

	#target<T extends Target>(target: T): T {
		return "id" in target && target.kind !== "dimension"
			? { ...target, id: this.#id(target.id) }
			: target;
	}

	/** The triage with ids for its names, ready to look up and to write. */
	#named(
		triage: PresetTriage,
		{ head, base }: { head: string; base: string },
	): Omit<Ready, "refused"> {
		const { analysis } = triage;
		const gives = new Set<string>();
		const speaksOf = (analysis.previousAsks ?? []).map((p) => p.ask);
		const items = <T extends { id?: string }>(list: readonly T[]) =>
			list.map((x) => {
				if (x.id === undefined) return x;
				gives.add(x.id);
				return { ...x, id: this.#id(x.id) };
			});
		const asked = new Set(speaksOf.map((name) => this.#id(name)));
		const drafted = draftOf(
			{
				...analysis,
				head,
				value: items(analysis.value),
				safety: items(analysis.safety),
				asks: items(analysis.asks),
				suggestions: analysis.suggestions?.map((s) => ({
					...s,
					target: this.#target(s.target),
				})),
				previousAsks: analysis.previousAsks?.map((p) => ({
					...p,
					ask: this.#id(p.ask),
				})),
			},
			base,
		);
		// Every name's id was minted here, on this patch set or an earlier one.
		const minted = new Set([
			...drafted.minted,
			...[...gives].map((name) => this.#id(name)),
		]);
		const edits = (triage.edits ?? []).map((edit) => {
			const { target } = edit;
			const name =
				"id" in target && target.kind !== "dimension" ? target.id : undefined;
			if (name !== undefined) {
				if ("added" in edit) gives.add(name);
				else speaksOf.push(name);
			}
			return this.#edit(edit, name, head);
		});
		return {
			triage,
			draft: { analysis: drafted.analysis, minted, asked },
			edits,
			gives,
			speaksOf,
		};
	}

	#edit(
		edit: PresetEdit,
		name: string | undefined,
		head: string,
	): { input: EditInput; minted: string } {
		const on = { head, analysis: null };
		if ("added" in edit) {
			return {
				input: { ...on, ...edit, target: { kind: "ask" } },
				minted: name === undefined ? mintAsk() : this.#id(name),
			};
		}
		return {
			input: { ...on, ...edit, target: this.#target(edit.target) },
			// Only an ask it adds takes one.
			minted: "",
		};
	}

	/** The triage's events as the next ones after `events`, or why it can't follow them. */
	#build(
		{ triage, draft, edits, refused }: Ready,
		events: readonly CrbEvent[],
	): { events: TriageEvent[] } | { why: string } {
		const { slug, tag } = this.to;
		// Theirs is never written over: Reset to preset starts from none.
		if (events.some((e) => isTriageEvent(e) && presetTagOf(e) === null)) {
			return { why: "this review has a triage of its own" };
		}
		const { head, base } = draft.analysis;
		const first = stampAfter(events);
		const made: TriageEvent[] = [];
		// Stamped as the store will: the edits fold on what is before them.
		const add = (e: TriageEvent) =>
			made.push({ ...e, ts: first + made.length, details: { preset: tag } });
		const set = newEvent(
			"triage-set",
			slug,
			{
				...draft.analysis,
				agent: { name: cleanName(triage.agent), version: VERSION },
			},
			"ai",
			first,
		);
		const why = whyNot(
			checkOn(draft, set, events, foldTriage(events), refused),
		);
		if (why) return { why };
		add(set);
		for (const [i, { input, minted }] of edits.entries()) {
			try {
				const event = editEvent({ ...input, analysis: set.id }, minted, {
					slug,
					events: [...events, ...made],
					at: { head, base },
				});
				if (event) add(event);
			} catch (error) {
				if (!(error instanceof TriageRefusedError)) throw error;
				const problem = error.message.replace(/^Not saved: /, "");
				return { why: `edit ${i + 1}: ${problem}` };
			}
		}
		const { path } = triage;
		if (path) add(newEvent("triage-path", slug, { head, path }));
		return { events: made };
	}

	/** `why` with the preset's names where it has the ids they stand for. */
	#inNames(why: string): string {
		let out = why;
		for (const [name, id] of this.#ids) out = out.replaceAll(id, () => name);
		return out;
	}
}

/** The first thing wrong with an analysis, in a sentence's words; null when nothing is. */
function whyNot({
	refused,
	needReason,
}: Pick<TriageCheck, "refused" | "needReason">): string | null {
	const [bad] = refused;
	if (bad) return `${bad.item}: ${bad.why}`;
	const [differs] = needReason;
	if (!differs) return null;
	const { target, field } = differs;
	const item =
		"id" in target ? `${target.kind} ${JSON.stringify(target.id)}` : "summary";
	return field === "presence"
		? `${item} is one the reviewer removed, with no suggestion saying why it is back`
		: `the ${field} of ${item} differs from the reviewer's edit, with no suggestion saying why`;
}
