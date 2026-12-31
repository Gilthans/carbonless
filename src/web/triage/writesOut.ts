import type { QueryClient } from "@tanstack/react-query";
import type { DecideInput, EditInput, TriageView } from "../../shared/triage";

/** A write of the reviewer's to the triage that has no answer yet. */
interface WriteOut {
	target: EditInput["target"] | DecideInput["target"];
	/** The triage as it is after it; rejects when refused. */
	answer: Promise<TriageView>;
}

const outs = new WeakMap<QueryClient, Set<WriteOut>>();

/** Keeps `answer` among the writes out until it is in. */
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
