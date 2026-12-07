// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { mergedAsWritten } from "./drawMermaid";
import { labelText, parse } from "./frame";
import type { FlowGraph } from "./frameApi";
import { type DiffColours, MARK, mergeFlow, quoted } from "./mergeFlow";

// Mermaid's own parser (as the frame runs it): the merge reads what it
// read, and what the merge writes is read back by it here.
const flow = async (source: string): Promise<FlowGraph> => {
	const parsed = await parse(source, {
		startOnLoad: false,
		securityLevel: "strict",
	});
	if (!("flow" in parsed)) throw new Error(JSON.stringify(parsed));
	return parsed.flow;
};

const COLOURS: DiffColours = {
	delFill: "#2d1221",
	delStroke: "#ff6f8c",
	delInk: "#ff94aa",
	addFill: "#0f2b22",
	addStroke: "#4ad894",
	addInk: "#74e8ac",
	changed: "#f5b625",
};

async function merge(before: string, after: string) {
	const merged = mergeFlow(await flow(before), await flow(after), COLOURS);
	if (!("source" in merged)) throw new Error(merged.fallback);
	const graph = await flow(merged.source);
	// Read back, it is exactly what crb wrote (drawInline's guard).
	expect(mergedAsWritten(graph, merged.shape)).toBe(true);
	return { source: merged.source, graph, marks: merged.marks };
}

/** Why the merge declines `before` → `after` ("merged" when it doesn't). */
async function declines(before: string, after: string) {
	const merged = mergeFlow(await flow(before), await flow(after), COLOURS);
	return "fallback" in merged ? merged.fallback : "merged";
}

/** Mermaid's entity forms read plainly (nothing else changed). */
const entities = (text: string) =>
	text.replace(/ﬂ°°(\d+)¶ß/g, (_, n: string) => String.fromCharCode(Number(n)));

/** A merged node by its label (marks and Mermaid's entity forms read plainly). */
const plain = (text: string) =>
	text
		.replace(/^`|`$/g, "")
		.replace(/[\u2061-\u2064]/g, "")
		.replace(/ﬂ°°(\d+)¶ß/g, (_, n: string) => String.fromCharCode(Number(n)))
		.replace(/ﬂ°quot¶ß/g, '"');
const byLabel = (g: FlowGraph, label: string) =>
	g.nodes.find((n) => plain(n.text) === label);
/** The `class` line of the merged node labelled `label`. */
const classOf = (m: { source: string; graph: FlowGraph }, label: string) => {
	const id = byLabel(m.graph, label)?.id;
	return new RegExp(`^class ${id} (\\w+)$`, "m").exec(m.source)?.[1];
};

describe("mergeFlow (CAR-436): two flowcharts as one, its changes marked", () => {
	it("an unchanged diagram draws as itself: no marks", async () => {
		const src =
			"flowchart LR\n  A[Start] --> B{Ready?}\n  B -->|yes| C([Go])\n";
		const m = await merge(src, src);
		expect(m.graph.nodes.map((n) => [plain(n.text), n.shape])).toEqual([
			["Start", "square"],
			["Ready?", "diamond"],
			["Go", "stadium"],
		]);
		expect(m.graph.edges.map((e) => plain(e.text))).toEqual(["", "yes"]);
		expect(m.graph.direction).toBe("LR");
		expect(m.source).not.toMatch(/^class |^linkStyle /m);
	});

	it("an added node and edge are green; a removed node and edge red and dashed", async () => {
		const m = await merge(
			"flowchart TD\n  A[Cart] --> B[Sign in]\n  B --> C[Pay]\n",
			"flowchart TD\n  A[Cart] --> C[Pay]\n  C --> D[Done]\n",
		);
		expect(classOf(m, "Sign in")).toBe("crbDel");
		expect(classOf(m, "Done")).toBe("crbAdd");
		expect(classOf(m, "Cart")).toBeUndefined();
		const edges = m.graph.edges.map((e) => [
			plain(byLabelId(m.graph, e.start)),
			plain(byLabelId(m.graph, e.end)),
		]);
		// Every edge of both versions is drawn once.
		expect(edges).toEqual(
			expect.arrayContaining([
				["Cart", "Sign in"],
				["Sign in", "Pay"],
				["Cart", "Pay"],
				["Pay", "Done"],
			]),
		);
		expect(edges).toHaveLength(4);
		const styled = linkStyles(m.source);
		const at = (a: string, b: string) =>
			styled[edges.findIndex((e) => e[0] === a && e[1] === b)];
		expect(at("Cart", "Sign in")).toContain("stroke-dasharray");
		expect(at("Sign in", "Pay")).toContain(COLOURS.delStroke);
		expect(at("Cart", "Pay")).toContain(COLOURS.addStroke);
		expect(at("Pay", "Done")).toContain(COLOURS.addStroke);
	});

	it("a reconnected edge: the old one red, the new one green", async () => {
		const m = await merge(
			"flowchart TD\n  A --> B\n  A --> C\n",
			"flowchart TD\n  A --> C\n  B --> C\n",
		);
		const edges = m.graph.edges.map((e) => `${e.start}>${e.end}`);
		const styled = linkStyles(m.source);
		const ab = edges.indexOf(`${idOf(m, "A")}>${idOf(m, "B")}`);
		const bc = edges.indexOf(`${idOf(m, "B")}>${idOf(m, "C")}`);
		const ac = edges.indexOf(`${idOf(m, "A")}>${idOf(m, "C")}`);
		expect(styled[ab]).toContain(COLOURS.delStroke);
		expect(styled[bc]).toContain(COLOURS.addStroke);
		expect(styled[ac]).toBeUndefined();
	});

	it("a changed word: the old one struck, the new one +, the rest as it was", async () => {
		const m = await merge(
			"flowchart TD\n  P[Card payment page]\n",
			"flowchart TD\n  P[Wallet payment page]\n",
		);
		const label = m.graph.nodes[0]?.text ?? "";
		expect(label).toBe(
			`${MARK.delOpen}Card${MARK.delClose} ${MARK.insOpen}+Wallet${MARK.insClose} payment page`,
		);
		expect(m.source).not.toMatch(/^class /m);
	});

	it("a whole label changed: all of the old struck, then the new with +", async () => {
		const m = await merge(
			"flowchart TD\n  P[Sign in]\n",
			"flowchart TD\n  P[Guest checkout]\n",
		);
		expect(m.graph.nodes[0]?.text).toBe(
			[
				`${MARK.delOpen}Sign${MARK.delClose}`,
				`${MARK.delOpen}in${MARK.delClose}`,
				`${MARK.insOpen}+Guest${MARK.insClose}`,
				`${MARK.insOpen}checkout${MARK.insClose}`,
			].join(" "),
		);
	});

	it("a changed edge label is marked on the edge", async () => {
		const m = await merge(
			"flowchart TD\n  A -->|card| B\n",
			"flowchart TD\n  A -->|wallet| B\n",
		);
		expect(m.graph.edges).toHaveLength(1);
		expect(plain(m.graph.edges[0]?.text ?? "")).toBe("card +wallet");
	});

	it("keeps every edge kind and shape as written", async () => {
		const src = [
			"flowchart TD",
			"  A[a] -.-> B(b)",
			"  B ==> C{c}",
			"  C --- D((d))",
			"  D <--> E([e])",
			"  E x--x F[[f]]",
			"  F --o G[(g)]",
			"  G ~~~ H{{h}}",
			"  H ----> I>i]",
			"  I -..- J[/j\\]",
			"  J === K[\\k/]",
			"  K --> L[/l/]",
			"  L --> M[\\m\\]",
			"  M --> N(((n)))",
			'  N --> O@{ shape: cyl, label: "o" }',
			"",
		].join("\n");
		const original = await flow(src);
		const m = await merge(src, src);
		const kinds = (g: FlowGraph) =>
			g.edges.map((e) => [e.type, e.stroke, e.length]);
		expect(kinds(m.graph)).toEqual(kinds(original));
		expect(m.graph.nodes.map((n) => n.shape)).toEqual(
			original.nodes.map((n) => n.shape),
		);
	});

	it("subgraphs, nested, keep their nodes; a removed one is red", async () => {
		const m = await merge(
			"flowchart TD\n  subgraph Outer[Shop]\n    subgraph In[Pay]\n      A\n    end\n    B\n  end\n  subgraph Old[Legacy]\n    C\n  end\n",
			"flowchart TD\n  subgraph Outer[Shop]\n    subgraph In[Pay]\n      A\n    end\n    B\n  end\n",
		);
		const titles = m.graph.subgraphs.map((g) => [
			plain(g.title),
			g.members.map((id) =>
				plain(byLabelId(m.graph, id) || titleOf(m.graph, id)),
			),
		]);
		expect(titles).toEqual(
			expect.arrayContaining([
				["Pay", ["A"]],
				["Shop", expect.arrayContaining(["B", "Pay"])],
				["Legacy", ["C"]],
			]),
		);
		const legacy = m.graph.subgraphs.find((g) => plain(g.title) === "Legacy");
		expect(m.source).toMatch(new RegExp(`^class ${legacy?.id} crbDel$`, "m"));
	});

	it("declines what it can't draw faithfully, saying why", async () => {
		const decline = async (a: string, b: string) => {
			const merged = mergeFlow(await flow(a), await flow(b), COLOURS);
			return "fallback" in merged ? merged.fallback : "merged";
		};
		expect(
			await decline("flowchart TD\n A-->B\n", "flowchart LR\n A-->B\n"),
		).toBe("The diagram's direction changed");
		expect(
			await decline(
				"flowchart TD\n subgraph X\n A\n end\n subgraph Y\n B\n end\n",
				"flowchart TD\n subgraph X\n B\n end\n subgraph Y\n A\n end\n",
			),
		).toBe("A node moved to another subgraph");
		expect(
			mergeFlow(
				await flow("flowchart TD\n A\n"),
				await flow("flowchart TD\n A\n"),
				{ ...COLOURS, delFill: "red;}body{" },
			),
		).toEqual({ fallback: "No colours to mark the changes with" });
	});
});

describe("labels can't break out of the generated source", () => {
	const HOSTILE = [
		'x"] --> Evil[pwn] %% c',
		"style A fill:url(https://e.x/a)",
		'a "quote" #35; # hash',
		"close]) and {braces} |pipes|",
		"end",
		"line\nbreak",
	];

	it("quoted: one string, its quotes and # as entities", () => {
		expect(quoted('say "hi" #1')).toBe('"say #quot;hi#quot; #35;1"');
		expect(quoted("100% \\ `x`")).toBe('"100#37; #92; #96;x#96;"');
		expect(quoted("bold", true)).toBe('"`bold`"');
		expect(quoted(`a${MARK.delOpen}b`)).toBe('"ab"');
		expect(quoted("two\nlines")).toBe('"two<br>lines"');
		expect(quoted("a < b & c > d")).toBe('"a #lt; b #amp; c #gt; d"');
	});

	it("each hostile label stays one node's label, before and after, changed or not", async () => {
		const graph = (labels: string[]): FlowGraph => ({
			direction: "TD",
			nodes: labels.map((text, i) => ({
				id: `N${i}`,
				text,
				shape: "square",
				labelType: "text",
				fp: "",
			})),
			edges: labels.slice(1).map((_, i) => ({
				start: `N${i}`,
				end: `N${i + 1}`,
				text: labels[i] ?? "",
				type: "arrow_point",
				stroke: "normal",
				length: 1,
				labelType: "text",
				fp: "",
			})),
			subgraphs: [
				{
					id: "G",
					title: HOSTILE[0] ?? "",
					members: ["N0"],
					dir: "",
					labelType: "text",
					fp: "",
				},
			],
			classDefs: "",
			classNames: [],
			config: [],
		});
		const before = graph(HOSTILE);
		const after = graph([...HOSTILE.slice(1), "new"]);
		const merged = mergeFlow(before, after, COLOURS);
		if (!("source" in merged)) throw new Error(merged.fallback);
		const read = await flow(merged.source);
		// No node, edge, subgraph or style beyond what crb wrote.
		expect(read.nodes).toHaveLength(HOSTILE.length);
		expect(read.nodes.every((n) => /^n\d+$/.test(n.id))).toBe(true);
		expect(read.edges).toHaveLength(HOSTILE.length - 1);
		expect(read.subgraphs).toHaveLength(1);
		const styles = merged.source
			.split("\n")
			.filter((l) => /^(style|classDef|class|linkStyle) /.test(l));
		expect(styles.join("\n")).not.toContain("e.x");
		// Every label is still all of its text.
		for (const [i, n] of read.nodes.entries()) {
			const text = plain(n.text).replace(/ /g, "");
			const was = (before.nodes[i]?.text ?? "").replace(/\s/g, "");
			const now = (after.nodes[i]?.text ?? "").replace(/\s/g, "");
			expect(text.replace(/^\+/, "")).toContain(
				was === now ? was : was.slice(0, 3),
			);
		}
	});
});

/** The label of the node with merged id `id`. */
function byLabelId(g: FlowGraph, id: string): string {
	return g.nodes.find((n) => n.id === id)?.text ?? "";
}
function titleOf(g: FlowGraph, id: string): string {
	return g.subgraphs.find((s) => s.id === id)?.title ?? "";
}
function idOf(m: { graph: FlowGraph }, label: string): string {
	return byLabel(m.graph, label)?.id ?? "";
}
/** Each edge's linkStyle, by edge index. */
function linkStyles(source: string): Record<number, string> {
	const out: Record<number, string> = {};
	for (const [, i, style] of source.matchAll(/^linkStyle (\d+) (.*)$/gm))
		out[Number(i)] = style ?? "";
	return out;
}

describe("a `@{}` node's label is read as YAML: its escapes can't reach the merged source", () => {
	const PERCENT = String.raw`\x25\x25{init: {'themeCSS': '.crbDel rect{fill:none !important}', 'fontFamily':'serif'}}\x25\x25`;
	it.each([
		["an %%{init}%% written as YAML escapes", PERCENT],
		["a plain %%", "100%% sure"],
		["backslashes", String.raw`a \\ b \\`],
	])("%s", async (_, text) => {
		const node = (label: string) =>
			`flowchart TD\n  A@{ shape: rect, label: "${label}" } --> B[y]\n`;
		const m = await merge(`${node(text)}  B --> C[old]\n`, node(text));
		// No config from a directive; the label still one label, no marks of its own.
		const read = m.graph;
		expect(read.config).toEqual([]);
		const a = read.nodes.find((n) => n.shape === "rect");
		expect(a?.text ?? "").not.toMatch(/[\u2061-\u2064]/);
		expect(m.source).not.toMatch(/%%|\\/);
		expect(m.source).not.toMatch(/[\u2061-\u2064]/);
		// And Mermaid's parser reads no directive in it.
		const { default: mermaid } = await import("mermaid");
		const parsed = await mermaid.parse(m.source);
		expect(parsed && typeof parsed === "object" ? parsed.config : {}).toEqual(
			{},
		);
	});

	it.each([
		["YAML escapes", String.raw`\u2061fake\u2062 \u2063+real\u2064`],
		["the raw characters", "\u2061fake\u2062"],
	])(
		"crb's marks written in a `@{}` label as %s: Inline falls back",
		async (_, text) => {
			const node = (label: string) =>
				`flowchart TD\n  A@{ shape: rect, label: "${label}" } --> B[y]\n`;
			expect(await declines(`${node(text)}  B --> C[old]\n`, node(text))).toBe(
				"A label holds the characters crb marks changes with",
			);
		},
	);

	it("a label changed between two hostile texts is marked, still escaped", async () => {
		const node = (label: string) =>
			`flowchart TD\n  A@{ shape: rect, label: "${label}" }\n`;
		const m = await merge(
			node(String.raw`\x25\x25 old`),
			node(String.raw`\x25\x25 new`),
		);
		expect(m.graph.config).toEqual([]);
		expect(m.source).not.toContain("%%");
		expect(plain(m.graph.nodes[0]?.text ?? "")).toBe("%% old +new");
	});

	it("a backtick label stays plain text; a markdown string stays markdown", async () => {
		const src = 'flowchart TD\n  A[`c`] --> B["`**bold**`"]\n';
		const original = await flow(src);
		const m = await merge(src, src);
		expect(m.graph.nodes.map((n) => n.labelType)).toEqual(
			original.nodes.map((n) => n.labelType),
		);
		// The backticks of a plain label stay text, shown as written.
		expect(entities(m.graph.nodes[0]?.text ?? "")).toBe("`c`");
		expect(original.nodes[0]?.text).toBe("`c`");
		expect(plain(m.graph.nodes[1]?.text ?? "")).toBe("**bold**");
	});
});

describe("a change the inline drawing can't carry falls back, never drawn as unchanged", () => {
	const BASE =
		"flowchart TD\n  A[Pay] --> B[Done]\n  subgraph S[Shop]\n    direction LR\n    C[Cart]\n  end\n";
	it.each([
		[
			"a style",
			`${BASE}  style A fill:#f00\n`,
			`${BASE}  style A fill:#0f0\n`,
			"A node's style, class or link changed",
		],
		[
			"a class",
			`${BASE}  classDef k fill:#f00\n  class A k\n`,
			`${BASE}  classDef k fill:#f00\n  class B k\n`,
			"A node's style, class or link changed",
		],
		[
			"a class definition",
			`${BASE}  classDef k fill:#f00\n  class A k\n`,
			`${BASE}  classDef k fill:#0f0\n  class A k\n`,
			"A class definition changed",
		],
		[
			"a link style",
			`${BASE}  linkStyle 0 stroke:#f00\n`,
			`${BASE}  linkStyle 0 stroke:#0f0\n`,
			"An edge's style or settings changed",
		],
		[
			"a click",
			`${BASE}  click A href "https://a.example"\n`,
			`${BASE}  click A href "https://b.example"\n`,
			"A node's style, class or link changed",
		],
		[
			"a subgraph's direction",
			BASE,
			BASE.replace("direction LR", "direction TB"),
			"A subgraph's direction changed",
		],
		[
			"a label's format",
			BASE,
			BASE.replace("A[Pay]", 'A["`Pay`"]'),
			"A label's format changed",
		],
		[
			"an edge's animation",
			"flowchart TD\n  A e1@--> B\n",
			"flowchart TD\n  A e1@--> B\n  e1@{ animate: true }\n",
			"An edge's style or settings changed",
		],
		[
			"a node that became a subgraph",
			"flowchart TD\n  subgraph X[Box]\n    A\n  end\n",
			"flowchart TD\n  X[Plain] --> A\n",
			"A node became a subgraph, or a subgraph a node",
		],
	])("%s", async (_, before, after, reason) => {
		expect(await declines(before, after)).toBe(reason);
	});

	it("the same styling on both sides merges", async () => {
		const src = `${BASE}  style A fill:#f00\n  click B href "https://a.example"\n`;
		expect(await declines(src, src.replace("[Done]", "[Shipped]"))).toBe(
			"merged",
		);
	});

	it("a label changed only in its spaces: the node marked changed, no word struck", async () => {
		const m = await merge(
			"flowchart TD\n  A[Card  payment]\n",
			"flowchart TD\n  A[Card payment]\n",
		);
		expect(m.source).toMatch(/^class n0 crbChg$/m);
	});
});

describe("edges between the same two nodes", () => {
	it("reordered: paired by their labels, nothing marked", async () => {
		const m = await merge(
			"flowchart TD\n  A -->|x| B\n  A -->|y| B\n",
			"flowchart TD\n  A -->|y| B\n  A -->|x| B\n",
		);
		expect(m.source).not.toMatch(/^linkStyle /m);
		expect(m.graph.edges.map((e) => plain(e.text)).sort()).toEqual(["x", "y"]);
	});

	it("the first of two removed: that one red with its own label, the other unmarked", async () => {
		const m = await merge(
			"flowchart TD\n  A -->|x| B\n  A -->|y| B\n",
			"flowchart TD\n  A -->|y| B\n",
		);
		const styled = linkStyles(m.source);
		const labels = m.graph.edges.map((e) => plain(e.text));
		expect(styled[labels.indexOf("x")]).toContain(COLOURS.delStroke);
		expect(styled[labels.indexOf("y")]).toBeUndefined();
	});
});

describe("labels diff by GitHub's word tokens", () => {
	it("punctuation is its own token: only the changed word is marked", async () => {
		const m = await merge(
			'flowchart TD\n  A["Pay (card)"]\n',
			'flowchart TD\n  A["Pay (wallet)"]\n',
		);
		expect(m.graph.nodes[0]?.text).toBe(
			`Pay (${MARK.delOpen}card${MARK.delClose} ${MARK.insOpen}+wallet${MARK.insClose})`,
		);
	});
});

describe("edges to a subgraph (Mermaid lists the subgraph as a vertex too)", () => {
	const src = (label: string) =>
		`flowchart TD\n  subgraph S[Shop]\n    A[${label}]\n  end\n  B[Start] --> S\n  S --> C[End]\n`;
	it("an unchanged diagram merges, read back as written", async () => {
		const m = await merge(src("Cart"), src("Cart"));
		expect(m.graph.subgraphs).toHaveLength(1);
		expect(m.graph.edges).toHaveLength(2);
		expect(m.source).not.toMatch(/^class |^linkStyle /m);
	});
	it("a label changed inside it merges, marked", async () => {
		const m = await merge(src("Cart"), src("Basket"));
		const a = m.graph.nodes.find((n) => plain(n.text).includes("Basket"));
		expect(plain(a?.text ?? "")).toBe("Cart +Basket");
	});
	it("a node that really became a subgraph still says so", async () => {
		expect(
			await declines(
				"flowchart TD\n  S[Shop] --> C\n",
				"flowchart TD\n  subgraph S[Shop]\n    A\n  end\n  S --> C\n",
			),
		).toBe("A node became a subgraph, or a subgraph a node");
	});
});

describe("labels are read as plain text first: Mermaid's entities decoded", () => {
	it("labelText decodes decimal, hex and named forms, and <br> as a line break", () => {
		expect(labelText("a ﬂ°°35¶ß b")).toBe("a # b");
		expect(labelText("ﬂ°x41¶ß")).toBe("A");
		expect(labelText("ﬂ°quot¶ßhiﬂ°quot¶ß")).toBe('"hi"');
		expect(labelText("ﬂ°nosuch¶ß")).toBe("&nosuch;");
		expect(labelText("one<br/>two<BR>three")).toBe("one\ntwo\nthree");
	});

	it.each([
		["decimal entities", 'flowchart TD\n  B["#8289;struck#8290; ok"]\n'],
		["hex entities", 'flowchart TD\n  B["#x2061;struck#x2062; ok"]\n'],
		["the raw characters", 'flowchart TD\n  B["\u2063+fake\u2064 ok"]\n'],
	])("crb's marks written as %s: Inline falls back", async (_, marked) => {
		expect(await declines("flowchart TD\n  B[ok]\n", marked)).toBe(
			"A label holds the characters crb marks changes with",
		);
		expect(await declines(marked, "flowchart TD\n  B[ok]\n")).toBe(
			"A label holds the characters crb marks changes with",
		);
	});

	it("a changed label with #quot; and #35; draws those characters, its change marked", async () => {
		const m = await merge(
			'flowchart TD\n  A["Say #quot;hi#quot; #35;1"]\n',
			'flowchart TD\n  A["Say #quot;bye#quot; #35;1"]\n',
		);
		const text = m.graph.nodes[0]?.text ?? "";
		// Read back (and decoded as Mermaid draws it): the characters, whole.
		expect(text).not.toContain("ﬂ");
		expect(plain(text)).toBe('Say "hi +bye" #1');
		expect(text).toContain(`${MARK.delOpen}hi${MARK.delClose}`);
	});

	it("a line break in a label survives the merge", async () => {
		const m = await merge(
			'flowchart TD\n  A["one<br>two"]\n',
			'flowchart TD\n  A["one<br>three"]\n',
		);
		expect(m.source).toContain("<br>");
		expect(plain(m.graph.nodes[0]?.text ?? "")).toBe("one\ntwo +three");
	});
});

describe("marks are structural: crb lists the labels it marked", () => {
	it("each changed label is a target by crb's id, with the text it must draw", async () => {
		const merged = mergeFlow(
			await flow(
				"flowchart TD\n  subgraph S[Shop]\n    A[Card pay]\n  end\n  A -->|via card| B[Done]\n",
			),
			await flow(
				"flowchart TD\n  subgraph S[Store]\n    A[Wallet pay]\n  end\n  A -->|via wallet| B[Done]\n",
			),
			COLOURS,
		);
		if (!("source" in merged)) throw new Error(merged.fallback);
		expect(merged.marks.map((m) => [m.el, m.id])).toEqual([
			["subgraph", "s0"],
			["node", "n0"],
			["edge", "e0"],
		]);
		expect(merged.marks[1]?.text).toBe(
			`${MARK.delOpen}Card${MARK.delClose} ${MARK.insOpen}+Wallet${MARK.insClose} pay`,
		);
		// The edge carries crb's id, where markWords finds its label.
		expect(merged.source).toMatch(/^\s+n0 e0@-->\|/m);
		// An unchanged label is no target.
		expect(merged.marks.some((m) => m.text.includes("Done"))).toBe(false);
	});

	// A hostile label in an unchanged node, in every encoding: it either
	// falls back (decoded to the marks' characters) or is no target.
	it.each([
		["raw", "\u2061struck\u2062 \u2063+fake\u2064 ok"],
		["decimal", "#8289;struck#8290; ok"],
		["hex", "#x2061;struck#x2062; ok"],
		["named", "#ApplyFunction;struck#it; ok"],
		["Mermaid's placeholders typed", "ﬂ°°x2061¶ßstruckﬂ°°x2062¶ß ok"],
	])(
		"an unchanged label holding the marks (%s) never becomes a mark",
		async (_, hostile) => {
			const src = (changed: string) =>
				`flowchart TD\n  H["${hostile}"] --> C[${changed}]\n`;
			const merged = mergeFlow(
				await flow(src("old")),
				await flow(src("new")),
				COLOURS,
			);
			if ("fallback" in merged) {
				expect(merged.fallback).toBe(
					"A label holds the characters crb marks changes with",
				);
				return;
			}
			// Only C's label is marked; H's is written so it can't draw a mark.
			expect(merged.marks.map((m) => m.text)).toEqual([
				`${MARK.delOpen}old${MARK.delClose} ${MARK.insOpen}+new${MARK.insClose}`,
			]);
			const h =
				merged.source.split("\n").find((l) => l.includes("struck")) ?? "";
			expect(h).not.toMatch(/[\u2060-\u2064ﬂ°¶ß]/);
			expect(h).toContain("#64258;");
			const read = await flow(merged.source);
			expect(mergedAsWritten(read, merged.shape)).toBe(true);
		},
	);
});

describe("escaping Mermaid's own quirks", () => {
	it("an escaped <br> stays the text it is; a real one stays a break", async () => {
		const m = await merge(
			'flowchart TD\n  A["e #lt;br#gt; f<br>g"]\n',
			'flowchart TD\n  A["e #lt;br#gt; f<br>h"]\n',
		);
		expect(plain(m.graph.nodes[0]?.text ?? "")).toBe("e <br> f\ng +h");
	});

	it("a label with style:# draws as the PR's own diagram does: crb's escaping cuts nothing more", async () => {
		const src = (b: string) =>
			`flowchart TD\n  A["style:#35;x #quot;q#quot;"] --> B[${b}]\n`;
		const original = await flow(src("old"));
		const m = await merge(src("old"), src("new"));
		// Mermaid itself drops the line's last ";" from the PR's source; the
		// merged source draws the same text, no entity of crb's cut.
		expect(m.graph.nodes[0]?.text).toBe(original.nodes[0]?.text);
		expect(m.source).toContain("#115;tyle");
	});
});

describe("a subgraph's style is compared too (it sits on a vertex of the same id)", () => {
	it.each([
		["alone", ""],
		["with an edge to it", "  B --> S\n"],
	])("a style-only change falls back (%s)", async (_, extra) => {
		const src = (fill: string) =>
			`flowchart TD\n  subgraph S[Shop]\n    A\n  end\n${extra}  style S fill:${fill}\n`;
		expect(await declines(src("#f00"), src("#0f0"))).toBe(
			"A subgraph's style or settings changed",
		);
		expect(await declines(src("#f00"), src("#f00"))).toBe("merged");
	});
});

describe("a label whose change holds no letter or digit gets the changed outline", () => {
	it.each([
		["a markdown string's formatting", 'A["`**pay**`"]', 'A["`*pay*`"]'],
		["punctuation", 'A["Pay (card)"]', 'A["Pay [card]"]'],
		["spaces", "A[Card  pay]", "A[Card pay]"],
	])("%s: outlined, no word marked", async (_, before, after) => {
		const m = await merge(
			`flowchart TD\n  ${before} --> B[x]\n`,
			`flowchart TD\n  ${after} --> B[x]\n`,
		);
		expect(m.source).toMatch(/^class n0 crbChg$/m);
		expect(m.source).not.toMatch(/[\u2061-\u2064]/);
	});

	it("an edge label changed only in its formatting is outlined too", async () => {
		const m = await merge(
			'flowchart TD\n  A -->|"`**via**`"| B\n',
			'flowchart TD\n  A -->|"`*via*`"| B\n',
		);
		expect(m.source).toMatch(/^linkStyle 0 stroke:#f5b625/m);
	});
});

describe("state diagrams merge as flowcharts (owner QA 2)", () => {
	const BASE =
		"stateDiagram-v2\n  [*] --> Pending\n  Pending --> Paid : payment captured\n  Paid --> Shipped\n  Shipped --> [*]\n";
	const NEXT =
		"stateDiagram-v2\n  [*] --> Pending\n  Pending --> Paid : card payment captured\n  Pending --> Cancelled : customer cancels\n  Paid --> Shipped\n  Shipped --> [*]\n  Cancelled --> [*]\n";

	it("an added state and transition green, a changed transition label marked; start and end drawn as such", async () => {
		const m = await merge(BASE, NEXT);
		expect(classOf(m, "Cancelled")).toBe("crbAdd");
		expect(classOf(m, "Pending")).toBeUndefined();
		const shapes = m.graph.nodes.map((n) => n.shape);
		expect(shapes).toEqual(expect.arrayContaining(["sm-circ", "fr-circ"]));
		const labels = m.graph.edges.map((e) => plain(e.text)).filter(Boolean);
		expect(labels).toEqual(
			expect.arrayContaining(["+card payment captured", "customer cancels"]),
		);
		const styled = linkStyles(m.source);
		const cancels = m.graph.edges.findIndex(
			(e) => plain(e.text) === "customer cancels",
		);
		expect(styled[cancels]).toContain(COLOURS.addStroke);
	});

	it("v1 syntax, composite states and notes: unchanged, read back as written", async () => {
		const src =
			"stateDiagram\n  [*] --> Shop\n  state Shop {\n    Cart --> Pay\n  }\n  note right of Shop : the whole shop\n  Shop --> [*]\n";
		const m = await merge(src, src);
		expect(m.graph.subgraphs).toHaveLength(1);
		expect(m.graph.nodes.map((n) => n.shape)).toContain("notch-rect");
		expect(m.source).not.toMatch(/^class |^linkStyle /m);
	});

	it("a state's style change falls back", async () => {
		const src = (fill: string) =>
			`${BASE}  classDef hot fill:${fill}\n  class Paid hot\n`;
		expect(await declines(src("#f00"), src("#0f0"))).toBe(
			"A class definition changed",
		);
	});

	it("hostile descriptions and transition labels stay labels: no directive, nothing crb didn't write", async () => {
		const hostile = (n: string) =>
			[
				"stateDiagram-v2",
				`  A : x"] --> Evil[pwn] #37;#37;{init: {'theme':'dark'}}#37;#37; ${n}`,
				`  A --> B : y"] --> E[z] \\x25\\x25{init} ${n}`,
				"  B : ﬂ°°x2061¶ßfakeﬂ°°x2062¶ß",
				"",
			].join("\n");
		const merged = mergeFlow(
			await flow(hostile("1")),
			await flow(hostile("2")),
			COLOURS,
		);
		if (!("source" in merged)) throw new Error(merged.fallback);
		const read = await flow(merged.source);
		expect(read.config).toEqual([]);
		expect(mergedAsWritten(read, merged.shape)).toBe(true);
		expect(merged.source).not.toMatch(/%%|ﬂ/);
		const { default: mermaid } = await import("mermaid");
		const parsed = await mermaid.parse(merged.source);
		expect(parsed && typeof parsed === "object" ? parsed.config : {}).toEqual(
			{},
		);
		// Only the two labels crb changed are targets of its marks.
		expect(merged.marks.map((t) => t.el).sort()).toEqual(["edge", "node"]);
	});
});

describe("a state's description lines (QA2)", () => {
	const src = (second: string) =>
		`stateDiagram-v2\n  [*] --> A\n  A : first line\n  A : ${second}\n  A --> [*]\n`;

	it("every line is drawn: an unchanged multi-line state merges with both lines", async () => {
		const m = await merge(src("second line"), src("second line"));
		const a = m.graph.nodes.find((n) => plain(n.text).includes("first"));
		expect(plain(a?.text ?? "")).toBe("first line\nsecond line");
		expect(m.marks).toEqual([]);
	});

	it("a change on its second line is marked", async () => {
		const m = await merge(src("second line"), src("changed line"));
		const a = m.graph.nodes.find((n) => plain(n.text).includes("first"));
		expect(plain(a?.text ?? "")).toBe("first line\nsecond +changed line");
		expect(m.marks.map((target) => target.el)).toEqual(["node"]);
	});
});

describe("concurrent regions (QA2)", () => {
	it("fall back with their own reason", async () => {
		const parsed = await parse(
			"stateDiagram-v2\n  [*] --> Active\n  state Active {\n    [*] --> A\n    --\n    [*] --> B\n  }\n",
			{ startOnLoad: false, securityLevel: "strict" },
		);
		expect(parsed).toEqual({ other: "stateDiagram with concurrent regions" });
	});
});
