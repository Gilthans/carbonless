// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { parse } from "./frame";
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
	return { source: merged.source, graph: await flow(merged.source) };
}

/** A merged node by its label (marks and Mermaid's entity forms read plainly). */
const plain = (text: string) =>
	text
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
		const ab = edges.findIndex((e) => e === `${idOf(m, "A")}>${idOf(m, "B")}`);
		const bc = edges.findIndex((e) => e === `${idOf(m, "B")}>${idOf(m, "C")}`);
		const ac = edges.findIndex((e) => e === `${idOf(m, "A")}>${idOf(m, "C")}`);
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
		expect(m.source).toMatch(
			new RegExp(`^style ${legacy?.id} fill:${COLOURS.delFill}`, "m"),
		);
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
		expect(quoted(`a${MARK.delOpen}b`)).toBe('"ab"');
		expect(quoted("two\nlines")).toBe('"two lines"');
	});

	it("each hostile label stays one node's label, before and after, changed or not", async () => {
		const graph = (labels: string[]): FlowGraph => ({
			direction: "TD",
			nodes: labels.map((text, i) => ({ id: `N${i}`, text, shape: "square" })),
			edges: labels.slice(1).map((_, i) => ({
				start: `N${i}`,
				end: `N${i + 1}`,
				text: labels[i] ?? "",
				type: "arrow_point",
				stroke: "normal",
				length: 1,
			})),
			subgraphs: [
				{ id: "G", title: HOSTILE[0] ?? "", members: ["N0"], dir: "" },
			],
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
