import {
	type RefObject,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import type { Target } from "../../shared/triage";
import { useFieldEdits } from "./fieldEdits";
import { focusLost } from "./focusField";
import type { Triage } from "./useTriage";

/**
 * Remove on an item of the triage, a piece of evidence or an ask
 * (CAR-604): it shows as being removed until the server has agreed, then
 * offers Undo; refused, it stays with why.
 */
export function useRemoval(props: {
	target: Extract<Target, { id: string }>;
	/** What it is, for Undo. */
	what: string;
	/** A kept copy of one the analysis left out. */
	kept: boolean;
	triage: Triage | null;
	/** Remove is pressed: on its way. */
	onRemoving: () => void;
	onRemoved: () => void;
	onRemoveFailed: () => void;
}) {
	const { target, triage } = props;
	const { id } = target;
	const store = useFieldEdits();
	const [removing, setRemoving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const here = useRef(true);
	useEffect(() => {
		here.current = true;
		return () => {
			here.current = false;
		};
	}, []);
	const remove = () => {
		if (!triage || removing) return;
		props.onRemoving();
		setRemoving(true);
		setError(null);
		// No kept copy of it while the server decides: it goes with its
		// drafts. A kept item is itself the copy: it goes once it is answered.
		store.removingItem(id, props.kept);
		triage
			.edit(
				{ target, removed: true },
				{ what: props.what, change: { target, restored: true } },
			)
			.then(() => {
				store.forgetItem(target.kind === "ask" ? "ask" : "value", id);
				props.onRemoved();
			})
			.catch((e: Error) => {
				store.staysItem(id);
				props.onRemoveFailed();
				if (here.current) setError(e.message);
			})
			.finally(() => here.current && setRemoving(false));
	};
	return { remove, removing, error };
}

/** The item the keyboard was on when Remove was pressed. */
interface Left {
	id: string;
	/** Its place in its list. */
	index: number;
	/** A kept copy: gone only once its removal is answered. */
	kept: boolean;
	/** The list it was in. */
	list: string;
}

/**
 * Where the keyboard goes once the item it was on is gone: to the item in
 * its place, else its list (`find`). Moved once, on the answer that takes
 * the item out, and only if nothing else has the focus by then.
 */
export function useFocusAfterRemoval(
	/** The items on the page: moves with each answer. */
	present: ReadonlySet<string>,
	root: RefObject<HTMLElement | null>,
	find: (root: HTMLElement, left: Left) => HTMLElement | null | undefined,
) {
	const after = useRef<(Left & { answered: boolean }) | null>(null);
	/** Moves with each accepted removal: the answer itself is a change to act on. */
	const [removals, setRemovals] = useState(0);
	const ids = [...present].join();
	const latest = useRef({ present, find });
	latest.current = { present, find };
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs as the items change.
	useEffect(() => {
		const left = after.current;
		// Still there: the answer isn't in. Gone: this change is the answer's.
		if (!left || latest.current.present.has(left.id)) return;
		if (left.kept && !left.answered) return;
		after.current = null;
		if (!focusLost() || !root.current) return;
		latest.current.find(root.current, left)?.focus();
	}, [ids, removals]);
	return {
		onRemoving: useCallback((left: Left) => {
			after.current = { ...left, answered: false };
		}, []),
		onRemoved: useCallback((id: string) => {
			// Only the removal the keyboard waits on: another one's answer isn't it.
			if (after.current?.id === id) after.current.answered = true;
			setRemovals((n) => n + 1);
		}, []),
		onRemoveFailed: useCallback((id: string) => {
			if (after.current?.id === id) after.current = null;
		}, []),
	};
}
