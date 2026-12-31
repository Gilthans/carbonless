import { describe, expect, it } from "vitest";
import {
	RENDERERS,
	type RendererFile,
	type RendererId,
	rendererChoices,
	rendererFileIn,
	rendererPicks,
	resolveRenderer,
} from "./index";

const f = (path: string, over: Partial<RendererFile> = {}): RendererFile => ({
	path,
	binary: false,
	submodule: false,
	...over,
});

describe("a Markdown file over the size cap (CAR-365)", () => {
	const big = f("a.md", { markdownSkipped: "size" });
	it("is shown as Text whatever was picked", () => {
		expect(rendererChoices(big)).toEqual(["text"]);
		expect(resolveRenderer(big, undefined)).toBe("text");
		expect(resolveRenderer(big, "markdown")).toBe("text");
	});
	it("in the since view the since answer's reason decides", () => {
		const ok = f("a.md", { markdownBlocks: true });
		expect(rendererFileIn(ok, { markdownSkipped: "size" })).toEqual(big);
		expect(rendererFileIn(big, { markdownBlocks: true })).toEqual(ok);
	});
});

describe("a CSV (CAR-437)", () => {
	it("shows as Table by default, Text when picked", () => {
		expect(resolveRenderer(f("a.csv"), undefined)).toBe("table");
		expect(resolveRenderer(f("a.csv"), "text")).toBe("text");
	});
	it("over the size cap on either side, Text whatever was picked", () => {
		const big = f("a.csv", { oldSize: 600 * 1024 });
		expect(resolveRenderer(big, undefined)).toBe("text");
		expect(resolveRenderer(big, "table")).toBe("text");
	});
	it("a stored Table pick reads back (the picks' known ids)", () => {
		rendererPicks.set("a.csv", "table");
		try {
			expect(rendererPicks.get("a.csv")).toBe("table");
		} finally {
			rendererPicks.reset();
		}
	});
	it("is a lines renderer: boxes per cluster, comments on lines", () => {
		expect(RENDERERS.find((r) => r.id === "table")).toMatchObject({
			units: "lines",
			anchors: ["file", "lines"],
		});
	});
});

describe("rendererChoices", () => {
	it.each<[string, RendererFile, RendererId[]]>([
		[
			"a known image type",
			f("logo.png", { binary: true }),
			["image", "binary"],
		],
		[
			"an image extension in capitals",
			f("A.JPG", { binary: true }),
			["image", "binary"],
		],
		["an SVG", f("icon.svg"), ["image", "text"]],
		[
			"an unknown binary",
			f("setup.msi", { binary: true }),
			["binary", "image"],
		],
		["an unknown text", f("src/a.ts"), ["text"]],
		["an LFS pointer", f("big.png", { lfs: true }), ["text"]],
		["a submodule", f("vendor/lib", { submodule: true }), ["text"]],
		[
			"a gone file's SVG (lines only, CAR-269)",
			f("icon.svg", { linesOnly: true }),
			["text"],
		],
		[
			"a gone file's Markdown (lines only, CAR-269)",
			f("a.md", { linesOnly: true, markdownBlocks: true }),
			["markdown", "text"],
		],
		["a CSV (CAR-437)", f("data/a.csv"), ["table", "text"]],
		["a TSV", f("a.TSV"), ["table", "text"]],
		[
			"a CSV under the cap",
			f("a.csv", { oldSize: 512 * 1024, newSize: 10 }),
			["table", "text"],
		],
		["a CSV over the cap", f("a.csv", { newSize: 512 * 1024 + 1 }), ["text"]],
		[
			"a binary CSV (no Table)",
			f("a.csv", { binary: true }),
			["binary", "image"],
		],
		["an LFS CSV", f("a.csv", { lfs: true }), ["text"]],
		[
			"a gone file's CSV (lines only)",
			f("a.csv", { linesOnly: true }),
			["table", "text"],
		],
		[
			"a submodule at an image path",
			f("vendor/logo.png", { submodule: true }),
			["text"],
		],
	])("%s", (_, file, choices) => {
		expect(rendererChoices(file)).toEqual(choices);
	});

	it("never offers Text for a binary file", () => {
		for (const path of ["a.png", "a.svg", "a.bin", "a.ts", "a.ico"]) {
			expect(rendererChoices(f(path, { binary: true }))).not.toContain("text");
		}
	});
});

describe("resolveRenderer", () => {
	it("defaults to the first claim: image, then binary or text", () => {
		expect(resolveRenderer(f("a.png", { binary: true }), undefined)).toBe(
			"image",
		);
		expect(resolveRenderer(f("a.svg"), undefined)).toBe("image");
		expect(resolveRenderer(f("a.msi", { binary: true }), undefined)).toBe(
			"binary",
		);
		expect(resolveRenderer(f("a.ts"), undefined)).toBe("text");
	});

	it("the default is always the menu's first choice", () => {
		for (const file of [
			f("a.png", { binary: true }),
			f("a.svg"),
			f("a.msi", { binary: true }),
			f("a.ts"),
			f("a.png", { lfs: true }),
			f("lib", { submodule: true }),
			f("vendor/logo.png", { submodule: true }),
		]) {
			expect(resolveRenderer(file, undefined)).toBe(rendererChoices(file)[0]);
		}
	});

	it("the reviewer's pick wins over the claim", () => {
		expect(resolveRenderer(f("a.png", { binary: true }), "binary")).toBe(
			"binary",
		);
		expect(resolveRenderer(f("a.svg"), "text")).toBe("text");
		expect(resolveRenderer(f("a.msi", { binary: true }), "image")).toBe(
			"image",
		);
	});

	it("ignores a pick that isn't among the choices (a stale Text on a binary file)", () => {
		expect(resolveRenderer(f("a.png", { binary: true }), "text")).toBe("image");
		expect(resolveRenderer(f("a.ts"), "image")).toBe("text");
		expect(resolveRenderer(f("a.ts"), "binary")).toBe("text");
	});

	it("a gone file's image path shows as text, whatever was picked (CAR-269)", () => {
		const svg = f("icon.svg", { linesOnly: true });
		expect(resolveRenderer(svg, undefined)).toBe("text");
		expect(resolveRenderer(svg, "image")).toBe("text");
	});

	it("shows an LFS pointer as text, whatever was picked", () => {
		expect(resolveRenderer(f("a.png", { lfs: true }), undefined)).toBe("text");
		expect(resolveRenderer(f("a.png", { lfs: true }), "image")).toBe("text");
	});

	it("an unknown text extension has one choice", () => {
		expect(rendererChoices(f("README"))).toEqual(["text"]);
	});
});

describe("RENDERERS", () => {
	it("describes how each one ticks and what it can anchor comments on", () => {
		const by = Object.fromEntries(RENDERERS.map((r) => [r.id, r]));
		expect(by.text).toMatchObject({
			units: "lines",
			anchors: ["file", "lines"],
		});
		expect(by.binary).toMatchObject({ units: "whole-file", anchors: ["file"] });
		expect(by.image).toMatchObject({
			units: "whole-file",
			anchors: ["file", "region"],
		});
	});
});

describe("markdown", () => {
	const md = (path: string, over: Partial<RendererFile> = {}) =>
		f(path, { markdownBlocks: true, ...over });

	it("a README.md the server cut at blocks opens Rendered, with Text beside it", () => {
		expect(resolveRenderer(md("README.md"), undefined)).toBe("markdown");
		expect(rendererChoices(md("README.md"))).toEqual(["markdown", "text"]);
		expect(rendererChoices(md("docs/Guide.MARKDOWN"))).toEqual([
			"markdown",
			"text",
		]);
	});

	it("without the flag (over the cap, or not Markdown) it is Text only", () => {
		expect(rendererChoices(f("README.md"))).toEqual(["text"]);
		expect(resolveRenderer(f("README.md"), "markdown")).toBe("text");
	});

	it("never for an LFS pointer, a submodule or a binary file", () => {
		expect(rendererChoices(md("a.md", { lfs: true }))).toEqual(["text"]);
		expect(rendererChoices(md("a.md", { submodule: true }))).toEqual(["text"]);
		expect(rendererChoices(md("a.md", { binary: true }))).not.toContain(
			"markdown",
		);
	});

	it("a pick of Text is kept per path, and only for that path", () => {
		rendererPicks.set("README.md", "text");
		try {
			expect(
				resolveRenderer(md("README.md"), rendererPicks.get("README.md")),
			).toBe("text");
			expect(
				resolveRenderer(md("docs/b.md"), rendererPicks.get("docs/b.md")),
			).toBe("markdown");
		} finally {
			rendererPicks.reset();
		}
	});

	it("is a lines renderer: boxes per cluster, comments on lines", () => {
		const by = Object.fromEntries(RENDERERS.map((r) => [r.id, r]));
		expect(by.markdown).toMatchObject({
			units: "lines",
			anchors: ["file", "lines"],
		});
	});

	it("the since view offers it by the since answer's flag", () => {
		// The full diff's flag stands until the answer is in.
		expect(rendererChoices(rendererFileIn(md("a.md"), undefined))).toEqual([
			"markdown",
			"text",
		]);
		expect(
			rendererChoices(rendererFileIn(f("a.md"), { markdownBlocks: true })),
		).toEqual(["markdown", "text"]);
		// Cut in the full diff, not in this comparison: Text only.
		expect(rendererChoices(rendererFileIn(md("a.md"), {}))).toEqual(["text"]);
	});
});

describe("mermaid (CAR-436)", () => {
	it("a .mmd or .mermaid file opens Rendered, with Text beside it", () => {
		for (const path of ["docs/flow.mmd", "Design.MERMAID", "a/b.Mmd"]) {
			expect(resolveRenderer(f(path), undefined)).toBe("mermaid");
			expect(rendererChoices(f(path))).toEqual(["mermaid", "text"]);
		}
	});

	it("never for an LFS pointer, a submodule, a binary file or another extension", () => {
		expect(rendererChoices(f("a.mmd", { lfs: true }))).toEqual(["text"]);
		expect(rendererChoices(f("a.mmd", { submodule: true }))).toEqual(["text"]);
		expect(rendererChoices(f("a.mmd", { binary: true }))).not.toContain(
			"mermaid",
		);
		for (const path of ["mmd", ".mmd", "a.mmd.txt", "a.md", "mermaid.ts"]) {
			expect(rendererChoices(f(path))).not.toContain("mermaid");
		}
	});

	it("a gone file of the since view (lines only) is still drawn: its lines stay under it", () => {
		const gone = f("flow.mmd", { linesOnly: true });
		expect(rendererChoices(gone)).toEqual(["mermaid", "text"]);
		expect(resolveRenderer(gone, undefined)).toBe("mermaid");
	});

	it("the reviewer's Text is kept; a stale pick elsewhere is ignored", () => {
		expect(resolveRenderer(f("a.mmd"), "text")).toBe("text");
		expect(resolveRenderer(f("a.mmd"), "image")).toBe("mermaid");
		expect(resolveRenderer(f("a.ts"), "mermaid")).toBe("text");
	});

	it("a pick of Rendered is kept per path", () => {
		rendererPicks.set("a.mmd", "mermaid");
		try {
			expect(rendererPicks.get("a.mmd")).toBe("mermaid");
		} finally {
			rendererPicks.reset();
		}
	});

	it("ticks the whole file, as an image does: the diagram alone, its lines in Text (owner QA 2)", () => {
		const by = Object.fromEntries(RENDERERS.map((r) => [r.id, r]));
		expect(by.mermaid).toMatchObject({
			units: "whole-file",
			anchors: ["file"],
		});
	});
});

describe("a card that shows one chapter's part of a file (CAR-537)", () => {
	it("a cut Markdown file offers only Text; one that is entire offers Markdown", () => {
		const md = f("a.md", { markdownBlocks: true });
		expect(rendererChoices({ ...md, partOnly: true })).toEqual(["text"]);
		expect(resolveRenderer({ ...md, partOnly: true }, undefined)).toBe("text");
		expect(resolveRenderer({ ...md, partOnly: true }, "markdown")).toBe("text");
		expect(rendererChoices(md)).toEqual(["markdown", "text"]);
		expect(resolveRenderer(md, undefined)).toBe("markdown");
	});
	it("is checked before Mermaid, Table and Image", () => {
		for (const path of ["a.mmd", "a.csv", "a.png"]) {
			expect(rendererChoices(f(path, { partOnly: true }))).toEqual(["text"]);
			expect(resolveRenderer(f(path, { partOnly: true }), undefined)).toBe(
				"text",
			);
		}
	});
});
