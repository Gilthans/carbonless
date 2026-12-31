import { describe, expect, it } from "vitest";
import type { ArtifactFileView } from "../../shared/artifacts";
import type { Source } from "../../shared/triage";
import type { ReviewThread } from "../../shared/types";
import { type SourceAt, type SourceFacts, sourceTarget } from "./sourceTarget";

const NOW: SourceAt = { older: false, patchset: null, kept: false };
const NO_FACTS: SourceFacts = {
	checks: undefined,
	threads: undefined,
	artifacts: undefined,
};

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

const facts: SourceFacts = {
	checks: [
		{
			name: "e2e-webhooks",
			status: "passing",
			url: "https://ci.example/run/7",
		},
		{ name: "lint", status: "failing", url: "javascript:alert(1)" },
		{ name: "build", status: "pending" },
	],
	threads: [{ id: "PRRT_one" }] as unknown as ReviewThread[],
	artifacts: {
		revision: "rev1",
		files: [
			artifact("perf/failure-rate.png", 1_000_001, {
				before: true,
				after: true,
			}),
			artifact("perf/old-only.png", 1_000_002, { before: true }),
			artifact("perf/report.md", 1_000_003, { after: true }),
		],
	},
};

const of = (source: Source, at = NOW, f = facts) => sourceTarget(source, at, f);

describe("sourceTarget: a file", () => {
	it("its lines open in Files changed, the label the name and the lines", () => {
		const t = of({ file: "src/backoff.test.ts", range: [12, 58] });
		expect(t).toMatchObject({
			kind: "file",
			label: "backoff.test.ts:12–58",
			search: { path: "src/backoff.test.ts", line: 12, side: "RIGHT", end: 58 },
			older: false,
		});
		expect(t.tip).toContain("src/backoff.test.ts");
	});

	it("without lines the file's top; one line has no end", () => {
		expect(of({ file: "a/b.ts" })).toMatchObject({
			label: "b.ts",
			search: { path: "a/b.ts" },
		});
		expect(of({ file: "a/b.ts", range: [5, 5] })).toMatchObject({
			label: "b.ts:5",
			search: { path: "a/b.ts", line: 5, side: "RIGHT" },
		});
	});

	it("of an earlier push that is a patch set: opens at it", () => {
		const t = of(
			{ file: "a.ts", range: [1, 2] },
			{ older: true, patchset: 2, kept: false },
		);
		expect(t).toMatchObject({ search: { path: "a.ts", ps: 2 }, older: false });
	});

	it("of an earlier push that is none, or kept from one: the current diff, marked", () => {
		for (const at of [
			{ older: true, patchset: null, kept: false },
			{ older: false, patchset: null, kept: true },
			{ older: true, patchset: 2, kept: true },
		]) {
			const t = of({ file: "a.ts" }, at);
			expect(t).toMatchObject({ older: true });
			expect("ps" in (t as { search: object }).search).toBe(false);
		}
	});
});

describe("sourceTarget: an artifact", () => {
	it("opens under Review Artifacts; an image shows its thumbnail from the artifacts' own bytes", () => {
		const t = of({ artifact: "perf/failure-rate.png", side: "head" });
		expect(t).toMatchObject({
			kind: "artifact",
			label: "failure-rate.png",
			search: { path: "Review Artifacts/perf/failure-rate.png" },
		});
		expect((t as { image?: string }).image).toMatch(
			/\/api\/files\/1000001\/blob\?.*revision=rev1.*side=new/,
		);
	});

	it("the base side is the old bytes; no side is the head's, else the base's", () => {
		const image = (s: Source) => (of(s) as { image?: string }).image;
		expect(
			image({ artifact: "perf/failure-rate.png", side: "base" }),
		).toContain("side=old");
		expect(image({ artifact: "perf/failure-rate.png" })).toContain("side=new");
		expect(image({ artifact: "perf/old-only.png" })).toContain("side=old");
	});

	it("a file that is no image has none; one not (yet) in the artifacts still opens", () => {
		expect(
			(of({ artifact: "perf/report.md" }) as { image?: string }).image,
		).toBe(undefined);
		const t = of({ artifact: "perf/failure-rate.png" }, NOW, NO_FACTS);
		expect(t).toMatchObject({ kind: "artifact" });
		expect((t as { image?: string }).image).toBe(undefined);
	});
});

describe("sourceTarget: a check", () => {
	it("its state, and its page when it has an http(s) one", () => {
		expect(of({ check: "e2e-webhooks" })).toMatchObject({
			kind: "check",
			status: "passing",
			href: "https://ci.example/run/7",
		});
		expect(of({ check: "build" })).toMatchObject({
			status: "pending",
			href: undefined,
		});
	});

	it("a javascript: address is never an href", () => {
		const t = of({ check: "lint" });
		expect(t).toMatchObject({ status: "failing" });
		expect((t as { href?: string }).href).toBeUndefined();
	});

	it("not found, or not read yet: no state, no href", () => {
		expect(of({ check: "nope" })).toMatchObject({ status: null });
		expect(of({ check: "lint" }, NOW, NO_FACTS)).toMatchObject({
			status: null,
		});
	});
});

describe("sourceTarget: a comment, a quote, a link", () => {
	it("a comment opens its thread on Details when its id is a thread's; any other, Details alone", () => {
		expect(of({ comment: "PRRT_one" })).toMatchObject({ thread: "PRRT_one" });
		expect(of({ comment: "IC_other" })).toMatchObject({ thread: undefined });
		expect(of({ comment: "PRRT_one" }, NOW, NO_FACTS)).toMatchObject({
			thread: undefined,
		});
	});

	it("a quote expands: its text is the source's", () => {
		expect(of({ description: "Fixes <b>the</b> lost events" })).toMatchObject({
			kind: "quote",
			label: "description",
			text: "Fixes <b>the</b> lost events",
		});
	});

	it("a link opens only when it is http(s); never javascript:, data: or a made-up scheme", () => {
		expect(of({ link: "https://example.com/a?b=1" })).toMatchObject({
			kind: "link",
			href: "https://example.com/a?b=1",
		});
		for (const link of [
			"javascript:alert(1)",
			"data:text/html,<script>alert(1)</script>",
			"vbscript:x",
			"not a url",
			"JaVaScRiPt:alert(1)",
		]) {
			const t = of({ link });
			expect((t as { href?: string }).href).toBeUndefined();
			expect((t as { image?: string }).image).toBeUndefined();
		}
	});

	it("an image link shows as a thumbnail only over https", () => {
		const image = (link: string) => (of({ link }) as { image?: string }).image;
		expect(image("https://example.com/shot.PNG?x=1")).toBe(
			"https://example.com/shot.PNG?x=1",
		);
		expect(
			image("https://github.com/user-attachments/assets/0a1b2c3d-1111-2222"),
		).toBeDefined();
		expect(image("http://example.com/shot.png")).toBeUndefined();
		expect(image("https://example.com/page.html")).toBeUndefined();
	});
});
