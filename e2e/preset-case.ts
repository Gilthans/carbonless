import { type CaseDef, type Files, pushPlan } from "../scripts/gallery/case";
import { CrbReview } from "../scripts/gallery/crb-api";
import type { FixtureCommit } from "../test/git-fixture";
import type { Crb, Pr, PrOptions } from "./fixtures";

/*
 * A preset case (scripts/gallery/case.ts, CAR-334) built against the fake
 * gh, as `pnpm gallery-case` builds it on GitHub: the same description,
 * the same pushes in turn, and its marks made through crb's API.
 */

/** A commit of the fixture: `files`' texts written, its nulls deleted. */
function fixtureCommit(message: string, files: Files): FixtureCommit {
	const write: Record<string, string> = {};
	const del: string[] = [];
	for (const [path, content] of Object.entries(files)) {
		if (content === null) del.push(path);
		else write[path] = content;
	}
	return { message, files: write, ...(del.length > 0 ? { delete: del } : {}) };
}

export interface BuiltCase {
	p: Pr;
	s: Crb;
	review: CrbReview;
	/** Each patch set's head, in order. */
	heads: string[];
}

/**
 * Builds `def` through patch set `upto` (all by default; marks as
 * pushPlan says): the PR on PS1, crb opened on it, then each push in turn
 * with its marks. A base that moves (a rebase) is GitHub's only: the
 * fixture's base is fixed.
 */
export async function buildCase(
	def: CaseDef,
	fixtures: {
		pr: (o: PrOptions) => Promise<Pr>;
		startCrb: () => Promise<Crb>;
	},
	upto?: number,
): Promise<BuiltCase> {
	const plan = pushPlan(def, upto);
	const [first, ...rest] = plan;
	if (!first) throw new Error("a case has a patch set");
	const base: Record<string, string> = {};
	for (const [path, content] of Object.entries(def.base.files)) {
		if (content !== null) base[path] = content;
	}
	const p = await fixtures.pr({
		base,
		files: first.head.map((c) => fixtureCommit(c.message, c.files)),
	});
	const s = await fixtures.startCrb();
	const review = new CrbReview(s.url);
	const heads = [p.head()];
	const fast = { intervalMs: 100, tries: 300 };
	await review.waitHead(p.head(), fast);
	if (first.marks.length > 0) await review.mark(p.head(), first.marks, fast);
	for (const push of rest) {
		if (push.baseMoved) {
			throw new Error(
				"a rebase onto a moved base needs GitHub: the fixture's base is fixed",
			);
		}
		const last = push.head.at(-1);
		if (!last) throw new Error(`PS${push.patchset} has no commit`);
		if (push.rewrite) {
			const files: Files = {};
			for (const c of push.head) Object.assign(files, c.files);
			p.forceHead(fixtureCommit(last.message, files));
		} else {
			p.moveHead(fixtureCommit(last.message, last.files));
		}
		heads.push(p.head());
		await review.waitHead(p.head(), fast);
		if (push.marks.length > 0) await review.mark(p.head(), push.marks, fast);
	}
	return { p, s, review, heads };
}
