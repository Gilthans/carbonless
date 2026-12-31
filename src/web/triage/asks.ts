import type { ShownAsk } from "../../shared/triage";
import {
	cleanValue,
	editProblem,
	TRIAGE_LIMITS,
} from "../../shared/triageLimits";
import { type FieldEdits, fieldKey, unsavedOf } from "./fieldEdits";
import { plain, withKept } from "./kept";
import { clip } from "./parts";
import { saveField } from "./useFieldEdit";
import type { Triage } from "./useTriage";

/** The box that adds an ask holds its text as a field's, so it outlives the page. */
export const COMPOSER = { kind: "ask", id: "new" } as const;
const composerKey = () => fieldKey(COMPOSER, "text");
/** The Ask the author box. */
export const ASK_BOX = "[data-ask-box]";

const cleanAsk = (text: string): string => cleanValue(COMPOSER, "text", text);
export const askTarget = (id: string) => ({ kind: "ask", id }) as const;
export const askName = (text: string): string => `the ask “${clip(text)}”`;

/**
 * The asks on the page, in the order they are posted: the agent's, those a
 * new analysis left out while they hold a draft (kept.ts), the reviewer's
 * own. One offered to be added back isn't on it.
 */
export function pageAsks(
	store: FieldEdits,
	asks: readonly ShownAsk[],
): readonly ShownAsk[] {
	const on = asks.filter((k) => !k.addBack);
	return [
		...withKept(
			on.filter((k) => !k.added),
			store.seenAsks.values(),
			new Set(asks.map((k) => k.id)),
			(id) => !store.leaving(id) && unsavedOf(store, id, "ask").held,
			(k) => ({ ...k, text: plain(k.text) }),
		),
		...on.filter((k) => k.added),
	];
}

/** An ask's text as it will be: what the reviewer typed, saved or not. */
const textOf = (store: FieldEdits, { id, text }: ShownAsk): string =>
	cleanAsk(
		String(store.get(fieldKey(askTarget(id), "text")).draft ?? text.value),
	);

/** What the composer holds, as it would be sent; "" with nothing. */
const typedAsk = (store: FieldEdits): string =>
	cleanAsk(String(store.get(composerKey()).draft ?? ""));

/** What a press posts now, in order: every ask on the page, typed and unsaved ones too. */
export const asksToPost = (
	store: FieldEdits,
	asks: readonly ShownAsk[],
): { text: string }[] => {
	const typed = typedAsk(store);
	return [
		...pageAsks(store, asks).map((k) => ({ text: textOf(store, k) })),
		...store.newAsks.waiting(asks).map(({ text }) => ({ text })),
		...(typed ? [{ text: typed }] : []),
	];
};

/** Adds what the composer holds, which is then free again. False: nothing to add, or refused here, with why under it. */
export function addTyped(
	store: FieldEdits,
	asks: readonly ShownAsk[],
	triage: Triage,
): boolean {
	const text = typedAsk(store);
	const key = composerKey();
	if (!text) return false;
	const problem =
		pageAsks(store, asks).length + store.newAsks.waiting(asks).length >=
		TRIAGE_LIMITS.pageAsks
			? `at most ${TRIAGE_LIMITS.pageAsks} asks`
			: editProblem(COMPOSER_CHECK, "text", text);
	if (problem) {
		store.refuse(key, `Not added: ${problem}`);
		return false;
	}
	store.set(key, { draft: null, open: false, error: null });
	store.newAsks.add(text, asks, triage.edit);
	return true;
}
/** Its id is crb's to mint: any well-formed one checks the text. */
const COMPOSER_CHECK = askTarget("0".repeat(26));

/** The asks as a press sends them, with their ids. */
export type SentAsks = { id: string; text: string }[];

/**
 * Before a press posts: everything typed is saved first, as it is on the
 * page, and what is on its way waited for. The asks as the page showed them
 * at the press, or null when one of these came to nothing: its place says
 * why, and nothing is posted.
 */
export async function commitAsks(
	store: FieldEdits,
	asks: () => readonly ShownAsk[],
	triage: Triage,
): Promise<SentAsks | null> {
	const leaving = [...store.removing.keys()];
	const shown = pageAsks(store, asks()).filter((k) => !leaving.includes(k.id));
	const known = shown.map((k) => ({ id: k.id, text: textOf(store, k) }));
	for (const k of shown) {
		const target = askTarget(k.id);
		if (store.get(fieldKey(target, "text")).draft === null) continue;
		saveField(store, {
			shown: k.text,
			target,
			field: "text",
			what: askName(k.text.value),
			edit: triage.edit,
		});
	}
	for (const a of store.newAsks.list) {
		store.newAsks.again(a.key, asks(), triage.edit);
	}
	if (typedAsk(store) && !addTyped(store, asks(), triage)) return null;
	const added = store.newAsks.list.map(({ text, sent }) => ({ text, sent }));
	await store.settled();
	const out: SentAsks = [...known];
	for (const { text, sent } of added) {
		const id = await sent;
		if (id === null) return null;
		out.push({ id, text });
	}
	const refused = shown.some(
		(k) => store.get(fieldKey(askTarget(k.id), "text")).error !== null,
	);
	// A removal that was refused: the ask is still there, against their word.
	const stays = asks().some((k) => !k.addBack && leaving.includes(k.id));
	return refused || stays ? null : out;
}

/** Puts the keyboard, and so the page, on the first ask that was refused. */
export function showRefusedAsk(store: FieldEdits): void {
	store.preview(false);
	// Once the page shows it.
	setTimeout(() => {
		document
			.querySelector(`${ASK_BOX} [role="alert"]`)
			?.closest("[data-ask]")
			?.querySelector<HTMLElement>("textarea, button")
			?.focus();
	}, 0);
}
