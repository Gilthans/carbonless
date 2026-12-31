import type { Shown } from "../../shared/triage";

/** A value alone: what an analysis before said of it (a suggestion, an earlier score) is over. */
export const plain = <T>({ value, by, agent }: Shown<T>): Shown<T> => ({
	value,
	by,
	...(agent === undefined ? {} : { agent }),
});

/**
 * `shown`, then the items a new analysis left out of the page (not among
 * `present`) while they hold what the reviewer hasn't saved or a box they
 * have open (`held`): `strip`ped of what the analysis before said, and
 * marked older. Saved, the server keeps them too. The one rule of the
 * dimensions and the evidence.
 */
export function withKept<T extends { id: string }>(
	shown: readonly T[],
	seen: Iterable<T>,
	present: ReadonlySet<string>,
	held: (id: string) => boolean,
	strip: (item: T) => T,
): readonly T[] {
	const kept = [...seen].filter((s) => !present.has(s.id) && held(s.id));
	return [
		...shown,
		...kept.map((s) => ({ ...strip(s), older: true as const })),
	];
}
