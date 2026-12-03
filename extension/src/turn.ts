/**
 * The toolbar badge's turn count: fetching crb's answer, the state it puts
 * the icon in, and the badge text and hover title for it. Pure apart from
 * the fetch (docs/superpowers/specs/2026-12-02-extension-turn-badge-design.md,
 * "Extension: polling and state").
 */
import { TURN_PATH, type TurnAnswer } from "../../src/shared/extension";
import type { Crb, StoredTurn } from "./storage";

export type TurnState =
	/** Not connected, or polling not running: no badge, the plain title. */
	| { kind: "none" }
	/** A good answer (not pending, GitHub readable), or a kept one. */
	| { kind: "ok"; answer: TurnAnswer }
	| { kind: "loading" }
	| { kind: "unreachable" }
	| { kind: "reconnect" }
	| { kind: "unsupported" }
	| { kind: "gh-unreadable" };

export type Fetched = TurnState | { kind: "pending" };

const TURN_TIMEOUT_MS = 10_000;
/** An answer older than this says how old it is in the title. */
const STALE_MS = 3 * 60_000;

const isCount = (n: unknown) =>
	typeof n === "number" && Number.isInteger(n) && n >= 0;

export function isAnswer(v: unknown): v is TurnAnswer {
	if (typeof v !== "object" || v === null) return false;
	const a = v as Record<string, unknown>;
	return (
		isCount(a.mine) &&
		isCount(a.others) &&
		isCount(a.failed) &&
		typeof a.pending === "boolean" &&
		(a.asOf === null || typeof a.asOf === "string") &&
		(a.gh === "ok" || a.gh === "unreadable")
	);
}

/** Asks the connected crb for the count; every failure is a state, none throws. */
export async function fetchTurn(
	crb: Crb,
	fetchFn: typeof fetch = fetch,
	timeoutMs = TURN_TIMEOUT_MS,
): Promise<Fetched> {
	const query = crb.key === null ? "" : `?key=${encodeURIComponent(crb.key)}`;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetchFn(`${crb.origin}${TURN_PATH}${query}`, {
			credentials: "omit",
			signal: controller.signal,
		});
		if (res.status === 401) return { kind: "reconnect" };
		if (res.status === 404) return { kind: "unsupported" };
		if (!res.ok) return { kind: "unreachable" };
		const body: unknown = await res.json();
		if (!isAnswer(body)) return { kind: "unreachable" };
		if (body.gh === "unreadable") return { kind: "gh-unreadable" };
		if (body.pending) return { kind: "pending" };
		return { kind: "ok", answer: body };
	} catch {
		return { kind: "unreachable" };
	} finally {
		clearTimeout(timer);
	}
}

const total = (a: TurnAnswer) => a.mine + a.others;

/**
 * The state after an answer, what to keep for the next one and whether the
 * bloom plays: only on a rise between two consecutive good answers. A
 * pending answer keeps the last answer on show, even after a non-good
 * state (and `good` as it was, so the next good one never pops), else it
 * is loading. Any other non-good state leaves the badge empty.
 */
export function nextTurn(
	prev: StoredTurn | null,
	got: Fetched,
): { state: TurnState; store: StoredTurn | null; pop: boolean } {
	if (got.kind === "pending") {
		if (prev)
			return {
				state: { kind: "ok", answer: prev.answer },
				store: prev,
				pop: false,
			};
		return { state: { kind: "loading" }, store: prev, pop: false };
	}
	if (got.kind === "ok")
		return {
			state: got,
			store: { answer: got.answer, good: true },
			// Not when a repo has just come back (fewer failed): its rows are
			// not news.
			pop:
				!!prev?.good &&
				total(got.answer) > total(prev.answer) &&
				got.answer.failed >= prev.answer.failed,
		};
	return {
		state: got,
		store: prev ? { answer: prev.answer, good: false } : null,
		pop: false,
	};
}

export function turnBadgeText(state: TurnState): string {
	if (state.kind !== "ok") return "";
	const n = total(state.answer);
	return n === 0 ? "" : n > 9 ? "9+" : String(n);
}

const PLAIN = "Open in crb";

export function turnTitle(state: TurnState, now: number): string {
	switch (state.kind) {
		case "none":
		case "unsupported":
			return PLAIN;
		case "loading":
			return `${PLAIN} · loading your turn…`;
		case "unreachable":
			return "crb isn't reachable";
		case "reconnect":
			return "Reconnect in crb's settings";
		case "gh-unreadable":
			return "crb can't read GitHub";
		case "ok": {
			const a = state.answer;
			const parts = [
				a.mine > 0 ? `${a.mine} of yours` : "",
				a.others > 0 ? `${a.others} to review` : "",
			].filter(Boolean);
			let title = parts.length ? `Your turn: ${parts.join(", ")}` : PLAIN;
			if (a.failed > 0)
				title += ` · ${a.failed} repo${a.failed === 1 ? "" : "s"} couldn't be read`;
			const at = a.asOf === null ? Number.NaN : Date.parse(a.asOf);
			if (now - at > STALE_MS)
				title += ` · checked ${Math.floor((now - at) / 60_000)} min ago`;
			return title;
		}
	}
}
