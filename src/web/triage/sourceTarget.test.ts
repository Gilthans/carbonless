import { describe, expect, it } from "vitest";
import type { ArtifactFileView } from "../../shared/artifacts";
import { type Source, type SourceLink, sourceKey } from "../../shared/triage";
import {
	type Fact,
	hasPendingLinks,
	type SourceAt,
	type SourceFacts,
	sourceTarget,
} from "./sourceTarget";

const H1 = "1".repeat(40);
const H2 = "2".repeat(40);
const H3 = "3".repeat(40);
const B1 = "a".repeat(40);
const B2 = "b".repeat(40);
const NOW: SourceAt = {
	head: H3,
	base: B1,
	older: false,
	patchset: null,
	kept: false,
};
const ready = <T>(value: T): Fact<T> => ({ state: "ready", value });
const PENDING: Fact<never> = { state: "pending" };

const artifact = (
	path: string,
	index: number,
	sides: { before?: boolean; after?: boolean },
) =>
	({
		index,
		path: `Review Artifacts/${path}`,
		artifact: {
			path,
			before: sides.before ? { side: "base" } : null,
			after: sides.after ? { side: "head" } : null,
		},
	}) as unknown as ArtifactFileView;

const facts = (
	over: Partial<SourceFacts> = {},
	links: Record<string, SourceLink> = {},
): SourceFacts => ({
	diff: ready({
		paths: new Set(["src/metrics.ts", "src/a b/x.test.ts"]),
		shownPaths: new Set(["src/metrics.ts", "src/a b/x.test.ts"]),
		patchsets: [
			{ number: 1, head: H1 },
			{ number: 2, head: H2 },
			{ number: 3, head: H3 },
		],
		currentHead: H3,
		shownHead: H3,
	}),
	prUrl: ready("https://github.com/acme/widget/pull/7"),
	artifacts: ready({
		revision: "rev1",
		importing: false,
		githubError: null,
		files: [
			artifact("perf/failure-rate.png", 1_000_001, {
				before: true,
				after: true,
			}),
			artifact("perf/old-only.png", 1_000_002, { before: true }),
			artifact("perf/report.md", 1_000_003, { after: true }),
		],
	}),
	links,
	...over,
});
const of = (source: Source, at = NOW, f = facts()) =>
	sourceTarget(source, at, f);

describe("sourceTarget: a file of the diff", () => {
	it("opens its lines in Files changed, naming the comparison (the head's patch set)", () => {
		const t = of({ file: "src/metrics.ts", range: [12, 58] });
		expect(t).toMatchObject({
			kind: "file",
			state: "ready",
			label: "metrics.ts:12–58",
			lead: "metrics.ts",
			tail: ":12–58",
			search: {
				path: "src/metrics.ts",
				line: 12,
				side: "RIGHT",
				end: 58,
				ps: 3,
				// The diff the agent read, not what changed since patch set 2.
				from: "branch",
			},
			older: false,
		});
	});

	it("without lines the file's top; one line has no end", () => {
		expect(of({ file: "src/metrics.ts" })).toMatchObject({
			label: "metrics.ts",
			tail: "",
			search: { path: "src/metrics.ts", ps: 3 },
		});
		expect(of({ file: "src/metrics.ts", range: [5, 5] })).toMatchObject({
			tail: ":5",
			search: { line: 5 },
		});
	});

	it("a review head that is no patch set is named as a head", () => {
		const f = facts();
		const diff = f.diff.state === "ready" ? f.diff.value : null;
		const t = of(
			{ file: "src/metrics.ts" },
			{ ...NOW, head: H3 },
			{
				...f,
				diff: ready({
					...(diff as object),
					patchsets: [],
					currentHead: H3,
				} as never),
			},
		);
		expect((t as { search: object }).search).toEqual({
			path: "src/metrics.ts",
			head: H3,
			from: "branch",
		});
	});

	it("of two patch sets of one head (a retarget), the one on the analysis's merge base; on neither, the newest", () => {
		const f = facts();
		if (f.diff.state === "ready") {
			f.diff.value.patchsets = [
				{ number: 1, head: H3, mergeBase: B1 },
				{ number: 2, head: H3, mergeBase: B2 },
			];
		}
		const ps = (base: string, over: Partial<SourceAt> = {}) => {
			const t = of({ file: "src/metrics.ts" }, { ...NOW, base, ...over }, f);
			return (t as { search: { ps?: number } }).search.ps;
		};
		expect(ps(B1)).toBe(1);
		expect(ps(B2)).toBe(2);
		expect(ps(B1, { older: true, patchset: 1 })).toBe(1);
		expect(ps("c".repeat(40))).toBe(2);
	});

	it("of an earlier push that is a patch set: at that patch set, not the one last viewed", () => {
		const t = of(
			{ file: "src/metrics.ts", range: [1, 2] },
			{ ...NOW, head: H2, older: true, patchset: 2 },
		);
		expect(t).toMatchObject({
			search: { ps: 2, from: "branch" },
			older: false,
		});
	});

	it("of an earlier push that is none, or kept from one: the current head, marked", () => {
		for (const at of [
			{ ...NOW, head: H1, older: true },
			{ ...NOW, kept: true },
			{ ...NOW, head: H2, older: true, patchset: 2, kept: true },
		]) {
			const t = of({ file: "src/metrics.ts" }, at);
			expect(t).toMatchObject({
				older: true,
				search: { ps: 3, from: "branch" },
			});
		}
	});
});

describe("sourceTarget: a head past the patch set Files changed shows", () => {
	/** The review is on patch set 2; the triage's head is H3, no patch set yet. */
	const past = facts({
		diff: ready({
			paths: new Set(["src/later.ts"]),
			shownPaths: new Set(["src/metrics.ts"]),
			patchsets: [
				{ number: 1, head: H1 },
				{ number: 2, head: H2 },
			],
			currentHead: H3,
			shownHead: H2,
		}),
	});
	const now: SourceAt = { ...NOW, head: H3 };

	it("a file of that head's diff opens at it, never at the patch set", () => {
		const t = of({ file: "src/later.ts", range: [2, 2] }, now, past);
		expect(t).toMatchObject({
			search: { path: "src/later.ts", line: 2, head: H3 },
			older: false,
		});
		expect((t as { search: object }).search).not.toHaveProperty("ps");
	});

	it("a file only the patch set changes opens on GitHub at that head", () => {
		const t = of({ file: "src/metrics.ts" }, now, past);
		expect(t).toMatchObject({
			github: `https://github.com/acme/widget/blob/${H3}/src/metrics.ts`,
		});
	});

	it("the patch set's own analysis, older now, opens at the patch set, by its files", () => {
		const at: SourceAt = { ...NOW, head: H2, older: true, patchset: 2 };
		expect(of({ file: "src/metrics.ts" }, at, past)).toMatchObject({
			search: { path: "src/metrics.ts", ps: 2 },
			older: false,
		});
	});

	it("one of an earlier push that is no patch set opens at that head, marked", () => {
		const at: SourceAt = { ...NOW, head: "4".repeat(40), older: true };
		expect(of({ file: "src/later.ts" }, at, past)).toMatchObject({
			search: { path: "src/later.ts", head: H3 },
			older: true,
		});
	});
});

describe("sourceTarget: once the PR is over, the review on patch set 1", () => {
	/** The last analysis is of H3, which no patch set has; or of a patch set. */
	const over = (sourcesHead: string, paths = ["a.ts"]) =>
		facts({
			diff: ready({
				paths: new Set(paths),
				shownPaths: new Set(["a.ts"]),
				patchsets: [
					{ number: 1, head: H1 },
					{ number: 2, head: H2 },
				],
				currentHead: sourcesHead,
				shownHead: H1,
			}),
		});
	const lines: Source = { file: "a.ts", range: [120, 130] };
	const at = (over: Partial<SourceAt> = {}): SourceAt => ({ ...NOW, ...over });

	it("opens at the analysis's own head, and says which", () => {
		for (const older of [false, true]) {
			const t = of(lines, at({ older }), over(H3));
			expect(t).toMatchObject({
				search: { path: "a.ts", line: 120, end: 130, head: H3 },
				older: false,
			});
			expect((t as { search: object }).search).not.toHaveProperty("ps");
			expect(t.tip).toBe("a.ts, lines 120–130, at 3333333");
		}
	});

	it("at its patch set when it is one", () => {
		const t = of(lines, at({ head: H2, patchset: 2 }), over(H2));
		expect(t).toMatchObject({ search: { ps: 2 }, older: false });
		expect(t.tip).toBe("a.ts, lines 120–130, at patch set 2");
	});

	it("on GitHub at that commit when Files changed has no diff of it there (a merge commit took it in)", () => {
		const t = of(lines, at(), over(H3, []));
		expect(t).toMatchObject({
			github: `https://github.com/acme/widget/blob/${H3}/a.ts#L120-L130`,
		});
		expect(t.tip).not.toMatch(/doesn't change/);
		expect(t.tip).toContain("on GitHub at 3333333");
	});

	it("on GitHub too when that push's files couldn't be read, which is what it says", () => {
		const f = over(H3, []);
		if (f.diff.state === "ready") f.diff.value.pathsFailed = true;
		for (const kept of [false, true]) {
			const t = of(lines, at({ kept }), f);
			expect((t as { github?: string }).github).toContain(`/blob/${H3}/a.ts`);
			expect(t.tip).toBe(
				"a.ts, lines 120–130: that push's files couldn't be read. Opens it on GitHub at 3333333",
			);
		}
	});

	it("an item kept from an earlier analysis is marked, and says where it opens", () => {
		const t = of(lines, at({ kept: true }), over(H3));
		expect(t).toMatchObject({ search: { head: H3 }, older: true });
		expect(t.tip).toBe(
			"a.ts, lines 120–130, of an earlier push, shown at 3333333",
		);
	});
});

describe("sourceTarget: a file the PR doesn't change", () => {
	it("opens on GitHub at the analyzed head, every path segment encoded, the tooltip says it isn't changed", () => {
		const t = of(
			{ file: "docs/a b/c?d#e&f.md", range: [3, 9] },
			{ ...NOW, head: H2 },
		);
		expect(t).toMatchObject({
			kind: "file",
			state: "ready",
			github: `https://github.com/acme/widget/blob/${H2}/docs/a%20b/c%3Fd%23e%26f.md?plain=1#L3-L9`,
		});
		expect((t as { search?: unknown }).search).toBeUndefined();
		expect(t.tip).toMatch(/doesn't change/);
	});

	it("for an analysis of an earlier push, or an item kept from one, the tooltip doesn't claim the PR never changed it", () => {
		for (const at of [
			{ ...NOW, head: H2, older: true, patchset: 2 },
			{ ...NOW, kept: true },
		]) {
			const t = of({ file: "docs/old.md" }, at);
			expect(t.tip).not.toMatch(/doesn't change/);
			expect(t.tip).toMatch(/isn't in the current diff/);
			expect((t as { github?: string }).github).toContain("/blob/");
		}
	});

	it("claims neither while the files, or the PR's address, are unread; a failed read says why", () => {
		for (const over of [{ diff: PENDING }, { prUrl: PENDING }]) {
			const t = of({ file: "docs/x.md" }, NOW, facts(over));
			expect(t).toMatchObject({ state: "pending" });
			expect((t as { github?: unknown }).github).toBeUndefined();
			expect((t as { search?: unknown }).search).toBeUndefined();
		}
		const t = of(
			{ file: "src/metrics.ts" },
			NOW,
			facts({ diff: { state: "failed", reason: "no session" } }),
		);
		expect(t).toMatchObject({ state: "failed", reason: "no session" });
	});

	it("a PR address that is no GitHub pull page gives no link", () => {
		const t = of(
			{ file: "docs/x.md" },
			NOW,
			facts({ prUrl: ready("javascript:alert(1)") }),
		);
		expect(t).toMatchObject({ state: "missing" });
		expect((t as { github?: unknown }).github).toBeUndefined();
	});
});

describe("sourceTarget: an artifact", () => {
	it("opens as an artifact by its attached path; an image has its own bytes as the thumbnail", () => {
		const t = of({ artifact: "perf/failure-rate.png", side: "head" });
		expect(t).toMatchObject({
			kind: "artifact",
			state: "ready",
			label: "failure-rate.png",
			// One the push didn't change is only in the full diff.
			search: { path: "perf/failure-rate.png", artifact: true, from: "branch" },
			thumb: { state: "ready" },
		});
		expect((t as { thumb: { src?: string } }).thumb.src).toMatch(
			/\/api\/files\/1000001\/blob\?.*revision=rev1.*side=new/,
		);
	});

	it("the base side is the old bytes; no side is the head's, else the base's", () => {
		const src = (s: Source) => (of(s) as { thumb: { src?: string } }).thumb.src;
		expect(src({ artifact: "perf/failure-rate.png", side: "base" })).toContain(
			"side=old",
		);
		expect(src({ artifact: "perf/failure-rate.png" })).toContain("side=new");
		expect(src({ artifact: "perf/old-only.png" })).toContain("side=old");
	});

	it("a file that is no image has no thumbnail slot at all", () => {
		expect(
			(of({ artifact: "perf/report.md" }) as { thumb: unknown }).thumb,
		).toBeNull();
	});

	it("GitHub's artifacts that couldn't be read are failed with the reason, never 'not among the artifacts'", () => {
		const f = facts({
			artifacts: ready({
				revision: "r",
				importing: false,
				githubError: "GitHub answered 502",
				files: [],
			}),
		});
		expect(of({ artifact: "perf/x.png" }, NOW, f)).toMatchObject({
			state: "failed",
			reason: "GitHub answered 502",
			thumb: { state: "failed" },
		});
		// One that is among the files is found whatever GitHub's import says.
		const found = facts({
			artifacts: ready({
				revision: "r",
				importing: false,
				githubError: "GitHub answered 502",
				files: [artifact("perf/x.png", 1_000_009, { after: true })],
			}),
		});
		expect(of({ artifact: "perf/x.png" }, NOW, found)).toMatchObject({
			state: "ready",
		});
	});

	it("pending while the artifacts are read, and while GitHub's are imported; missing once they are in without it", () => {
		expect(
			of(
				{ artifact: "perf/failure-rate.png" },
				NOW,
				facts({ artifacts: PENDING }),
			),
		).toMatchObject({
			state: "pending",
			thumb: { state: "pending" },
		});
		const importing = facts({
			artifacts: ready({
				revision: "r",
				importing: true,
				githubError: null,
				files: [],
			}),
		});
		expect(of({ artifact: "perf/x.png" }, NOW, importing)).toMatchObject({
			state: "pending",
		});
		const done = facts({
			artifacts: ready({
				revision: "r",
				importing: false,
				githubError: null,
				files: [],
			}),
		});
		expect(of({ artifact: "perf/x.png" }, NOW, done)).toMatchObject({
			state: "missing",
		});
		expect(
			of(
				{ artifact: "perf/x.png" },
				NOW,
				facts({ artifacts: { state: "failed", reason: "boom" } }),
			),
		).toMatchObject({ state: "failed", reason: "boom" });
	});
});

describe("sourceTarget: a check, by what the server read", () => {
	const key = (check: string) => sourceKey({ check });
	it("its state and its page when it has an http(s) one", () => {
		const f = facts(
			{},
			{
				[key("e2e")]: {
					state: "found",
					check: { status: "passing", url: "https://ci.example/7" },
				},
				[key("build")]: { state: "found", check: { status: "pending" } },
				[key("lint")]: {
					state: "found",
					check: { status: "failing", url: "javascript:alert(1)" },
				},
			},
		);
		expect(of({ check: "e2e" }, NOW, f)).toMatchObject({
			kind: "check",
			state: "ready",
			status: "passing",
			href: "https://ci.example/7",
		});
		expect(of({ check: "build" }, NOW, f)).toMatchObject({
			status: "pending",
			href: undefined,
		});
		const lint = of({ check: "lint" }, NOW, f);
		expect(lint).toMatchObject({ status: "failing" });
		expect((lint as { href?: string }).href).toBeUndefined();
	});

	it("pending, failed with its reason, and missing are three things", () => {
		const f = facts(
			{},
			{
				[key("p")]: { state: "pending" },
				[key("f")]: { state: "failed", reason: "gh is down" },
				[key("m")]: { state: "missing" },
			},
		);
		expect(of({ check: "p" }, NOW, f)).toMatchObject({
			state: "pending",
			status: null,
		});
		expect(of({ check: "f" }, NOW, f)).toMatchObject({
			state: "failed",
			reason: "gh is down",
		});
		expect(of({ check: "m" }, NOW, f)).toMatchObject({ state: "missing" });
		// No answer for it yet at all: pending.
		expect(of({ check: "unasked" }, NOW, f)).toMatchObject({
			state: "pending",
		});
		expect(of({ check: "p" }, NOW, facts({ links: undefined }))).toMatchObject({
			state: "pending",
		});
	});
});

describe("sourceTarget: a comment, a quote, a link", () => {
	it("a comment opens Details, on its thread when the server gave one", () => {
		const f = facts(
			{},
			{
				[sourceKey({ comment: "PRRC_1" })]: {
					state: "found",
					thread: "PRRT_1",
				},
				[sourceKey({ comment: "IC_1" })]: { state: "found" },
				[sourceKey({ comment: "IC_gone" })]: { state: "missing" },
			},
		);
		expect(of({ comment: "PRRC_1" }, NOW, f)).toMatchObject({
			state: "ready",
			thread: "PRRT_1",
		});
		expect(of({ comment: "IC_1" }, NOW, f)).toMatchObject({
			state: "ready",
			thread: undefined,
		});
		expect(of({ comment: "IC_gone" }, NOW, f)).toMatchObject({
			state: "missing",
		});
		expect(
			of({ comment: "IC_1" }, NOW, facts({ links: undefined })),
		).toMatchObject({
			state: "pending",
		});
	});

	it("a quote expands: its text is the source's", () => {
		expect(of({ description: "Fixes <b>the</b> lost events" })).toMatchObject({
			kind: "quote",
			state: "ready",
			text: "Fixes <b>the</b> lost events",
		});
	});

	it("a link opens only when it is http(s); never javascript:, data: or a made-up scheme", () => {
		expect(of({ link: "https://example.com/a?b=1" })).toMatchObject({
			kind: "link",
			label: "example.com/a?b=1",
			tip: "https://example.com/a?b=1",
			href: "https://example.com/a?b=1",
			thumb: null,
		});
		for (const link of [
			"javascript:alert(1)",
			"data:text/html,<script>alert(1)</script>",
			"vbscript:x",
			"not a url",
			"JaVaScRiPt:alert(1)",
		]) {
			const t = of(
				{ link },
				NOW,
				facts(
					{},
					{
						[sourceKey({ link })]: {
							state: "found",
							image: "https://x.example/i.png",
						},
					},
				),
			);
			expect((t as { href?: string }).href).toBeUndefined();
			expect((t as { thumb: unknown }).thumb).toBeNull();
		}
	});

	it("an image link has a thumbnail slot from the first render, and loads only the address the server found", () => {
		const link = "https://example.com/shot.PNG?x=1";
		const k = sourceKey({ link });
		const slot = (links: Record<string, SourceLink> | undefined) =>
			(
				of({ link }, NOW, facts({ links })) as {
					thumb: { state: string; src?: string };
				}
			).thumb;
		expect(slot(undefined)).toMatchObject({ state: "pending" });
		expect(slot({ [k]: { state: "pending" } })).toMatchObject({
			state: "pending",
		});
		expect(slot({ [k]: { state: "failed", reason: "x" } })).toMatchObject({
			state: "failed",
		});
		// No match in GitHub's HTML: a slot, no address, so nothing loads.
		const none = slot({ [k]: { state: "found" } });
		expect(none).toMatchObject({ state: "none" });
		expect(none.src).toBeUndefined();
		expect(
			slot({
				[k]: {
					state: "found",
					image: "https://camo.githubusercontent.com/a/b",
				},
			}),
		).toMatchObject({
			state: "ready",
			src: "https://camo.githubusercontent.com/a/b",
		});
	});

	it("the raw address is never a thumbnail's, and neither is a non-https one the server gave", () => {
		const link = "https://example.com/shot.png";
		const t = of(
			{ link },
			NOW,
			facts(
				{},
				{
					[sourceKey({ link })]: {
						state: "found",
						image: "http://x.example/i.png",
					},
				},
			),
		);
		expect((t as { thumb: { src?: string } }).thumb.src).toBeUndefined();
		expect(JSON.stringify(t)).not.toContain(`"src":"${link}"`);
	});

	it("a link that looks like no image has no slot; a GitHub attachment does", () => {
		expect(
			(of({ link: "https://example.com/page.html" }) as { thumb: unknown })
				.thumb,
		).toBeNull();
		expect(
			(
				of({ link: "https://github.com/user-attachments/assets/0a1b2c3d" }) as {
					thumb: unknown;
				}
			).thumb,
		).not.toBeNull();
		expect(
			(of({ link: "http://example.com/a.png" }) as { thumb: unknown }).thumb,
		).toBeNull();
	});

	it("an attachment's host is GitHub's own, never one that only ends or starts as it does", () => {
		const slot = (host: string) =>
			(of({ link: `https://${host}/1/2` }) as { thumb: unknown }).thumb;
		for (const host of [
			"user-images.githubusercontent.com",
			"private-user-images.githubusercontent.com",
		]) {
			expect(slot(host), host).not.toBeNull();
		}
		for (const host of [
			"evil-user-images.githubusercontent.com",
			"eviluser-images.githubusercontent.com",
			"user-images.githubusercontent.com.evil.test",
			"evil.test/user-images.githubusercontent.com",
		]) {
			expect(slot(host), host).toBeNull();
		}
	});
});

describe("hasPendingLinks", () => {
	const view = (links: Record<string, SourceLink>) =>
		({ sourceLinks: links }) as never;
	it("a link pending, or found from an older read, is still to be asked again; the rest is done", () => {
		expect(hasPendingLinks(view({ a: { state: "pending" } }))).toBe(true);
		expect(hasPendingLinks(view({ a: { state: "found", stale: true } }))).toBe(
			true,
		);
		expect(
			hasPendingLinks(
				view({
					a: { state: "found" },
					b: { state: "failed", reason: "x" },
					c: { state: "missing" },
				}),
			),
		).toBe(false);
		expect(hasPendingLinks(undefined)).toBe(false);
	});
});
