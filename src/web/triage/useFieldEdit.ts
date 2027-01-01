import { useQueryClient } from "@tanstack/react-query";
import {
	type FocusEvent,
	type PointerEvent,
	useRef,
	useSyncExternalStore,
} from "react";
import type { Score, Shown, Target, TargetField } from "../../shared/triage";
import { cleanValue, editProblem } from "../../shared/triageLimits";
import { afterPress } from "./afterPress";
import { type FieldEdits, fieldEditsFor, fieldKey } from "./fieldEdits";
import { changeTo, type EditTriage } from "./useTriage";

/** A field of the triage, and how it is saved. */
interface Field<T extends string | Score> {
	shown: Shown<T>;
	target: Target;
	field: TargetField;
	/** What it is, for Undo. */
	what: string;
	/** Absent: it can't be edited here. */
	edit: EditTriage | undefined;
}

/** Sends what the store holds of a field, if that changes anything. False: refused here, and it stays. */
export function saveField<T extends string | Score>(
	store: FieldEdits,
	{ shown, target, field, what, edit }: Field<T>,
): boolean {
	const key = fieldKey(target, field);
	const clean = (value: T): T => cleanValue(target, field, value);
	const value = clean((store.get(key).draft as T | null) ?? shown.value);
	if (value === ((store.pending(key) as T | undefined) ?? shown.value)) {
		// The draft is what was sent, as it was: its answer takes its place.
		store.drop(key);
		return true;
	}
	const problem = editProblem(target, field, value);
	if (problem || !edit) {
		store.refuse(key, `Not saved: ${problem ?? "it can't be edited here"}`);
		return false;
	}
	store.send(key, {
		target,
		field,
		change: changeTo(target, field, shown, value),
		value,
		clean: (draft) => clean(draft as T),
		shown,
		what,
		edit,
	});
	return true;
}

/**
 * A field of the triage as the reviewer changes it (CAR-604), whatever
 * control it has: what to show, and the saves. The state is the store's
 * (fieldEdits.ts), so it outlives the control.
 */
export function useFieldEdit<T extends string | Score>(props: Field<T>) {
	const { shown, target, field } = props;
	const store = fieldEditsFor(useQueryClient());
	const key = fieldKey(target, field);
	const read = () => store.get(key);
	const state = useSyncExternalStore(store.subscribe, read, read);
	const clean = (value: T): T => cleanValue(target, field, value);
	/** What the server has, or will once the save out is in. */
	const standing = () => (store.pending(key) as T | undefined) ?? shown.value;
	const now = () => (read().draft as T | null) ?? shown.value;
	return {
		state,
		/** What the control holds. */
		value: (state.draft as T | null) ?? shown.value,
		/** Whether what it holds is, or would be, the reviewer's own. */
		byHand:
			state.draft === null
				? shown.by === "human"
				: "value" in changeTo(target, field, shown, clean(state.draft as T)),
		clean,
		/** Holds `value`, not sent. */
		change: (value: T) => {
			const { out, error } = read();
			store.set(key, {
				draft: !out && value === shown.value ? null : value,
				error: out ? error : null,
			});
		},
		/** Whether what it holds differs from what the server has or is about to. */
		changed: () => clean(now()) !== standing(),
		/** Sends what it holds, if that changes anything. False: refused here, and it stays. */
		save: (): boolean => saveField(store, props),
		/** Gives up what it holds for what the server has or is about to. */
		drop: () => store.drop(key),
		setOpen: (open: boolean) => store.set(key, { open }),
		read,
	};
}

/**
 * For what holds a control's own buttons: `onLeave` once the focus goes
 * out of it. Some browsers (Safari) give a pressed button no focus, so a
 * press inside blurs the control with nowhere to go: that is no leaving.
 * There the container itself takes the focus (`tabIndex`), so that a later
 * press outside is seen as one.
 */
export function useLeave(onLeave: () => void) {
	const pressed = useRef(false);
	return {
		tabIndex: -1,
		onPointerDownCapture: (_: PointerEvent) => {
			pressed.current = true;
			afterPress(() => {
				pressed.current = false;
			});
		},
		onBlur: (e: FocusEvent<HTMLElement>) => {
			if (e.currentTarget.contains(e.relatedTarget)) return;
			if (pressed.current && e.relatedTarget === null) return;
			// The window lost the focus, not the control.
			if (document.activeElement === e.target) return;
			onLeave();
		},
	};
}
