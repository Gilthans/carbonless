import type { FlowGraph } from "./frameApi";

/**
 * The inline diff of two flowcharts (CAR-436): one Mermaid source that
 * draws both, removed nodes and edges red, added green, a changed label
 * with its old words struck and its new ones `+`. Built from what
 * Mermaid's parser read of each side (FlowGraph), never from the text:
 * every id in the source is crb's own (`n0`, `s0`), every label quoted
 * and escaped (`quoted`), so nothing of the PR's can break out of it.
 * What it can't draw faithfully it declines, with the reason, and the
 * view shows the two sides instead.
 */

/** The colours the marks use (design tokens, as hex). */
export interface DiffColours {
	delFill: string;
	delStroke: string;
	delInk: string;
	addFill: string;
	addStroke: string;
	addInk: string;
	changed: string;
}

export type Merged = { source: string } | { fallback: string };

/**
 * Marks around a word in a label (zero-width, never in a PR's labels:
 * `quoted` strips them): struck and red, or `+` and green. They pass
 * through Mermaid as text; `markWords` (drawMermaid.ts) turns them into
 * coloured spans once the SVG is drawn.
 */
export const MARK = {
	delOpen: "\u2061",
	delClose: "\u2062",
	insOpen: "\u2063",
	insClose: "\u2064",
} as const;
const MARKS = /[\u2060-\u2064]/g;

/**
 * A label as a quoted Mermaid string: `"` and `#` as Mermaid's entities
 * (`#quot;`, `#35;`), a line break as a space, the marks' characters
 * gone. Nothing in it can end the string, so the label can't add a node,
 * an edge, a style or a directive.
 */
export function quoted(text: string): string {
	return `"${escaped(text.replace(MARKS, ""))}"`;
}

/** `quoted`'s escaping, marks kept (they're crb's). */
function escaped(text: string): string {
	return text
		.replace(/[\r\n]+/g, " ")
		.replace(/#/g, "#35;")
		.replace(/"/g, "#quot;");
}

/** A label with its old and new words marked (`MARK`), as a quoted string. */
function diffLabel(before: string, after: string): string {
	const a = words(before.replace(MARKS, ""));
	const b = words(after.replace(MARKS, ""));
	const ops = diffWords(a, b);
	// Little in common: the whole old label struck, then the new one.
	const kept = ops.filter((o) => o.op === "=").length;
	const out: string[] = [];
	if (kept * 2 < Math.max(a.length, b.length)) {
		for (const w of a) out.push(MARK.delOpen + w + MARK.delClose);
		for (const [i, w] of b.entries())
			out.push(`${MARK.insOpen}${i === 0 ? "+" : ""}${w}${MARK.insClose}`);
	} else {
		let inRun = false;
		for (const o of ops) {
			if (o.op === "=") out.push(o.word);
			else if (o.op === "-") out.push(MARK.delOpen + o.word + MARK.delClose);
			else
				out.push(`${MARK.insOpen}${inRun ? "" : "+"}${o.word}${MARK.insClose}`);
			inRun = o.op === "+";
		}
	}
	return `"${escaped(out.join(" "))}"`;
}

const words = (text: string) => text.split(/\s+/).filter((w) => w !== "");

/** Word-level LCS: what the two labels share, in order. */
function diffWords(
	a: readonly string[],
	b: readonly string[],
): { op: "=" | "-" | "+"; word: string }[] {
	const n = a.length;
	const m = b.length;
	// lcs[i * (m + 1) + j]: the longest run shared by a[i..] and b[j..].
	const lcs = new Array<number>((n + 1) * (m + 1)).fill(0);
	const at = (i: number, j: number) => lcs[i * (m + 1) + j] ?? 0;
	for (let i = n - 1; i >= 0; i--)
		for (let j = m - 1; j >= 0; j--)
			lcs[i * (m + 1) + j] =
				a[i] === b[j]
					? at(i + 1, j + 1) + 1
					: Math.max(at(i + 1, j), at(i, j + 1));
	const out: { op: "=" | "-" | "+"; word: string }[] = [];
	let i = 0;
	let j = 0;
	while (i < n || j < m) {
		const wa = a[i];
		const wb = b[j];
		if (wa !== undefined && wa === wb) {
			out.push({ op: "=", word: wa });
			i++;
			j++;
		} else if (
			wa !== undefined &&
			(wb === undefined || at(i + 1, j) >= at(i, j + 1))
		) {
			out.push({ op: "-", word: wa });
			i++;
		} else if (wb !== undefined) {
			out.push({ op: "+", word: wb });
			j++;
		}
	}
	return out;
}

/** A node's shape as Mermaid's bracket syntax around its label. */
const SHAPES: Readonly<Record<string, readonly [string, string]>> = {
	"": ["[", "]"],
	square: ["[", "]"],
	round: ["(", ")"],
	diamond: ["{", "}"],
	circle: ["((", "))"],
	doublecircle: ["(((", ")))"],
	stadium: ["([", "])"],
	subroutine: ["[[", "]]"],
	cylinder: ["[(", ")]"],
	hexagon: ["{{", "}}"],
	odd: [">", "]"],
	trapezoid: ["[/", "\\]"],
	inv_trapezoid: ["[\\", "/]"],
	lean_right: ["[/", "/]"],
	lean_left: ["[\\", "\\]"],
	ellipse: ["(-", "-)"],
};

/** A shape of the newer `@{ shape: … }` syntax: a lowercase name. */
const SHAPE_NAME = /^[a-z][a-z0-9-]*$/;

/** A node, as `id` with its shape around `label` (a quoted string). */
function nodeSource(id: string, shape: string, label: string): string | null {
	const brackets = SHAPES[shape];
	if (brackets) return `${id}${brackets[0]}${label}${brackets[1]}`;
	if (SHAPE_NAME.test(shape))
		return `${id}@{ shape: ${shape}, label: ${label} }`;
	return null;
}

type Edge = FlowGraph["edges"][number];

/** An edge's arrow, as Mermaid writes it (`-->`, `-.->`, `<==>`, `~~~`). */
function arrow(e: Edge): string | null {
	const len = Math.min(Math.max(Math.trunc(e.length) || 1, 1), 10);
	const double = e.type.startsWith("double_");
	const kind = double ? e.type.slice("double_".length) : e.type;
	const ends: Record<string, [string, string]> = {
		arrow_point: ["<", ">"],
		arrow_cross: ["x", "x"],
		arrow_circle: ["o", "o"],
		arrow_open: ["", ""],
	};
	const end = ends[kind];
	if (!end || (double && kind === "arrow_open")) return null;
	const start = double ? end[0] : "";
	if (e.stroke === "invisible")
		return double || kind !== "arrow_open" ? null : "~~~";
	if (e.stroke === "normal")
		return `${start}--${"-".repeat(len - 1)}${end[1] || "-"}`;
	if (e.stroke === "thick")
		return `${start}==${"=".repeat(len - 1)}${end[1] || "="}`;
	if (e.stroke === "dotted") return `${start}-${".".repeat(len)}-${end[1]}`;
	return null;
}

const sameEdge = (a: Edge, b: Edge) =>
	a.type === b.type && a.stroke === b.stroke && a.length === b.length;

/** A hex colour from the tokens, or a style can't be written. */
const HEX = /^#[0-9a-f]{3,8}$/i;

/**
 * `before` and `after` merged into one flowchart's source, or why not.
 * Declined: another direction, a node or subgraph moved to another
 * subgraph, an edge or shape Mermaid's syntax can't say as written.
 */
export function mergeFlow(
	before: FlowGraph,
	after: FlowGraph,
	colours: DiffColours,
): Merged {
	if (!Object.values(colours).every((c) => HEX.test(c)))
		return { fallback: "No colours to mark the changes with" };
	const dirOf = (g: FlowGraph) => g.direction || "TB";
	if (dirOf(before) !== dirOf(after))
		return { fallback: "The diagram's direction changed" };
	if (!/^(TB|TD|BT|LR|RL)$/.test(dirOf(after)))
		return { fallback: "A direction crb can't redraw" };

	// crb's own ids: node and subgraph ids are never the PR's text.
	const ids = new Map<string, string>();
	const subIds = new Map<string, string>();
	const before_ = {
		nodes: new Map(before.nodes.map((n) => [n.id, n])),
		subs: new Map(before.subgraphs.map((g) => [g.id, g])),
	};
	const after_ = {
		nodes: new Map(after.nodes.map((n) => [n.id, n])),
		subs: new Map(after.subgraphs.map((g) => [g.id, g])),
	};
	for (const g of [...after.subgraphs, ...before.subgraphs])
		if (!subIds.has(g.id)) subIds.set(g.id, `s${subIds.size}`);
	for (const n of [...after.nodes, ...before.nodes])
		if (!ids.has(n.id) && !subIds.has(n.id)) ids.set(n.id, `n${ids.size}`);

	// Where each node and subgraph sits, in each version.
	const parentIn = (g: FlowGraph) => {
		const parent = new Map<string, string>();
		for (const s of g.subgraphs)
			for (const m of s.members) if (!parent.has(m)) parent.set(m, s.id);
		return parent;
	};
	const pb = parentIn(before);
	const pa = parentIn(after);
	const parent = new Map<string, string | undefined>();
	for (const id of [...ids.keys(), ...subIds.keys()]) {
		const inBefore = before_.nodes.has(id) || before_.subs.has(id);
		const inAfter = after_.nodes.has(id) || after_.subs.has(id);
		if (inBefore && inAfter && pb.get(id) !== pa.get(id))
			return { fallback: "A node moved to another subgraph" };
		parent.set(id, inAfter ? pa.get(id) : pb.get(id));
	}

	const lines: string[] = [`flowchart ${dirOf(after)}`];
	const style = (fill: string, stroke: string, ink: string, dashed: boolean) =>
		`fill:${fill},stroke:${stroke},color:${ink}${dashed ? ",stroke-dasharray:5 4" : ""}`;
	lines.push(
		`classDef crbDel ${style(colours.delFill, colours.delStroke, colours.delInk, true)}`,
		`classDef crbAdd ${style(colours.addFill, colours.addStroke, colours.addInk, false)}`,
		`classDef crbChg stroke:${colours.changed},stroke-width:2px`,
	);
	const classes: string[] = [];

	// Nodes, each in its subgraph (nested), in the after's order, then the removed.
	const children = new Map<string | undefined, string[]>();
	for (const id of [...subIds.keys(), ...ids.keys()]) {
		const p = parent.get(id);
		children.set(p, [...(children.get(p) ?? []), id]);
	}
	const emit = (
		container: string | undefined,
		depth: number,
	): string | null => {
		for (const id of children.get(container) ?? []) {
			const pad = "  ".repeat(depth);
			const sub = subIds.get(id);
			if (sub) {
				const gb = before_.subs.get(id);
				const ga = after_.subs.get(id);
				const title =
					gb && ga
						? gb.title === ga.title
							? quoted(ga.title)
							: diffLabel(gb.title, ga.title)
						: quoted((ga ?? gb)?.title ?? "");
				lines.push(`${pad}subgraph ${sub}[${title}]`);
				const dir = (ga ?? gb)?.dir ?? "";
				if (/^(TB|TD|BT|LR|RL)$/.test(dir))
					lines.push(`${pad}  direction ${dir}`);
				const inner = emit(id, depth + 1);
				if (inner) return inner;
				lines.push(`${pad}end`);
				if (!ga)
					lines.push(
						`style ${sub} ${style(colours.delFill, colours.delStroke, colours.delInk, true)}`,
					);
				else if (!gb)
					lines.push(
						`style ${sub} ${style(colours.addFill, colours.addStroke, colours.addInk, false)}`,
					);
				continue;
			}
			const own = ids.get(id);
			if (!own) continue;
			const nb = before_.nodes.get(id);
			const na = after_.nodes.get(id);
			const node = na ?? nb;
			if (!node) continue;
			const label =
				nb && na && nb.text !== na.text
					? diffLabel(nb.text, na.text)
					: quoted(node.text);
			const line = nodeSource(own, node.shape, label);
			if (line === null) return `A shape crb can't redraw (${node.shape})`;
			lines.push(pad + line);
			if (!na) classes.push(`class ${own} crbDel`);
			else if (!nb) classes.push(`class ${own} crbAdd`);
			else if (nb.shape !== na.shape) classes.push(`class ${own} crbChg`);
		}
		return null;
	};
	const declined = emit(undefined, 1);
	if (declined) return { fallback: declined };

	// Edges: paired by their two ends, in order; one that changed its kind
	// shows twice (the old struck red, the new green).
	const endpoint = (id: string) => ids.get(id) ?? subIds.get(id);
	const key = (e: Edge) => `${e.start}\u0000${e.end}`;
	const groups = new Map<string, { before: Edge[]; after: Edge[] }>();
	for (const e of before.edges) {
		const g = groups.get(key(e)) ?? { before: [], after: [] };
		g.before.push(e);
		groups.set(key(e), g);
	}
	for (const e of after.edges) {
		const g = groups.get(key(e)) ?? { before: [], after: [] };
		g.after.push(e);
		groups.set(key(e), g);
	}
	let index = 0;
	const linkStyles: string[] = [];
	const edgeLine = (e: Edge, label: string | null, mark?: "del" | "add") => {
		const a = endpoint(e.start);
		const b = endpoint(e.end);
		const shaft = arrow(e);
		if (!a || !b) return "An edge to something the diagram doesn't define";
		if (!shaft) return `An edge crb can't redraw (${e.stroke} ${e.type})`;
		lines.push(`  ${a} ${shaft}${label ? `|${label}|` : ""} ${b}`);
		if (mark === "del")
			linkStyles.push(
				`linkStyle ${index} stroke:${colours.delStroke},stroke-width:2px,stroke-dasharray:5 4`,
			);
		if (mark === "add")
			linkStyles.push(
				`linkStyle ${index} stroke:${colours.addStroke},stroke-width:2px`,
			);
		index++;
		return null;
	};
	const labelOf = (e: Edge) => (e.text ? quoted(e.text) : null);
	for (const g of groups.values()) {
		const pairs = Math.min(g.before.length, g.after.length);
		for (let i = 0; i < Math.max(g.before.length, g.after.length); i++) {
			const eb = g.before[i];
			const ea = g.after[i];
			let declinedEdge: string | null = null;
			if (i < pairs && eb && ea && sameEdge(eb, ea)) {
				const label =
					eb.text === ea.text
						? labelOf(ea)
						: eb.text || ea.text
							? diffLabel(eb.text, ea.text)
							: null;
				declinedEdge = edgeLine(ea, label);
			} else {
				if (eb) declinedEdge = edgeLine(eb, labelOf(eb), "del");
				if (!declinedEdge && ea)
					declinedEdge = edgeLine(ea, labelOf(ea), "add");
			}
			if (declinedEdge) return { fallback: declinedEdge };
		}
	}
	lines.push(...classes, ...linkStyles);
	return { source: `${lines.join("\n")}\n` };
}
