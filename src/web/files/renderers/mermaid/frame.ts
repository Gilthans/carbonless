import mermaid from "mermaid";
import type {
	FlowGraph,
	FrameApi,
	FrameConfig,
	FrameDrawn,
	FrameParsed,
} from "./frameApi";

/**
 * Mermaid in its frame (mermaid-frame.html, CAR-436): Mermaid lays a
 * diagram out in this document, whose policy lets it load nothing, so a
 * diagram's CSS can't fetch anything while it is measured. The page asks
 * through `window.crbMermaid` (mermaidFrame.ts) and gets the SVG's text.
 */

/** Mermaid's message, trimmed: shown as text, never as markup. */
export function messageOf(error: unknown): string {
	const raw =
		error !== null && typeof error === "object" && "message" in error
			? String((error as { message: unknown }).message)
			: typeof error === "string"
				? error
				: "";
	const text = raw.trim();
	if (!text) return "Mermaid couldn't draw this diagram";
	return text.length > 2000 ? `${text.slice(0, 2000)}…` : text;
}

let configured = false;

function configure(config: FrameConfig) {
	if (configured) return;
	mermaid.initialize(config);
	configured = true;
}

/**
 * `source` drawn with id `id`: the SVG Mermaid serialized, or its message.
 * Mermaid's scratch nodes are removed whatever happens: a failed draw (a
 * classDef that breaks its style rules) can leave them in the body.
 */
async function render(
	id: string,
	source: string,
	config: FrameConfig,
): Promise<FrameDrawn> {
	configure(config);
	try {
		const { svg } = await mermaid.render(id, source);
		return { svg };
	} catch (error) {
		return { error: messageOf(error) };
	} finally {
		for (const el of document.querySelectorAll(
			`[id="d${id}"], [id="${id}"], [id="i${id}"]`,
		)) {
			el.remove();
		}
	}
}

/**
 * A label's format: a markdown string, or plain (quoted or not: a quote
 * changes nothing drawn).
 */
const labelTypeOf = (value: unknown) =>
	value === "markdown" ? "markdown" : "text";

/** The db's text for a field: a string, or "". */
const str = (value: unknown) => (typeof value === "string" ? value : "");

/** A code point as text; one out of range as the replacement character. */
const codePoint = (n: number) =>
	Number.isInteger(n) && n >= 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff)
		? String.fromCodePoint(n)
		: "\ufffd";

let scratch: HTMLTextAreaElement | undefined;

/** A named HTML entity's text (`quot` → `"`), or null when it names none. */
function named(name: string): string | null {
	scratch ??= document.createElement("textarea");
	scratch.innerHTML = `&${name};`;
	const value = scratch.value;
	return value === `&${name};` ? null : value;
}

/**
 * A label as plain text (CAR-436): Mermaid's entity forms, which its
 * parser keeps as placeholders (`#35;` → `ﬂ°°35¶ß`, `#quot;` →
 * `ﬂ°quot¶ß`), decimal, hex or named, read as the characters they stand
 * for, and a `<br>` as a line break. The merge diffs and checks this
 * text, then writes it out escaped again (mergeFlow's `quoted`).
 */
export function labelText(value: unknown): string {
	// A break first: an escaped `#lt;br#gt;` stays the text it is.
	return str(value)
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/\uFB02\u00B0\u00B0\+?(\d+)\u00B6\u00DF/g, (_, n: string) =>
			codePoint(Number(n)),
		)
		.replace(/\uFB02\u00B0(\w+)\u00B6\u00DF/g, (_, name: string) =>
			/^x[0-9a-f]+$/i.test(name)
				? codePoint(Number.parseInt(name.slice(1), 16))
				: (named(name) ?? `&${name};`),
		);
}

/**
 * A fingerprint of `record` without `drawn` (what the merge draws, or
 * what differs by order alone): its other fields, sorted, as JSON.
 */
function fingerprint(
	record: Record<string, unknown>,
	drawn: readonly string[],
	extra: Record<string, unknown> = {},
): string {
	const rest: Record<string, unknown> = { ...extra };
	for (const key of Object.keys(record).sort())
		if (!drawn.includes(key) && record[key] !== undefined)
			rest[key] = record[key];
	const meta = record.metadata;
	if (meta && typeof meta === "object") {
		const {
			shape: _s,
			label: _l,
			labelType: _t,
			...other
		} = meta as Record<string, unknown>;
		rest.metadata = other;
	}
	try {
		return JSON.stringify(rest, (_k, v) =>
			v instanceof Map ? [...v.entries()] : v instanceof Set ? [...v] : v,
		);
	} catch {
		return "?";
	}
}

/**
 * `source` parsed by Mermaid (nothing drawn): a flowchart's nodes, edges
 * and subgraphs from its db, copied into plain data, with fingerprints of
 * what a merge can't draw and the config its directives set; another type
 * by name.
 */
export async function parse(
	source: string,
	config: FrameConfig,
): Promise<FrameParsed> {
	configure(config);
	try {
		const parsed = await mermaid.parse(source);
		const diagram = await mermaid.mermaidAPI.getDiagramFromText(source);
		const config = configKeys(parsed);
		if (diagram.type === "stateDiagram") return stateFlow(diagram.db, config);
		if (!/^flowchart/.test(diagram.type)) return { other: diagram.type };
		const db = diagram.db as unknown as {
			getDirection(): unknown;
			getVertices(): Map<string, Record<string, unknown>>;
			getEdges(): Record<string, unknown>[];
			getSubGraphs(): Record<string, unknown>[];
			getClasses(): Map<string, unknown>;
			tooltips?: Map<string, unknown>;
		};
		const classes = db.getClasses();
		const vertices = db.getVertices();
		const flow: FlowGraph = {
			direction: str(db.getDirection()),
			nodes: [...db.getVertices().values()].map((v) => ({
				id: str(v.id),
				text: labelText(v.text),
				shape: str(v.type),
				labelType: labelTypeOf(v.labelType),
				fp: fingerprint(
					v,
					["id", "domId", "text", "type", "labelType", "metadata"],
					{
						tooltip: db.tooltips?.get(str(v.id)),
					},
				),
			})),
			edges: db.getEdges().map((e) => ({
				start: str(e.start),
				end: str(e.end),
				text: labelText(e.text),
				type: str(e.type),
				stroke: str(e.stroke),
				length: typeof e.length === "number" ? e.length : 1,
				labelType: labelTypeOf(e.labelType),
				fp: fingerprint(e, [
					"start",
					"end",
					"text",
					"type",
					"stroke",
					"length",
					"labelType",
					// Mermaid's own id differs by position; a user's own counts.
					...(e.isUserDefinedId ? [] : ["id"]),
				]),
			})),
			subgraphs: db.getSubGraphs().map((g) => ({
				id: str(g.id),
				title: labelText(g.title),
				members: Array.isArray(g.nodes) ? g.nodes.map(str) : [],
				dir: str(g.dir),
				labelType: labelTypeOf(g.labelType),
				// A `style S …` lands on a vertex S, not the subgraph: folded in.
				fp: fingerprint(g, ["id", "title", "nodes", "dir", "labelType"], {
					vertexStyles: vertices.get(str(g.id))?.styles,
					vertexClasses: vertices.get(str(g.id))?.classes,
				}),
			})),
			classDefs: fingerprint(Object.fromEntries(classes), []),
			classNames: [...classes.keys()],
			config,
		};
		return { flow };
	} catch (error) {
		return { error: messageOf(error) };
	}
}

/** The config a source's directives or front matter set (keys). */
function configKeys(parsed: unknown): string[] {
	const config =
		parsed && typeof parsed === "object"
			? (parsed as { config?: unknown }).config
			: undefined;
	return config && typeof config === "object" ? Object.keys(config) : [];
}

/**
 * A state's kind as a flowchart shape (mergeFlow's names): the start a
 * small filled circle, the end a framed one, a choice a diamond, a fork
 * or join a bar, a note a card. Others (a divider) aren't redrawn.
 */
const STATE_SHAPES: Readonly<Record<string, string>> = {
	rect: "round",
	rectWithTitle: "round",
	stateStart: "sm-circ",
	stateEnd: "fr-circ",
	choice: "diamond",
	fork: "fork",
	join: "fork",
	note: "notch-rect",
};

/**
 * A state diagram (v1 or v2) as a flowchart (CAR-436): its states as
 * nodes, composite states as subgraphs, transitions (and a note's dashed
 * link) as edges, from Mermaid's own layout data (`db.getData()`), so the
 * flowchart merge, its read-back guard and structural marks serve it too.
 * A note's group is no subgraph of its own: the note sits where its
 * group does. A kind crb can't redraw is a FlowGraph it declines.
 */
function stateFlow(dbValue: unknown, config: string[]): FrameParsed {
	const db = dbValue as {
		getData(): {
			nodes: Record<string, unknown>[];
			edges: Record<string, unknown>[];
		};
		getDirection?(): unknown;
		getClasses?(): Map<string, unknown>;
	};
	const data = db.getData();
	const nodes = new Map(data.nodes.map((n) => [str(n.id), n]));
	const isNoteGroup = (n: Record<string, unknown> | undefined) =>
		n?.shape === "noteGroup";
	/** A node's subgraph: its parent, a note's group read through. */
	const parentOf = (n: Record<string, unknown>): string | undefined => {
		let p = str(n.parentId) || undefined;
		while (p && isNoteGroup(nodes.get(p)))
			p = str(nodes.get(p)?.parentId) || undefined;
		return p;
	};
	const flowNodes: FlowGraph["nodes"] = [];
	const subgraphs: FlowGraph["subgraphs"] = [];
	for (const n of data.nodes) {
		if (isNoteGroup(n)) continue;
		const id = str(n.id);
		const fp = fingerprint(
			{
				css: n.cssCompiledStyles,
				classes: str(n.cssClasses)
					.replace(/\bstatediagram-\w+\b/g, "")
					.trim(),
				styles: n.cssStyles,
			},
			[],
		);
		if (n.isGroup) {
			// A concurrent region: an untitled group, its id Mermaid's own
			// (new on every parse), nothing to match across versions.
			if (!str(n.label).trim())
				return { other: "stateDiagram with concurrent regions" };
			subgraphs.push({
				id,
				title: labelText(n.label),
				members: data.nodes
					.filter((m) => !isNoteGroup(m) && parentOf(m) === id)
					.map((m) => str(m.id)),
				dir: str(n.dir),
				labelType: labelTypeOf(n.labelType),
				fp,
			});
			continue;
		}
		const shape = STATE_SHAPES[str(n.shape)];
		if (!shape) return { other: `stateDiagram with a ${str(n.shape)}` };
		const ends = n.shape === "stateStart" || n.shape === "stateEnd";
		// Every description line (`A : first`, `A : second`), each its own
		// line of the label: drawn and diffed, never dropped.
		const lines = [
			str(n.label),
			...(Array.isArray(n.description) ? n.description.map(str) : []),
		].filter((line, i, all) => line && all.indexOf(line) === i);
		flowNodes.push({
			id,
			text: ends ? "" : labelText(lines.join("<br>")),
			shape,
			labelType: labelTypeOf(n.labelType),
			fp,
		});
	}
	const edges: FlowGraph["edges"] = data.edges.map((e) => ({
		start: str(e.start),
		end: str(e.end),
		text: labelText(e.label),
		type: e.arrowhead === "none" ? "arrow_open" : "arrow_point",
		stroke: e.pattern === "dashed" ? "dotted" : "normal",
		length: 1,
		labelType: labelTypeOf(e.labelType),
		fp: fingerprint(
			{ style: e.style, labelStyle: e.labelStyle, classes: e.classes },
			[],
		),
	}));
	const classes = db.getClasses?.() ?? new Map<string, unknown>();
	return {
		flow: {
			direction: str(db.getDirection?.()) || "TB",
			nodes: flowNodes,
			edges,
			subgraphs,
			classDefs: fingerprint(Object.fromEntries(classes), []),
			classNames: [...classes.keys()],
			config,
		},
	};
}

const api: FrameApi = { render, parse };
(window as unknown as { crbMermaid: FrameApi }).crbMermaid = api;
