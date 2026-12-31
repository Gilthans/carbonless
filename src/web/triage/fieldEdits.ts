import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import type {
	Score,
	Shown,
	ShownAsk,
	ShownDimension,
	ShownEvidence,
	Target,
	TargetField,
} from "../../shared/triage";
import { boundReviewId } from "../api";
import { groupKind } from "./focusField";
import { NewAsks } from "./newAsks";
import { offerTriageUndo } from "./undoOffer";
import { backTo, type Change, type EditTriage } from "./useTriage";

type Value = string | Score;

/** One field of the triage while the reviewer changes it. */
export interface FieldEdit {
	/** What they typed or picked, until the server has it. */
	draft: Value | null;
	/** Its box is open (a text's). */
	open: boolean;
	/** A save of it is on its way. */
	out: boolean;
	/** Why its last save was refused, until they change it or save again. */
	error: string | null;
	/** Its place among every refusal so far; 0 with none. */
	refusal: number;
}
const NONE: FieldEdit = {
	draft: null,
	open: false,
	out: false,
	error: null,
	refusal: 0,
};

/** The saves of a field whose answers are still to come. */
interface Saves {
	/** How many were sent: the latest's number. */
	sent: number;
	/** What the latest sent, and that as it was typed. */
	latest: Value;
	typed: Value | null;
	/** What the server holds, as far as it has answered: Undo goes back to it. */
	accepted: Shown<Value>;
}

/** A field's key: its review, target and field. */
export const fieldKey = (target: Target, field: TargetField): string =>
	[
		boundReviewId() ?? "",
		groupKind(target),
		"id" in target ? target.id : "",
		field,
	].join("|");

/** The fields of each kind of item (an evidence item's `kind` is "value" on either side). */
const FIELDS = {
	dimension: ["score", "headline", "details"],
	value: ["title", "details"],
	ask: ["text"],
} as const;

/**
 * The reviewer's changes to the triage's fields that the server doesn't
 * hold yet (CAR-604): what is typed, on its way or refused. Kept here, not
 * in the boxes: a box goes with its page (Home, Back) or its dimension (a
 * new analysis), and neither may take the text, or the answer to its save,
 * with it. In memory: a page asks before it is left with any
 * (useTriageUnsaved).
 */
export class FieldEdits {
	readonly #edits = new Map<string, FieldEdit>();
	readonly #saves = new Map<string, Saves>();
	readonly #listeners = new Set<() => void>();
	/** The dimensions as last shown: one a new analysis leaves out keeps its place while it holds a draft. */
	readonly seen = new Map<string, ShownDimension>();
	/** The same for evidence items, whichever side they were on. */
	readonly seenEvidence = new Map<
		string,
		{ side: "value" | "safety"; item: ShownEvidence }
	>();
	/** The same for asks. */
	readonly seenAsks = new Map<string, ShownAsk>();
	/** Items the reviewer pressed Remove on, until the server answers; true for one that is itself a kept copy. */
	readonly removing = new Map<string, boolean>();
	/** The asks they added, until the page shows them. */
	readonly newAsks = new NewAsks(() => this.#changed());
	/** Whether the asks show as they will be posted, not to be edited. */
	previewing = false;
	#refusals = 0;
	#version = 0;

	readonly subscribe = (l: () => void): (() => void) => {
		this.#listeners.add(l);
		return () => {
			this.#listeners.delete(l);
		};
	};
	/** Moves with every change. */
	readonly version = (): number => this.#version;

	get(key: string): FieldEdit {
		return this.#edits.get(key) ?? NONE;
	}

	set(key: string, change: Partial<FieldEdit>): void {
		const next = { ...this.get(key), ...change };
		if (next.draft === null && !next.open && !next.out) this.#edits.delete(key);
		else this.#edits.set(key, next);
		this.#version++;
		for (const l of this.#listeners) l();
	}

	/** Remove is pressed on an item; `kept`: it is itself a kept copy. */
	removingItem(id: string, kept: boolean): void {
		this.removing.set(id, kept);
		this.#changed();
	}

	/** Its removal came to nothing. */
	staysItem(id: string): void {
		this.removing.delete(id);
		this.#changed();
	}

	/** On its way out, so once the page drops it there is no kept copy of it. */
	readonly leaving = (id: string): boolean => this.removing.get(id) === false;

	/** The removal of an item was accepted: its drafts and its kept copy go. */
	forgetItem(kind: "value" | "ask", id: string): void {
		for (const field of FIELDS[kind]) {
			const key = fieldKey({ kind, id }, field);
			this.#edits.delete(key);
			this.#saves.delete(key);
		}
		this.seenEvidence.delete(id);
		this.seenAsks.delete(id);
		this.removing.delete(id);
		this.#changed();
	}

	preview(on: boolean): void {
		this.previewing = on;
		this.#changed();
	}

	/** Once nothing of the triage is on its way: every save and removal has its answer. */
	async settled(): Promise<void> {
		const busy = () =>
			this.removing.size > 0 || [...this.#edits.values()].some((e) => e.out);
		if (!busy()) return;
		await new Promise<void>((done) => {
			const stop = this.subscribe(() => {
				if (busy()) return;
				stop();
				done();
			});
		});
	}

	#changed(): void {
		this.#version++;
		for (const l of this.#listeners) l();
	}

	/** Whether any field holds what the server doesn't. */
	readonly unsaved = (): boolean =>
		this.newAsks.list.length > 0 ||
		[...this.#edits.values()].some((e) => e.draft !== null);

	/** What the server will hold once the saves out are in; undefined with none out. */
	pending(key: string): Value | undefined {
		return this.#saves.get(key)?.latest;
	}

	/** Gives up a draft for what the server has or is about to. */
	drop(key: string): void {
		this.set(key, {
			draft: this.#saves.get(key)?.typed ?? null,
			error: null,
		});
	}

	/** Refused: `error` shows on the field, what it held still there: a text in its box, open again. */
	refuse(key: string, error: string): void {
		const open = typeof this.get(key).draft === "string";
		this.set(key, { error, open, refusal: ++this.#refusals });
	}

	/**
	 * Whether the draft is what the save sent, so its answer takes the
	 * draft's place. In an open box only as it was typed: a space added
	 * since may be the start of more.
	 */
	#answered(
		key: string,
		typed: Value | null,
		{ clean, value }: { clean: (draft: Value) => Value; value: Value },
	): boolean {
		const { draft, open } = this.get(key);
		if (draft === null || draft === typed) return true;
		return !open && clean(draft) === value;
	}

	/**
	 * Sends `value`, then offers Undo. The draft gives way only to the
	 * latest save's answer (an earlier one may have sent the same text), and
	 * what was typed since stays. A refusal counts only for the latest too:
	 * an earlier one's text was given up for it.
	 */
	send(
		key: string,
		save: {
			target: Target;
			field: TargetField;
			change: Change;
			value: Value;
			/** A draft of this field as it would be sent. */
			clean: (draft: Value) => Value;
			/** As the page shows the field now. */
			shown: Shown<Value>;
			/** What it is, for Undo. */
			what: string;
			edit: EditTriage;
		},
	): void {
		const { change, value } = save;
		const saves = this.#saves.get(key) ?? {
			sent: 0,
			latest: value,
			typed: null,
			accepted: save.shown,
		};
		this.#saves.set(key, saves);
		const mine = ++saves.sent;
		saves.latest = value;
		const typed = this.get(key).draft;
		saves.typed = typed;
		this.set(key, { out: true, error: null });
		save
			.edit(change)
			.then(
				() => {
					const before = saves.accepted;
					saves.accepted = {
						value,
						by: "cleared" in change ? "ai" : "human",
					};
					offerTriageUndo({
						what: save.what,
						change: backTo(save.target, save.field, before),
					});
					if (mine === saves.sent && this.#answered(key, typed, save)) {
						this.set(key, { draft: null });
					}
				},
				(error: Error) => {
					if (mine === saves.sent) this.refuse(key, error.message);
				},
			)
			.finally(() => {
				if (mine !== saves.sent) return;
				this.#saves.delete(key);
				this.set(key, { out: false });
			});
	}
}

const stores = new WeakMap<QueryClient, FieldEdits>();
/** The page's one store: a page shows one review for its life (api.ts bindReview). */
export function fieldEditsFor(client: QueryClient): FieldEdits {
	const known = stores.get(client);
	if (known) return known;
	const made = new FieldEdits();
	stores.set(client, made);
	return made;
}

/** The store, read again on its every change. */
export function useFieldEdits(): FieldEdits {
	const store = fieldEditsFor(useQueryClient());
	useSyncExternalStore(store.subscribe, store.version, store.version);
	return store;
}

/** Whether the triage holds text or a score the server doesn't: leaving the page would lose it. */
export function useTriageUnsaved(): boolean {
	const store = fieldEditsFor(useQueryClient());
	return useSyncExternalStore(store.subscribe, store.unsaved, store.unsaved);
}

/** What a dimension (or an evidence item, `kind` "value", or an ask) holds that isn't saved: a draft or an open box (`held`), one that waits on the reviewer, and its latest refusal. */
export function unsavedOf(
	store: FieldEdits,
	id: string,
	kind: keyof typeof FIELDS = "dimension",
): { held: boolean; waits: boolean; refusal: number } {
	const all = FIELDS[kind].map((f) => store.get(fieldKey({ kind, id }, f)));
	const edits = all.filter((e) => e.draft !== null);
	return {
		held: edits.length > 0 || all.some((e) => e.open),
		// On the reviewer: refused, or never sent.
		waits: edits.some((e) => e.error !== null || !e.out),
		refusal: Math.max(0, ...edits.map((e) => (e.error ? e.refusal : 0))),
	};
}
