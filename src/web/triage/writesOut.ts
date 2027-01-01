import type { QueryClient } from "@tanstack/react-query";
import type { TriageView } from "../../shared/triage";
import type { Change, Decision } from "./useTriage";

/** A write of the reviewer's to the triage that has no answer yet. */
export interface WriteOut {
	what: Change | Decision;
	/** The text an Undo brings back (Undoable). */
	reads?: string;
	/** The triage as it is after it; rejects when refused. */
	answer: Promise<TriageView>;
}

const outs = new WeakMap<QueryClient, Set<WriteOut>>();

/** Keeps a write among those out until its answer is in. */
export function trackWrite(client: QueryClient, write: WriteOut): void {
	const out = outs.get(client) ?? new Set();
	outs.set(client, out);
	out.add(write);
	const over = () => out.delete(write);
	write.answer.then(over, over);
}

/** Every write out, in the order they were pressed: the server takes them so. */
export const writesOut = (client: QueryClient): readonly WriteOut[] => [
	...(outs.get(client) ?? []),
];
