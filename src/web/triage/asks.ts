import type { QueryClient } from "@tanstack/react-query";
import type { ShownAsk } from "../../shared/triage";
import {
	cleanValue,
	editProblem,
	TRIAGE_LIMITS,
} from "../../shared/triageLimits";
import { type FieldEdits, fieldKey, unsavedOf } from "./fieldEdits";
import { plain, withKept } from "./kept";
import { clip } from "./parts";
import { SUGGESTION } from "./Suggestion";
import { saveField } from "./useFieldEdit";
import type { Triage } from "./useTriage";
import { type WriteOut, writesOut } from "./writesOut";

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

/** The asks on the page that a press posts: not one being removed, which is still there to see until the server agrees. */
const staying = (
	store: FieldEdits,
	asks: readonly ShownAsk[],
): readonly ShownAsk[] =>
	pageAsks(store, asks).filter((k) => !store.removing.has(k.id));

/** What a press posts now, in order: every ask that stays, typed and unsaved ones too. */
export const asksToPost = (
	store: FieldEdits,
	asks: readonly ShownAsk[],
): { text: string }[] => {
	const typed = typedAsk(store);
	return [
		...staying(store, asks).map((k) => ({ text: textOf(store, k) })),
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

/** What a write makes of an ask's text: the text, `null` for the agent's own again (which an Undo names: WriteOut.reads); undefined when it leaves it alone. */
function textOfWrite(what: WriteOut["what"]): string | null | undefined {
	if ("decision" in what) {
		return what.decision === "accepted" && what.field !== "presence"
			? String(what.value)
			: undefined;
	}
	if ("cleared" in what) return null;
	return "value" in what ? String(what.value) : undefined;
}

/** Whether a write puts an ask on the page or takes it off; undefined when it does neither. */
function presenceOfWrite(what: WriteOut["what"]): boolean | undefined {
	if ("removed" in what) return false;
	if ("restored" in what) return true;
	return "decision" in what &&
		what.decision === "accepted" &&
		what.field === "presence"
		? true
		: undefined;
}

/** `posts` with the ask `id` too, where a write's answer has it among them. */
function putBack(posts: SentAsks, id: string, asks: readonly ShownAsk[]): void {
	const on = asks.filter((k) => !k.addBack);
	const place = on.findIndex((k) => k.id === id);
	const ask = on[place];
	if (!ask || posts.some((p) => p.id === id)) return;
	const before = on
		.slice(0, place)
		.findLast((k) => posts.some((p) => p.id === k.id));
	const at = posts.findIndex((p) => p.id === before?.id) + 1;
	posts.splice(at, 0, { id, text: cleanAsk(ask.text.value) });
}

/**
 * The asks a press posts, as they are at that moment: taken before any
 * wait, so nothing that comes later (an analysis, more typing) changes
 * them. What is typed and not sent yet is saved first. Then, for each ask,
 * the last write to its text in the order they were pressed (a save, an
 * Accept, an Undo; this press's own saves are the last) is its text, and
 * the last one that put it there or took it off says whether it posts.
 * Null when one of those is refused, unless a later one took its place:
 * the ask's own place says why, and nothing may be posted. Never rejects.
 */
export async function commitAsks(
	client: QueryClient,
	store: FieldEdits,
	asks: readonly ShownAsk[],
	triage: Triage,
): Promise<SentAsks | null> {
	const shown = staying(store, asks);
	const posts = shown.map((k) => ({ id: k.id, text: textOf(store, k) }));
	let refused = false;
	for (const k of shown) {
		const target = askTarget(k.id);
		if (store.get(fieldKey(target, "text")).draft === null) continue;
		// Nothing goes out for a draft that is already on its way.
		const saved = saveField(store, {
			shown: k.text,
			target,
			field: "text",
			what: askName(k.text.value),
			edit: triage.edit,
		});
		refused ||= !saved;
	}
	for (const a of store.newAsks.list) {
		store.newAsks.again(a.key, asks, triage.edit);
	}
	if (typedAsk(store) && !addTyped(store, asks, triage)) refused = true;
	if (refused) return null;
	// Not one the page shows already, its own answer a moment behind.
	const added = store.newAsks.waiting(asks);
	const texts = new Map<string, WriteOut>();
	const presences = new Map<string, WriteOut>();
	for (const write of writesOut(client)) {
		const { what } = write;
		const { target } = what;
		if (target.kind !== "ask" || !("id" in target)) continue;
		if (textOfWrite(what) !== undefined) texts.set(target.id, write);
		if (presenceOfWrite(what) !== undefined) presences.set(target.id, write);
	}
	/** Taken off by a write that was accepted: its text no longer matters. */
	const off = new Set<string>();
	for (const [id, { what, answer }] of presences) {
		const view = await answer.catch(() => null);
		if (!view) refused = true;
		else if (presenceOfWrite(what)) putBack(posts, id, view.asks);
		else off.add(id);
	}
	for (const [id, { what, reads, answer }] of texts) {
		const view = await answer.catch(() => null);
		if (off.has(id)) continue;
		if (!view) refused = true;
		const post = posts.find((p) => p.id === id);
		// Never the answer's: an analysis may have landed with it. Without
		// either it is a save back to the agent's text, as it was typed.
		const text = textOfWrite(what) ?? reads;
		if (post && text !== undefined) post.text = cleanAsk(text);
	}
	for (const { text, sent } of added) {
		const id = await sent;
		if (id === null) refused = true;
		else posts.push({ id, text });
	}
	return refused ? null : posts.filter((p) => !off.has(p.id));
}

/** Puts the keyboard, and so the page, on the first ask that was refused. */
export function showRefusedAsk(store: FieldEdits): void {
	store.preview(false);
	// Once the page shows it.
	setTimeout(() => {
		document
			.querySelector(`${ASK_BOX} [role="alert"]`)
			?.closest(`[data-ask], ${SUGGESTION}`)
			?.querySelector<HTMLElement>("textarea, button")
			?.focus();
	}, 0);
}
