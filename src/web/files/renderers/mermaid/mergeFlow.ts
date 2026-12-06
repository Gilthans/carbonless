import { tokenize } from "../../../../shared/tokenize";
import type { FlowGraph } from "./frameApi";

/**
 * The inline diff of two flowcharts (CAR-436): one Mermaid source that
 * draws both, removed nodes and edges red, added green, a changed label
 * with its old words struck and its new ones `+`. Built from what
 * Mermaid's parser read of each side (FlowGraph), never from the text:
 * every id in the source is crb's own (`n0`, `s0`), every label quoted
 * and escaped (`quoted`), so nothing of the PR's can break out of it;
 * drawInline then reads the merged source back and refuses anything it
 * didn't write (`MergedShape`). A change it can't draw (styling, a link,
 * a subgraph's direction, a label's format) it declines, with the
 * reason, and the view shows the two sides instead: the drawing never
 * claims unchanged what changed.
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

/** What the merged source defines: drawInline checks it read back as this. */
export interface MergedShape {
	nodes: string[];
	subgraphs: string[];
	edges: number;
}

/**
 * A label crb marked, and the text it must draw (its marks in place): the
 * only labels `markWords` colours. `id` is crb's: a node (`n0`), a
 * subgraph (`s0`) or an edge (`e0`, its explicit edge id).
 */
export interface MarkTarget {
	el: "node" | "subgraph" | "edge";
	id: string;
	text: string;
}

export type Merged =
	| { source: string; shape: MergedShape; marks: MarkTarget[] }
	| { fallback: string };

/** The class names the merged source defines (crb's own). */
export const MERGE_CLASSES = ["crbDel", "crbAdd", "crbChg"] as const;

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
 * A label as a quoted Mermaid string. Whatever Mermaid or a `@{}` node's
 * YAML would read as something else is written as Mermaid's entity
 * (decoded only in the drawn text, after directives are read): `#`, `"`,
 * `%` (a directive's `%%`), `\` (a YAML escape), a backtick (a markdown
 * string); a line break as a space; the marks' characters gone. Nothing
 * in it can end the string, start a directive or fake crb's marks.
 * `markdown`: the author's markdown string, kept one (backticks around).
 */
export function quoted(text: string, markdown = false): string {
	const inner = escaped(text.replace(MARKS, ""));
	return markdown ? `"\`${inner}\`"` : `"${inner}"`;
}

/** `quoted`'s escaping, marks kept (they're crb's). */
function escaped(text: string): string {
	return (
		text
			.replace(/#/g, "#35;")
			.replace(/"/g, "#quot;")
			.replace(/%/g, "#37;")
			.replace(/\\/g, "#92;")
			.replace(/`/g, "#96;")
			.replace(/&/g, "#amp;")
			.replace(/</g, "#lt;")
			.replace(/>/g, "#gt;")
			// Mermaid's own entity placeholder characters (its decodeEntities
			// reads them anywhere in the drawn text): never the PR's raw.
			.replace(/\uFB02/g, "#64258;")
			.replace(/\u00B0/g, "#176;")
			.replace(/\u00B6/g, "#182;")
			.replace(/\u00DF/g, "#223;")
			// Mermaid drops a `;` from a line with `style…:…#…;` or
			// `classDef…:…#…;` in it, which would cut an entity crb wrote.
			.replace(/style/g, "#115;tyle")
			.replace(/classDef/g, "#99;lassDef")
			.replace(/\r\n?|\n/g, "<br>")
	);
}

/**
 * A label with its old and new words marked (`MARK`), as a quoted string:
 * GitHub's word tokens (src/shared/tokenize.ts, as the rows' word marks),
 * with an edit script of its own: the rows' `wordMarks` gives each side's
 * changed ranges, and a label needs old and new interleaved in one line.
 */
function diffLabel(
	before: string,
	after: string,
	markdown: boolean,
): { quoted: string; marked: string } {
	const a = tokenize(before.replace(MARKS, ""));
	const b = tokenize(after.replace(MARKS, ""));
	const ops = diffTokens(a, b);
	const words = (t: readonly string[]) => t.filter((w) => w.trim()).length;
	const kept = ops.filter((o) => o.op === "=" && o.token.trim()).length;
	const out: string[] = [];
	const wrap = (open: string, close: string, token: string) =>
		token.trim() ? open + token + close : token;
	// Little in common: the whole old label struck, then the new one.
	if (kept * 2 < Math.max(words(a), words(b))) {
		for (const t of a) out.push(wrap(MARK.delOpen, MARK.delClose, t));
		out.push(" ");
		let first = true;
		for (const t of b) {
			out.push(
				wrap(MARK.insOpen, MARK.insClose, first && t.trim() ? `+${t}` : t),
			);
			if (t.trim()) first = false;
		}
	} else {
		let inRun = false;
		let last: "=" | "-" | "+" = "=";
		for (const o of ops) {
			if (o.op === "=") {
				out.push(o.token);
				if (o.token.trim()) inRun = false;
			} else if (o.op === "-") {
				out.push(wrap(MARK.delOpen, MARK.delClose, o.token));
			} else {
				// A space between a struck run and the new one: two words, not one.
				if (last === "-" && o.token.trim()) out.push(" ");
				const plus = !inRun && o.token.trim() ? "+" : "";
				out.push(wrap(MARK.insOpen, MARK.insClose, plus + o.token));
				if (o.token.trim()) inRun = true;
			}
			if (o.token.trim()) last = o.op;
		}
	}
	const marked = out.join("");
	return { quoted: markedQuoted(marked, markdown), marked };
}

/** A marked label quoted: escaped as `quoted` is, its marks kept. */
function markedQuoted(text: string, markdown: boolean): string {
	const inner = escaped(text);
	return markdown ? `"\`${inner}\`"` : `"${inner}"`;
}

/** Token-level LCS: what the two labels share, in order. */
function diffTokens(
	a: readonly string[],
	b: readonly string[],
): { op: "=" | "-" | "+"; token: string }[] {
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
	const out: { op: "=" | "-" | "+"; token: string }[] = [];
	let i = 0;
	let j = 0;
	while (i < n || j < m) {
		const ta = a[i];
		const tb = b[j];
		if (ta !== undefined && ta === tb) {
			out.push({ op: "=", token: ta });
			i++;
			j++;
		} else if (
			ta !== undefined &&
			(tb === undefined || at(i + 1, j) >= at(i, j + 1))
		) {
			out.push({ op: "-", token: ta });
			i++;
		} else if (tb !== undefined) {
			out.push({ op: "+", token: tb });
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

const sameKind = (a: Edge, b: Edge) =>
	a.type === b.type && a.stroke === b.stroke && a.length === b.length;

/**
 * The edges between the same two ends, paired: first those that match
 * whole (kind and label), so a reorder isn't a change; then the rest in
 * order. Unpaired: removed (before) or added (after).
 */
function pairEdges(
	before: readonly Edge[],
	after: readonly Edge[],
): { before?: Edge; after?: Edge }[] {
	const leftA = [...after];
	const out: { before?: Edge; after?: Edge }[] = [];
	const unpaired: Edge[] = [];
	for (const eb of before) {
		const k = leftA.findIndex(
			(ea) => sameKind(eb, ea) && eb.text === ea.text && eb.fp === ea.fp,
		);
		if (k >= 0) out.push({ before: eb, after: leftA.splice(k, 1)[0] });
		else unpaired.push(eb);
	}
	for (const [i, eb] of unpaired.entries())
		out.push({ before: eb, after: leftA[i] });
	for (const ea of leftA.slice(unpaired.length)) out.push({ after: ea });
	return out;
}

/** A hex colour from the tokens, or a style can't be written. */
const HEX = /^#[0-9a-f]{3,8}$/i;
const DIRECTION = /^(TB|TD|BT|LR|RL)$/;

/**
 * `before` and `after` merged into one flowchart's source, or why not.
 * Declined: what the merged drawing couldn't show (see the module's doc).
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
	if (!DIRECTION.test(dirOf(after)))
		return { fallback: "A direction crb can't redraw" };
	if (before.classDefs !== after.classDefs)
		return { fallback: "A class definition changed" };

	// The marks' characters in a label (in any form: the parse decoded
	// Mermaid's entities): it could pass for crb's marks.
	const labels = (g: FlowGraph) => [
		...g.nodes.map((n) => n.text),
		...g.edges.map((e) => e.text),
		...g.subgraphs.map((s) => s.title),
	];
	if (
		[...labels(before), ...labels(after)].some((t) => /[\u2060-\u2064]/.test(t))
	)
		return { fallback: "A label holds the characters crb marks changes with" };
	const sb = new Map(before.subgraphs.map((g) => [g.id, g]));
	const sa = new Map(after.subgraphs.map((g) => [g.id, g]));
	// Mermaid lists a subgraph an edge points at as a vertex too: not a node.
	const nb = new Map(
		before.nodes.filter((n) => !sb.has(n.id)).map((n) => [n.id, n]),
	);
	const na = new Map(
		after.nodes.filter((n) => !sa.has(n.id)).map((n) => [n.id, n]),
	);
	for (const id of new Set([...nb.keys(), ...na.keys()]))
		if ((nb.has(id) && sa.has(id)) || (na.has(id) && sb.has(id)))
			return { fallback: "A node became a subgraph, or a subgraph a node" };
	// What changed that the drawing doesn't carry: shown side by side.
	for (const [id, n] of na) {
		const o = nb.get(id);
		if (!o) continue;
		if (o.labelType !== n.labelType)
			return { fallback: "A label's format changed" };
		if (o.fp !== n.fp)
			return { fallback: "A node's style, class or link changed" };
	}
	for (const [id, g] of sa) {
		const o = sb.get(id);
		if (!o) continue;
		if (o.dir !== g.dir) return { fallback: "A subgraph's direction changed" };
		if (o.labelType !== g.labelType)
			return { fallback: "A label's format changed" };
		if (o.fp !== g.fp)
			return { fallback: "A subgraph's style or settings changed" };
	}

	// crb's own ids: node and subgraph ids are never the PR's text.
	const ids = new Map<string, string>();
	const subIds = new Map<string, string>();
	for (const g of [...after.subgraphs, ...before.subgraphs])
		if (!subIds.has(g.id)) subIds.set(g.id, `s${subIds.size}`);
	for (const id of [...na.keys(), ...nb.keys()])
		if (!ids.has(id)) ids.set(id, `n${ids.size}`);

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
		const inBefore = nb.has(id) || sb.has(id);
		const inAfter = na.has(id) || sa.has(id);
		if (inBefore && inAfter && pb.get(id) !== pa.get(id))
			return { fallback: "A node moved to another subgraph" };
		parent.set(id, inAfter ? pa.get(id) : pb.get(id));
	}

	const lines: string[] = [`flowchart ${dirOf(after)}`];
	const style = (fill: string, stroke: string, ink: string, dashed: boolean) =>
		`fill:${fill},stroke:${stroke},color:${ink}${dashed ? ",stroke-dasharray:5 4" : ""}`;
	const delStyle = style(
		colours.delFill,
		colours.delStroke,
		colours.delInk,
		true,
	);
	const addStyle = style(
		colours.addFill,
		colours.addStroke,
		colours.addInk,
		false,
	);
	lines.push(
		`classDef crbDel ${delStyle}`,
		`classDef crbAdd ${addStyle}`,
		`classDef crbChg stroke:${colours.changed},stroke-width:2px`,
	);
	/**
	 * The two labels differ only where no letter or digit changed (spaces,
	 * punctuation, a markdown string's `**` or `*`): no word to strike or
	 * `+`, so the element gets the changed outline instead.
	 */
	const blankOnly = (a?: string, b?: string) =>
		a !== undefined &&
		b !== undefined &&
		a !== b &&
		a.replace(/[^\p{L}\p{N}]/gu, "") === b.replace(/[^\p{L}\p{N}]/gu, "");

	const classes: string[] = [];
	const marks: MarkTarget[] = [];
	/** A label quoted; a changed one marked, and noted as `el`/`id`'s mark. */
	const label = (
		o: { text: string; labelType: string } | undefined,
		n: { text: string; labelType: string } | undefined,
		target: Omit<MarkTarget, "text">,
	) => {
		const shown = n ?? o;
		const markdown = shown?.labelType === "markdown";
		if (o && n && o.text !== n.text && !blankOnly(o.text, n.text)) {
			const d = diffLabel(o.text, n.text, markdown);
			marks.push({ ...target, text: d.marked });
			return d.quoted;
		}
		return quoted(shown?.text ?? "", markdown);
	};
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
				const gb = sb.get(id);
				const ga = sa.get(id);
				const g = ga ?? gb;
				const title =
					gb && ga
						? label(
								{ text: gb.title, labelType: gb.labelType },
								{ text: ga.title, labelType: ga.labelType },
								{ el: "subgraph", id: sub },
							)
						: quoted(g?.title ?? "", g?.labelType === "markdown");
				lines.push(`${pad}subgraph ${sub}[${title}]`);
				if (g && DIRECTION.test(g.dir))
					lines.push(`${pad}  direction ${g.dir}`);
				const inner = emit(id, depth + 1);
				if (inner) return inner;
				lines.push(`${pad}end`);
				// `class`, not `style`: a style line would define a node of its own.
				if (!ga) classes.push(`class ${sub} crbDel`);
				else if (!gb) classes.push(`class ${sub} crbAdd`);
				else if (blankOnly(gb.title, ga.title))
					classes.push(`class ${sub} crbChg`);
				continue;
			}
			const own = ids.get(id);
			const o = nb.get(id);
			const n = na.get(id);
			const node = n ?? o;
			if (!own || !node) continue;
			const line = nodeSource(
				own,
				node.shape,
				label(o, n, { el: "node", id: own }),
			);
			if (line === null) return `A shape crb can't redraw (${node.shape})`;
			lines.push(pad + line);
			if (!n) classes.push(`class ${own} crbDel`);
			else if (!o) classes.push(`class ${own} crbAdd`);
			else if (o.shape !== n.shape || blankOnly(o.text, n.text))
				classes.push(`class ${own} crbChg`);
		}
		return null;
	};
	const declined = emit(undefined, 1);
	if (declined) return { fallback: declined };

	// Edges: paired by their two ends (pairEdges); one that changed its kind
	// shows twice (the old struck red, the new green).
	const endpoint = (id: string) => ids.get(id) ?? subIds.get(id);
	const key = (e: Edge) => `${e.start}\u0000${e.end}`;
	const groups = new Map<string, { before: Edge[]; after: Edge[] }>();
	for (const [side, list] of [
		["before", before.edges],
		["after", after.edges],
	] as const)
		for (const e of list) {
			const g = groups.get(key(e)) ?? { before: [], after: [] };
			g[side].push(e);
			groups.set(key(e), g);
		}
	let index = 0;
	const linkStyles: string[] = [];
	const edgeLine = (
		e: Edge,
		text: string | null,
		mark?: "del" | "add" | "chg",
	): string | null => {
		const a = endpoint(e.start);
		const b = endpoint(e.end);
		const shaft = arrow(e);
		if (!a || !b) return "An edge to something the diagram doesn't define";
		if (!shaft) return `An edge crb can't redraw (${e.stroke} ${e.type})`;
		// crb's own edge id (`e0`): where markWords finds its label.
		lines.push(`  ${a} e${index}@${shaft}${text ? `|${text}|` : ""} ${b}`);
		const stroke =
			mark === "del"
				? `stroke:${colours.delStroke},stroke-width:2px,stroke-dasharray:5 4`
				: mark === "add"
					? `stroke:${colours.addStroke},stroke-width:2px`
					: mark === "chg"
						? `stroke:${colours.changed},stroke-width:2px`
						: null;
		if (stroke) linkStyles.push(`linkStyle ${index} ${stroke}`);
		index++;
		return null;
	};
	const edgeLabel = (e: Edge) =>
		e.text ? quoted(e.text, e.labelType === "markdown") : null;
	for (const g of groups.values()) {
		for (const { before: eb, after: ea } of pairEdges(g.before, g.after)) {
			let declinedEdge: string | null = null;
			if (eb && ea && sameKind(eb, ea)) {
				if (eb.fp !== ea.fp)
					return { fallback: "An edge's style or settings changed" };
				if (eb.labelType !== ea.labelType && (eb.text || ea.text))
					return { fallback: "A label's format changed" };
				const text =
					eb.text === ea.text
						? edgeLabel(ea)
						: eb.text || ea.text
							? label(eb, ea, { el: "edge", id: `e${index}` })
							: null;
				declinedEdge = edgeLine(
					ea,
					text,
					blankOnly(eb.text, ea.text) ? "chg" : undefined,
				);
			} else {
				if (eb) declinedEdge = edgeLine(eb, edgeLabel(eb), "del");
				if (!declinedEdge && ea)
					declinedEdge = edgeLine(ea, edgeLabel(ea), "add");
			}
			if (declinedEdge) return { fallback: declinedEdge };
		}
	}
	lines.push(...classes, ...linkStyles);
	return {
		source: `${lines.join("\n")}\n`,
		marks,
		shape: {
			nodes: [...ids.values()],
			subgraphs: [...subIds.values()],
			edges: index,
		},
	};
}
