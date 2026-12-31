import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import type {
	Score,
	Shown,
	ShownDimension,
	ShownEvidence,
	Target,
	TargetField,
} from "../../shared/triage";
import { boundReviewId } from "../api";
import { groupKind } from "./focusField";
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
	/** Evidence the reviewer pressed Remove on, until the server answers: no kept copy of it meanwhile. */
	readonly removing = new Set<string>();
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

	/** Remove is pressed on an item (`on`), or came to nothing. */
	removingItem(id: string, on: boolean): void {
		if (on) this.removing.add(id);
		else this.removing.delete(id);
		this.#changed();
	}

	/** The removal of an item was accepted: its drafts and its kept copy go. */
	forgetItem(id: string): void {
		for (const field of ["title", "details"] as const) {
			const key = fieldKey({ kind: "value", id }, field);
			this.#edits.delete(key);
			this.#saves.delete(key);
		}
		this.seenEvidence.delete(id);
		this.removing.delete(id);
		this.#changed();
	}

	#changed(): void {
		this.#version++;
		for (const l of this.#listeners) l();
	}

	/** Whether any field holds what the server doesn't. */
	readonly unsaved = (): boolean =>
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

const FIELDS = {
	dimension: ["score", "headline", "details"],
	value: ["title", "details"],
} as const;
/** What a dimension (or an evidence item: `kind` "value") holds that isn't saved: a draft or an open box (`held`), one that waits on the reviewer, and its latest refusal. */
export function unsavedOf(
	store: FieldEdits,
	id: string,
	kind: "dimension" | "value" = "dimension",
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
