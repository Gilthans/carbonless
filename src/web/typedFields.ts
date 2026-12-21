import { useSyncExternalStore } from "react";

/**
 * Text typed into any field of the page and not (yet) taken back (CAR-423):
 * a safety net under the stores that know their own unsent text (drafts,
 * the verdict, the agent boxes). A text field (a textarea, or a text-like
 * input; never a search box) counts from the first input into it while it
 * is still in the page, holds text, and differs from what it held when it
 * was focused (a field re-created from text kept elsewhere takes that text
 * as its baseline: no such field today). A field whose pane closes (it
 * leaves the page) or that is
 * cleared or put back stops counting. A saved field still open counts until
 * it closes: that only makes an auto-install wait, or a restart's reload
 * ask first, never lose anything.
 */

type Field = HTMLInputElement | HTMLTextAreaElement;

const TEXT_TYPES = new Set(["text", "email", "url", "tel", "number", ""]);

/** Roles of boxes that look things up rather than hold writing. */
const LOOKUP_ROLES = new Set(["combobox", "searchbox"]);

/**
 * A field whose typed text counts: not one marked `data-unsent="ignore"`
 * (itself or a container: a box that opens or finds something), nor a
 * combobox or search box.
 */
function textField(target: EventTarget | null): Field | null {
	const field =
		target instanceof HTMLTextAreaElement
			? target
			: target instanceof HTMLInputElement &&
					TEXT_TYPES.has(target.getAttribute("type")?.toLowerCase() ?? "")
				? target
				: null;
	if (!field) return null;
	if (field.closest('[data-unsent="ignore"]')) return null;
	if (LOOKUP_ROLES.has(field.getAttribute("role") ?? "")) return null;
	return field;
}

/** What each field held when it was first focused. */
const baselines = new WeakMap<Field, string>();
/** Fields typed into (pruned once they leave the page). */
const typed = new Set<Field>();
const listeners = new Set<() => void>();
let installed = false;

function notify(): void {
	for (const l of listeners) l();
}

/** Starts watching (once): before anything is typed, so nothing is missed. */
export function watchTypedFields(): void {
	install();
}

function install(): void {
	if (installed || typeof document === "undefined") return;
	installed = true;
	document.addEventListener(
		"focusin",
		(e) => {
			const field = textField(e.target);
			if (field && !baselines.has(field)) baselines.set(field, field.value);
		},
		true,
	);
	// A pane closing (Save, Cancel, a click away) takes its fields out of
	// the page after the event: look again once it has.
	const later = () => setTimeout(notify, 0);
	document.addEventListener(
		"input",
		(e) => {
			const field = textField(e.target);
			if (!field) return;
			if (!baselines.has(field)) baselines.set(field, "");
			typed.add(field);
			// Never now (CAR-500): this listener runs before React's, and the
			// browser flushes microtasks between listeners, so a render it
			// started (with any render waiting, which React joins to a sync
			// one) would re-render a controlled box with its old value before
			// its onChange saw the new one: the typed text gone.
			later();
		},
		true,
	);
	document.addEventListener("click", later, true);
	document.addEventListener("focusout", later, true);
	document.addEventListener("keyup", later, true);
}

/** Whether any field in the page holds text typed and not taken back. */
export function typedFieldsDirty(): boolean {
	install();
	for (const field of typed) {
		if (!field.isConnected) {
			typed.delete(field);
			continue;
		}
		if (field.disabled || field.readOnly) continue;
		const text = field.value;
		if (text.trim() !== "" && text !== baselines.get(field)) return true;
	}
	return false;
}

function subscribe(listener: () => void): () => void {
	install();
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** typedFieldsDirty, as a hook. */
export function useTypedFields(): boolean {
	return useSyncExternalStore(subscribe, typedFieldsDirty, () => false);
}

/**
 * Looks again now: a field whose pane closed with no event after it (a
 * save answered later; Safari fires no blur on removal) stops counting.
 */
export function recheckTypedFields(): void {
	notify();
}

/** Forgets every field (tests). */
export function resetTypedFields(): void {
	typed.clear();
	notify();
}
