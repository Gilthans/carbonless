import {
	type AttentionHolder,
	type AttentionKind,
	type Opinion,
	type PrAttention,
	reasonText,
} from "../../shared/attention.js";
import type { PrFacts, ReviewState } from "../home/facts.js";

/**
 * A PR's attention set from GitHub's facts (spec: "The rules"). Pure and
 * the same for every viewer: ordering the viewer first is the page's job.
 * Only review requests, reviews, draft and PR state count; bots never
 * hold and their events are ignored; logins compare case-insensitively.
 * An open PR's set is never empty (the author is the default), and every
 * pending request GitHub lists is in it, whatever the window held.
 */
export function foldAttention(pr: PrFacts): PrAttention {
	const author = pr.author.login;
	const key = (login: string) => login.toLowerCase();
	const isAuthor = (login: string) => key(login) === key(author);
	const botSet = new Set(pr.bots.map(key));
	const isBot = (login: string) =>
		botSet.has(key(login)) || /\[bot\]$/i.test(login);
	const teams = new Set(pr.requested.teams.map(key));

	const holders = new Map<string, AttentionHolder>();
	const put = (
		login: string,
		kind: AttentionKind,
		by: string,
		since: string | null,
		team: boolean,
	) => {
		holders.delete(key(login));
		holders.set(key(login), {
			login,
			kind,
			reason: reasonText(kind, by),
			since,
			...(team ? { team: true as const } : {}),
		});
	};
	/** Its reason changed, its place kept. */
	const replace = (
		login: string,
		kind: AttentionKind,
		since: string | null,
	) => {
		const was = holders.get(key(login));
		if (was)
			holders.set(key(login), {
				...was,
				kind,
				reason: reasonText(kind),
				since,
			});
	};
	/** Logins (and teams) with a request event or a review in the window. */
	const seen = new Set<string>();
	let everRequested = false;
	const leave = (login: string) => holders.delete(key(login));
	// The author holds from the start (the default holder) and leaves only
	// by their own request (spec: rule 3, anti-goal "a turn lost as a side
	// effect"). `byDefault`: they hold as the default, since `defaultSince`
	// (null: from the start); their reason is settled at the end.
	let byDefault = true;
	let defaultSince: string | null = null;
	put(author, "request-review", "", null, false);
	/** Whoever left last, the author takes the turn. */
	const fallBack = (at: string) => {
		if (holders.size > 0) return;
		put(author, "request-review", "", at, false);
		byDefault = true;
		defaultSince = at;
	};

	for (const e of pr.attentionEvents) {
		if (e.byBot || isBot(e.by)) continue;
		if (e.type === "requested") {
			if (isBot(e.who) || isAuthor(e.who)) continue;
			// Asking for your own review again keeps your turn; a first ask
			// of your own (volunteering) reads as any request.
			const again = seen.has(key(e.who));
			const kind: AttentionKind =
				key(e.by) === key(e.who) && again
					? "kept"
					: again
						? "rerequested"
						: "requested";
			seen.add(key(e.who));
			everRequested = true;
			put(e.who, kind, e.by, e.at, e.team);
			// The author asking for review hands the PR off.
			if (isAuthor(e.by)) leave(author);
		} else if (e.type === "request-removed") {
			if (isBot(e.who)) continue;
			seen.add(key(e.who));
			leave(e.who);
		} else if (e.type === "review") {
			if (isAuthor(e.by)) continue;
			seen.add(key(e.by));
			const kind = handOff(e.state, e.summary);
			if (!kind) continue;
			leave(e.by);
			put(author, kind, e.by, e.at, false);
			byDefault = false;
		}
		fallBack(e.at);
	}

	// The reviews window may start later than the requests one: a holder
	// asked before it, whom GitHub no longer lists, may have handed back by
	// a review it doesn't hold. The author stays too ("author"): a short
	// window adds people, never loses them.
	const from = pr.reviewsFrom ? Date.parse(pr.reviewsFrom) : Number.NaN;
	const listed = new Set(
		[...pr.requested.users, ...pr.requested.teams].map(key),
	);
	if (
		Number.isFinite(from) &&
		!holders.has(key(author)) &&
		[...holders.values()].some(
			(h) =>
				REQUEST_KINDS.has(h.kind) &&
				h.since !== null &&
				Date.parse(h.since) < from &&
				!listed.has(key(h.login)),
		)
	) {
		put(author, "author", "", null, false);
		byDefault = false;
	}

	const reviewers = reviewersOf(pr, holders, isAuthor, isBot, teams);
	const base = {
		author,
		reviewers,
		state: pr.state,
		draft: pr.draft,
		// Their avatars, for the page's (CAR-529).
		people: pr.people,
	};
	if (pr.state !== "OPEN") return { ...base, holders: [] };
	if (pr.draft) {
		return {
			...base,
			holders: [{ login: author, kind: "draft", reason: "draft", since: null }],
		};
	}

	// The invariant: every pending request GitHub lists holds.
	for (const login of pr.requested.users) {
		if (isBot(login) || isAuthor(login) || holders.has(key(login))) continue;
		put(login, "pending", "", null, false);
	}
	for (const team of pr.requested.teams) {
		if (holders.has(key(team))) continue;
		put(team, "pending", "", null, true);
	}

	const held = holders.get(key(author));
	if (held && byDefault) {
		// Beside someone else, the default author is just that ("author");
		// alone, it's theirs to ask for a review, or nobody else holds.
		replace(
			author,
			holders.size > 1
				? "author"
				: everRequested || reviewers.length > 0
					? "nobody-else"
					: "request-review",
			defaultSince,
		);
	}
	if (
		held &&
		reviewers.length > 0 &&
		reviewers.every((r) => r.opinion === "approved")
	) {
		replace(author, "merge", held.since);
	}
	return { ...base, holders: [...holders.values()] };
}

/** The holder kind a review by someone else gives the author; null: no hand-off. */
function handOff(state: ReviewState, summary: boolean): AttentionKind | null {
	switch (state) {
		case "APPROVED":
			return "approved";
		case "CHANGES_REQUESTED":
			return "changes-requested";
		case "DISMISSED":
			return "reviewed";
		case "COMMENTED":
			// A reply or a single inline comment is a summary-less COMMENTED.
			return summary ? "commented" : null;
	}
}

const REQUEST_KINDS: ReadonlySet<AttentionKind> = new Set([
	"requested",
	"rerequested",
	"kept",
	"pending",
]);

const OPINIONS: Record<ReviewState, Opinion> = {
	APPROVED: "approved",
	CHANGES_REQUESTED: "changes-requested",
	COMMENTED: "commented",
	DISMISSED: "dismissed",
};

/**
 * Everyone requested (by GitHub, or holding by a request in the fold) or
 * who reviewed, but the author and bots, with their latest opinion: a
 * pending request wins over an earlier review.
 */
function reviewersOf(
	pr: PrFacts,
	holders: ReadonlyMap<string, AttentionHolder>,
	isAuthor: (login: string) => boolean,
	isBot: (login: string) => boolean,
	teams: ReadonlySet<string>,
): PrAttention["reviewers"] {
	const out = new Map<string, PrAttention["reviewers"][number]>();
	const requested = new Set(
		[
			...pr.requested.users,
			...pr.requested.teams,
			...[...holders.values()]
				.filter((h) => REQUEST_KINDS.has(h.kind))
				.map((h) => h.login),
		].map((l) => l.toLowerCase()),
	);
	const add = (login: string) => {
		const k = login.toLowerCase();
		if (out.has(k) || isAuthor(login) || isBot(login)) return;
		const team = teams.has(k) || holders.get(k)?.team === true;
		const state = pr.opinions[k];
		const opinion: Opinion = requested.has(k)
			? "requested"
			: state
				? OPINIONS[state]
				: "commented";
		out.set(k, { login, opinion, ...(team ? { team: true as const } : {}) });
	};
	for (const h of holders.values()) {
		if (REQUEST_KINDS.has(h.kind)) add(h.login);
	}
	for (const login of pr.requested.users) add(login);
	for (const team of pr.requested.teams) add(team);
	for (const login of pr.reviewers) add(login);
	return [...out.values()];
}
