import type { Target } from "../../shared/triage";

/** A field's name on the page: what holds its control carries it (`data-triage-field`). */
export const fieldName = (target: Target, field: string): string =>
	`${groupKind(target)}:${"id" in target ? target.id : ""}:${field}`;

/** An evidence item keeps its fields when it moves to the other side: both are `value`. */
export const groupKind = ({ kind }: Target): string =>
	kind === "safety" ? "value" : kind;

/** Whether the focus is nowhere: what held it has gone. */
export const focusLost = (): boolean =>
	document.activeElement === null || document.activeElement === document.body;

const onPage = (el: HTMLElement) => !el.closest("[hidden], [inert]");

/**
 * Puts the keyboard on a field's control (its box, its pencil, the score
 * picked), or on its dimension's tile while its details are closed.
 */
export function focusField(target: Target, field: string): void {
	const find = (attribute: string, value: string) =>
		[...document.querySelectorAll<HTMLElement>(`[${attribute}]`)].find(
			(el) => el.getAttribute(attribute) === value && onPage(el),
		);
	const control = find(
		"data-triage-field",
		fieldName(target, field),
	)?.querySelector<HTMLElement>(
		"textarea:not([hidden]), [data-field-edit], input:checked",
	);
	const tile = "id" in target ? find("data-triage-tile", target.id) : undefined;
	(control ?? tile)?.focus();
}
