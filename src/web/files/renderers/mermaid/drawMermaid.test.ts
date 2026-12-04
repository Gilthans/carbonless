// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { cleanCss, cleanSvg, themeConfig } from "./drawMermaid";

/** A parsed copy of `svg`, to look into. */
const parse = (svg: string) => {
	const t = document.createElement("template");
	t.innerHTML = svg;
	return t.content;
};

describe("cleanSvg (CAR-436): Mermaid's output never carries live markup", () => {
	const hostile = `<svg id="crb-mermaid-1" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="window.pwned=1">
<style>@import url(https://evil.example/x.css);#crb-mermaid-1 .node rect{fill:url(https://evil.example/t.png);stroke:url(#grad)}</style>
<script>window.pwned=2</script>
<defs><marker id="crb-mermaid-1_arrow"><path d="M0 0"/></marker></defs>
<g class="node" onclick="window.pwned=3" style="background:url('https://evil.example/s.png')">
<a href="javascript:window.pwned=4"><text>link</text></a>
<a xlink:href="https://evil.example/"><text>away</text></a>
<image href="https://evil.example/i.png"/>
<rect marker-end="url(#crb-mermaid-1_arrow)"/>
<foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="window.pwned=5">label</div></foreignObject>
<text>A &lt;b&gt;</text>
</g></svg>`;

	it("drops scripts, handlers, outside links, images and remote CSS; keeps the drawing", () => {
		const out = cleanSvg(hostile);
		const doc = parse(out);
		expect(doc.querySelector("svg")).not.toBeNull();
		expect(doc.querySelectorAll("script, image, img")).toHaveLength(0);
		for (const el of doc.querySelectorAll("*")) {
			for (const attr of el.attributes) {
				expect(attr.name.startsWith("on"), attr.name).toBe(false);
			}
		}
		expect(out).not.toMatch(/javascript:/i);
		expect(out).not.toContain("evil.example");
		expect(out).not.toMatch(/@import/i);
		// What the drawing needs stays: its ids, in-SVG references, text.
		expect(doc.querySelector("svg")?.id).toBe("crb-mermaid-1");
		expect(doc.querySelector("rect")?.getAttribute("marker-end")).toBe(
			"url(#crb-mermaid-1_arrow)",
		);
		// An outside link's text stays, its target gone.
		for (const a of doc.querySelectorAll("a")) {
			expect(a.getAttribute("href")).toBeNull();
			expect(a.getAttribute("xlink:href")).toBeNull();
		}
		expect(doc.querySelector("style")?.textContent).toContain(
			"stroke:url(#grad)",
		);
		expect(doc.textContent).toContain("link");
		expect(doc.textContent).toContain("A <b>");
		expect(doc.querySelector("b")).toBeNull();
	});

	it("is empty when no SVG is left", () => {
		expect(cleanSvg("<script>x()</script>")).toBe("");
		expect(cleanSvg("<p>hi</p>")).toBe("");
	});
});

describe("cleanCss", () => {
	it("removes what loads, keeps references into the SVG", () => {
		expect(
			cleanCss(
				"@import 'a.css'; @font-face{src:url(f.woff)} a{fill:url( \"#g\" );background:URL(http://x/y)}",
			),
		).toBe('  a{fill:url( "#g" );background:none}');
	});
});

describe("themeConfig", () => {
	it("Mermaid's dark theme without the app's tokens", () => {
		expect(themeConfig()).toEqual({ theme: "dark" });
	});

	it("the design tokens when the stylesheet sets them", () => {
		const root = document.documentElement;
		const tokens: Record<string, string> = {
			surface: "#12141f",
			raised: "#191c2b",
			band: "#161927",
			overlay: "#23263a",
			"line-strong": "#72789d",
			ink: "#f4f1ec",
			muted: "#a0a2c6",
		};
		for (const [k, v] of Object.entries(tokens))
			root.style.setProperty(`--color-${k}`, v);
		try {
			const config = themeConfig();
			expect(config.theme).toBe("base");
			expect(config.themeVariables).toMatchObject({
				darkMode: true,
				primaryColor: "#191c2b",
				primaryTextColor: "#f4f1ec",
				lineColor: "#a0a2c6",
			});
		} finally {
			root.removeAttribute("style");
		}
	});
});
