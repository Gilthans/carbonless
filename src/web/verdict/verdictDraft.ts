import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import type { VerdictEvent } from "../../shared/types";

/**
 * The reviewer's verdict draft, per review: the "Include a message" text,
 * and a verdict pressed and not yet confirmed by GitHub. Kept in
 * `localStorage` (`crb:verdict:<owner>/<repo>#<number>@<review id>`, apart
 * from the reply drafts) so a reload loses neither: a verdict on its way
 * is resent then, with `retry: true` and the same client id
 * (ThreadWrites.resume), and the server finds one that landed. Per review,
 * not per PR: the server keeps a review's verdicts (its queue, the client
 * ids it sent) on that review's session, so only the review that pressed
 * may resend (another review of the PR, pinned elsewhere, would post it
 * again or refuse it as stale). Storage that throws or is missing falls
 * back to memory for the page's life.
 */

/** A verdict pressed, until GitHub has it: what every resend sends again. */
export interface VerdictSending {
	clientId: string;
	event: VerdictEvent;
	/** The message, when one was included. */
	body?: string;
	commit: string;
	attemptedAt: string;
	/** Its request has gone out at least once: a resend looks for it first. */
	sentOnce: boolean;
	/** The Next line (CAR-47): who holds the turn after it; absent, no hand-off. */
	next?: string[];
	/** With `next`: the chips taken off the line (withdrawn if pending). */
	removed?: string[];
}

export interface VerdictDraft {
	text: string;
	sending?: VerdictSending;
}

/** A verdict's name, as its button says it. */
export const VERDICT_LABEL: Record<VerdictEvent, string> = {
	APPROVE: "Approve",
	COMMENT: "Comment",
	REQUEST_CHANGES: "Request changes",
};

export const verdictKey = (
	pr: {
		owner: string;
		repo: string;
		number: number;
	},
	review: string,
) => `crb:verdict:${pr.owner}/${pr.repo}#${pr.number}@${review}`;

/**
 * Drops the PR-wide verdict entry (`crb:verdict:<owner>/<repo>#<number>`)
 * that builds before per-review keys wrote. Not moved over: which review
 * pressed it is unknown, and moving it to whichever loads first is the
 * double send the per-review key prevents. No release ever wrote it (the
 * verdict first ships with per-review keys); only branch instances did.
 */
export function dropPrWideVerdict(
	pr: { owner: string; repo: string; number: number },
	storage: () => Storage | undefined = defaultStorage,
): void {
	try {
		storage()?.removeItem(`crb:verdict:${pr.owner}/${pr.repo}#${pr.number}`);
	} catch {
		// Storage that throws keeps nothing to drop.
	}
}

const EVENTS: readonly unknown[] = [
	"APPROVE",
	"COMMENT",
	"REQUEST_CHANGES",
] satisfies VerdictEvent[];

const strings = (v: unknown) =>
	Array.isArray(v) && v.every((x) => typeof x === "string");

function isSending(value: unknown): value is VerdictSending {
	if (typeof value !== "object" || value === null) return false;
	const s = value as Partial<VerdictSending>;
	return (
		typeof s.clientId === "string" &&
		s.clientId !== "" &&
		EVENTS.includes(s.event) &&
		(s.body === undefined || typeof s.body === "string") &&
		typeof s.commit === "string" &&
		typeof s.attemptedAt === "string" &&
		typeof s.sentOnce === "boolean" &&
		(s.next === undefined || strings(s.next)) &&
		(s.removed === undefined || strings(s.removed))
	);
}

function parse(raw: string | null): VerdictDraft {
	if (!raw) return { text: "" };
	try {
		const value: unknown = JSON.parse(raw);
		if (typeof value !== "object" || value === null) return { text: "" };
		const d = value as Partial<VerdictDraft>;
		const text = typeof d.text === "string" ? d.text : "";
		return isSending(d.sending) ? { text, sending: d.sending } : { text };
	} catch {
		return { text: "" };
	}
}

function defaultStorage(): Storage | undefined {
	try {
		return globalThis.localStorage ?? undefined;
	} catch {
		return undefined;
	}
}

const EMPTY: VerdictDraft = { text: "" };

export class VerdictStore {
	readonly #storage: () => Storage | undefined;
	#key: string | null = null;
	#draft: VerdictDraft = EMPTY;
	#behind = false;
	readonly #listeners = new Set<() => void>();

	constructor(storage: () => Storage | undefined = defaultStorage) {
		this.#storage = storage;
	}

	/** Kept under `key` from now on: what's typed or sent here wins over what's stored. */
	bind(key: string): void {
		if (this.#key === key) return;
		this.#key = key;
		const stored = this.#stored() ?? EMPTY;
		const now = this.#draft;
		this.#set({
			text: now.text || stored.text,
			...((now.sending ?? stored.sending)
				? { sending: now.sending ?? stored.sending }
				: {}),
		});
	}

	get = (): VerdictDraft => this.#draft;

	/** A reload keeps it: bound, and the last write reached storage. */
	durable = (): boolean => this.#key !== null && !this.#behind;

	subscribe = (listener: () => void) => {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	};

	text = (): string => this.#draft.text;

	setText(text: string): void {
		this.#update((d) => ({ ...d, text }));
	}

	sending = (): VerdictSending | undefined => this.#draft.sending;

	/** Pressed (kept until GitHub has it), or settled (null). */
	setSending(sending: VerdictSending | null): void {
		this.#update(({ sending: _, ...d }) => (sending ? { ...d, sending } : d));
	}

	/** The verdict's request has gone out at least once. */
	markSent(clientId: string): void {
		this.#update((d) =>
			d.sending?.clientId === clientId && !d.sending.sentOnce
				? { ...d, sending: { ...d.sending, sentOnce: true } }
				: d,
		);
	}

	#stored(): VerdictDraft | null {
		if (this.#key === null) return null;
		try {
			const storage = this.#storage();
			return storage ? parse(storage.getItem(this.#key)) : null;
		} catch {
			return null;
		}
	}

	#update(change: (d: VerdictDraft) => VerdictDraft): void {
		this.#set(change(this.#draft));
	}

	#set(draft: VerdictDraft): void {
		this.#draft = draft;
		if (this.#key !== null) {
			try {
				const storage = this.#storage();
				if (!draft.text && !draft.sending) storage?.removeItem(this.#key);
				else storage?.setItem(this.#key, JSON.stringify(draft));
				this.#behind = !storage;
			} catch {
				this.#behind = true;
			}
		}
		for (const listener of this.#listeners) listener();
	}
}

const stores = new WeakMap<QueryClient, VerdictStore>();

/** The page's verdict draft, per query client. */
export function verdictDraftFor(client: QueryClient): VerdictStore {
	let store = stores.get(client);
	if (!store) {
		store = new VerdictStore();
		stores.set(client, store);
	}
	return store;
}

/** The verdict draft, as it changes. */
export function useVerdictDraft(): VerdictDraft {
	const store = verdictDraftFor(useQueryClient());
	return useSyncExternalStore(store.subscribe, store.get, store.get);
}
