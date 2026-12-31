import { describe, expect, it } from "vitest";
import { reviewThread, threadComment } from "../../test/fake-gh/scenario";
import {
	markerFor,
	markerText,
	parseMarker,
	spanCols,
	stripMarker,
	stripMarkerHtml,
} from "./marker";
import { mapComments, mapThreads } from "./overview";

const span = { startLine: 3, startCol: 9, line: 5, endCol: 24 };

describe("the marker", () => {
	it("is written, parsed and stripped: a round trip", () => {
		const body = `Rename this?${markerFor("c-1", span)}`;
		expect(body).toBe("Rename this?\n\n<!-- crb:v1 id=c-1 span=3:9-5:24 -->");
		expect(parseMarker(body)).toEqual({ id: "c-1", span, region: null });
		expect(stripMarker(body)).toBe("Rename this?");
		expect(markerText(body)).toBe("\n\n<!-- crb:v1 id=c-1 span=3:9-5:24 -->");
		expect(stripMarker(body) + markerText(body)).toBe(body);
		const plain = `Hm${markerFor("c-2")}`;
		expect(parseMarker(plain)).toEqual({ id: "c-2", span: null, region: null });
		expect(stripMarker(plain)).toBe("Hm");
	});

	it("only a trailing one counts; trailing whitespace and CRLF aside", () => {
		expect(parseMarker("<!-- crb:v1 id=a --> and then text")).toBeNull();
		expect(stripMarker("<!-- crb:v1 id=a --> and then text")).toBe(
			"<!-- crb:v1 id=a --> and then text",
		);
		expect(stripMarker("Ok\r\n\r\n<!-- crb:v1 id=a -->\r\n ")).toBe("Ok");
		// The last comment only, the one before stays text.
		expect(
			stripMarker("A <!-- crb:v1 id=x --> B\n\n<!-- crb:v1 id=y -->"),
		).toBe("A <!-- crb:v1 id=x --> B");
		expect(parseMarker("a\n<!-- crb:v1 id=x --> b -->")).toBeNull();
	});

	it("a hand-edited one is stripped while it is still v1 with an id (its span then null); look-alikes stay as text; never throws", () => {
		for (const garbage of [
			"Hi <!-- crb:v1 id=a span=oops -->",
			"Hi <!-- crb:v1 span=1:2-3 id=a -->",
			"Hi <!--crb:v1 id=a span=0:1-2:3-->",
		]) {
			expect(stripMarker(garbage)).toBe("Hi");
			expect(parseMarker(garbage)).toEqual({
				id: "a",
				span: null,
				region: null,
			});
		}
		// Not carbonless's: someone's own text, shown and kept by an edit.
		for (const text of [
			"Hi <!-- crb:v1 span=1:2-3:4 -->",
			"Hi <!--crb:v7 id=a-->",
			"Hi <!-- crb: -->",
			"Hi <!-- crb:v1 id=has%space -->",
			"Hi <!-- crb:v1 id= -->",
		]) {
			expect(stripMarker(text)).toBe(text);
			expect(parseMarker(text)).toBeNull();
			expect(markerText(text)).toBe("");
			expect(stripMarkerHtml(text)).toBe(text);
		}
		// The first "=" splits: a value holding one is that value, whole.
		expect(parseMarker("x <!-- crb:v1 id=a=b -->")).toBeNull();
		expect(parseMarker("x <!-- crb:v1 id=a span=1:0-1:2=3 -->")).toEqual({
			id: "a",
			span: null,
			region: null,
		});
		for (const text of [
			"Hi <!-- a note -->",
			"Hi <!-- crb v1 -->",
			"Hi -->",
			"<!--",
			"",
			"-->",
		]) {
			expect(stripMarker(text)).toBe(text);
			expect(parseMarker(text)).toBeNull();
		}
		expect(stripMarker(" ".repeat(100_000))).toBe(" ".repeat(100_000));
	});

	it("an id that could break the comment is never written", () => {
		expect(() => markerFor("a -->")).toThrow();
		expect(() => markerFor("")).toThrow();
	});

	it("gives columns only on the lines it was made on", () => {
		const m = parseMarker(`x${markerFor("c", span)}`);
		expect(spanCols(m, { startLine: 3, line: 5 })).toEqual({
			startCol: 9,
			endCol: 24,
		});
		expect(spanCols(m, { startLine: 3, line: 6 })).toBeNull();
		expect(spanCols(m, { startLine: 2, line: 5 })).toBeNull();
		expect(
			spanCols(parseMarker(`x${markerFor("c")}`), { startLine: 3, line: 5 }),
		).toBeNull();
		expect(spanCols(null, { startLine: 3, line: 5 })).toBeNull();
	});

	it("strips one GitHub's HTML might keep", () => {
		expect(stripMarkerHtml('<p dir="auto">Hi</p>\n<!-- crb:v1 id=a -->')).toBe(
			'<p dir="auto">Hi</p>',
		);
		expect(stripMarkerHtml("<p>Hi &lt;!-- crb:v1 id=a --&gt;")).toBe("<p>Hi");
		expect(stripMarkerHtml("<p>Hi</p>")).toBe("<p>Hi</p>");
	});

	it("skips unknown key=value words, so later fields can't break this build", () => {
		expect(
			parseMarker("x\n\n<!-- crb:v1 id=c-1 shape=circle:1,2,3 later=x=y -->"),
		).toEqual({ id: "c-1", span: null, region: null });
		// An older build's parser saw a region as one such word: so does a
		// build that reads one, next to another unknown word.
		expect(
			parseMarker(
				`x\n\n<!-- crb:v1 id=c-1 region=new@${OID}:1,2,3,4 zoom=2 -->`,
			)?.region,
		).toEqual({ side: "new", commit: OID, x: 1, y: 2, w: 3, h: 4 });
	});
});

const OID = "0123456789abcdef0123456789abcdef01234567";

describe("an image region in the marker (CAR-165)", () => {
	const region = {
		side: "old" as const,
		commit: OID,
		x: 10,
		y: 0,
		w: 30,
		h: 40,
	};

	it("is written and parsed back: a round trip, stripped like any marker", () => {
		const body = `Too dark${markerFor("c-9", null, region)}`;
		expect(body).toBe(
			`Too dark\n\n<!-- crb:v1 id=c-9 region=old@${OID}:10,0,30,40 -->`,
		);
		expect(parseMarker(body)).toEqual({ id: "c-9", span: null, region });
		expect(stripMarker(body)).toBe("Too dark");
		const sha256 = { ...region, side: "new" as const, commit: "f".repeat(64) };
		expect(parseMarker(`x${markerFor("c", null, sha256)}`)?.region).toEqual(
			sha256,
		);
	});

	it("a region that isn't exactly one is null; the marker still counts", () => {
		for (const bad of [
			`new@${OID}:1,2,3`,
			`new@${OID}:1,2,3,4,5`,
			`left@${OID}:1,2,3,4`,
			`NEW@${OID}:1,2,3,4`,
			`new@${OID.slice(1)}:1,2,3,4`,
			`new@${OID.toUpperCase()}:1,2,3,4`,
			`new@HEAD:1,2,3,4`,
			`new@${OID}:-1,2,3,4`,
			`new@${OID}:1.5,2,3,4`,
			`new@${OID}:1,2,0,4`,
			`new@${OID}:1,2,3,0`,
			`new@${OID}:1,2,3,99999999`,
			`new@${OID}:1,2,3,4<script>`,
			`new@${OID}: 1,2,3,4`,
			"",
		]) {
			const m = parseMarker(`x <!-- crb:v1 id=a region=${bad} -->`);
			expect(m, bad).toEqual({ id: "a", span: null, region: null });
		}
	});
});

describe("reads take a file comment's region from the marker (CAR-165)", () => {
	const fileThread = (body: string, subjectType: "FILE" | "LINE" = "FILE") => {
		const node = reviewThread(
			subjectType === "FILE"
				? { path: "img/a.png", line: null, subjectType }
				: { path: "img/a.png", line: 2, subjectType },
			[threadComment({ login: "rev", text: stripMarker(body), body })],
		);
		const [thread] = mapThreads([{ ...node, id: "T9" }], {
			prAuthor: "rev",
			viewer: "rev",
		});
		return thread;
	};
	const region = { side: "new" as const, commit: OID, x: 4, y: 5, w: 6, h: 7 };

	it("a file comment with a region carries it; its text has no marker", () => {
		const t = fileThread(`Here${markerFor("c", null, region)}`);
		expect(t).toMatchObject({ subject: "file", region, body: "Here" });
	});

	it("none without one, with a forged one, or on a line comment", () => {
		expect(fileThread("Plain")).not.toHaveProperty("region");
		expect(
			fileThread(`x <!-- crb:v1 id=a region=new@${OID}:4,5,6 -->`),
		).not.toHaveProperty("region");
		expect(
			fileThread(`Here${markerFor("c", null, region)}`, "LINE"),
		).not.toHaveProperty("region");
	});
});

describe("reads strip the marker and take the span from it", () => {
	const marked = (body: string) =>
		threadComment({
			login: "Octo_Cat",
			text: stripMarker(body),
			body,
			commit: "a".repeat(40),
		});
	const read = (
		lines: { line: number; originalStartLine: number | null },
		body: string,
	) => {
		const node = reviewThread(
			{ path: "a.txt", ...lines, startLine: lines.originalStartLine },
			[marked(body), threadComment({ login: "rev", text: "Sure" })],
		);
		const withIds = {
			...node,
			id: "T1",
			comments: {
				...node.comments,
				nodes: node.comments.nodes.map((c, i) => ({ ...c, id: `C${i}` })),
			},
		};
		const [thread] = mapThreads([withIds], {
			prAuthor: "rev",
			viewer: "Octo_Cat",
		});
		const { comments } = mapComments(withIds, withIds, undefined, true);
		return { thread, comments };
	};

	it("the opener's columns when its lines are the thread's; its body without the marker everywhere", () => {
		const { thread, comments } = read(
			{ line: 5, originalStartLine: 3 },
			`Look${markerFor("c", span)}`,
		);
		expect(thread?.anchor).toMatchObject({
			startLine: 3,
			line: 5,
			startCol: 9,
			endCol: 24,
		});
		expect(thread?.code?.anchor).toMatchObject({ startCol: 9, endCol: 24 });
		expect(thread).toMatchObject({ body: "Look", excerpt: "Look" });
		expect(comments.map((c) => c.body)).toEqual(["Look", "Sure"]);
		expect(comments[0]?.text).toBe("Look");
	});

	it("lines that don't match the marker's (moved, or hand-edited): whole lines", () => {
		const { thread } = read(
			{ line: 6, originalStartLine: 3 },
			`Look${markerFor("c", span)}`,
		);
		expect(thread?.anchor?.startCol ?? null).toBeNull();
		expect(thread?.anchor?.endCol ?? null).toBeNull();
		expect(thread?.body).toBe("Look");
	});

	it("a thread made on GitHub has no columns", () => {
		const { thread } = read({ line: 5, originalStartLine: 3 }, "Plain");
		expect(thread?.anchor).not.toHaveProperty("startCol");
		expect(thread?.body).toBe("Plain");
	});

	it("an opener blanked to [deleted] with its marker still reads as deleted", () => {
		const { comments } = read(
			{ line: 5, originalStartLine: 3 },
			`[deleted]${markerFor("c", span)}`,
		);
		expect(comments[0]).toMatchObject({ deleted: true, body: "[deleted]" });
	});
});
