import type { ShownAsk, TriageView } from "../../shared/triage";
import type { EditTriage } from "./useTriage";

/** An ask the reviewer added that the server doesn't hold yet. */
export interface NewAsk {
	key: number;
	/** As it is sent (cleaned). */
	text: string;
	/** Why it was refused; null while it is on its way. */
	error: string | null;
	/** Its id once the server has it, null when refused. Never rejects. */
	sent: Promise<string | null>;
	/** The asks on the page when it was sent: it is none of them. */
	before: ReadonlySet<string>;
}

/**
 * The asks just added, until the server's answer shows them (CAR-604):
 * each a bubble of its own at once, so the box is free for the next one and
 * nothing typed waits on a save. A refused one stays, with why, to be sent
 * again or taken out.
 */
export class NewAsks {
	#list: readonly NewAsk[] = [];
	#keys = 0;
	/** Ids already matched with one of them: two asks may read the same. */
	readonly #matched = new Set<string>();

	constructor(private readonly changed: () => void) {}

	get list(): readonly NewAsk[] {
		return this.#list;
	}

	/** Those `asks` doesn't show yet: an answer may be on the page a moment before its ask is let go. */
	waiting(asks: readonly ShownAsk[]): readonly NewAsk[] {
		const taken = new Set(this.#matched);
		return this.#list.filter((a) => {
			const there = this.#match(a, asks, taken);
			if (there) taken.add(there);
			return !there;
		});
	}

	/** Sends `text`; `before`: the asks on the page now. */
	add(text: string, before: readonly ShownAsk[], edit: EditTriage): void {
		this.#send(++this.#keys, text, before, edit);
	}

	/** Sends a refused one again, in its place. */
	again(key: number, before: readonly ShownAsk[], edit: EditTriage): void {
		const ask = this.#list.find((a) => a.key === key);
		if (ask && ask.error !== null) this.#send(key, ask.text, before, edit);
	}

	drop(key: number): void {
		this.#list = this.#list.filter((a) => a.key !== key);
		this.changed();
	}

	#send(
		key: number,
		text: string,
		before: readonly ShownAsk[],
		edit: EditTriage,
	): void {
		const ask: NewAsk = {
			key,
			text,
			error: null,
			before: new Set(before.map((k) => k.id)),
			sent: edit({ target: { kind: "ask" }, added: true, value: text }).then(
				(view: TriageView) => {
					const id = this.#match(ask, view.asks, this.#matched);
					if (id) this.#matched.add(id);
					this.drop(key);
					return id ?? null;
				},
				(error: Error) => {
					this.#put({ ...ask, error: error.message });
					return null;
				},
			),
		};
		this.#put(ask);
	}

	#put(ask: NewAsk): void {
		const known = this.#list.some((a) => a.key === ask.key);
		this.#list = known
			? this.#list.map((a) => (a.key === ask.key ? ask : a))
			: [...this.#list, ask];
		this.changed();
	}

	#match(
		ask: NewAsk,
		asks: readonly ShownAsk[],
		taken: ReadonlySet<string>,
	): string | undefined {
		if (ask.error !== null) return undefined;
		return asks.find(
			(k) =>
				k.added &&
				!ask.before.has(k.id) &&
				!taken.has(k.id) &&
				k.text.value === ask.text,
		)?.id;
	}
}
