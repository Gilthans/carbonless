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
			config:
				parsed && typeof parsed === "object" && parsed.config
					? Object.keys(parsed.config)
					: [],
		};
		return { flow };
	} catch (error) {
		return { error: messageOf(error) };
	}
}

const api: FrameApi = { render, parse };
(window as unknown as { crbMermaid: FrameApi }).crbMermaid = api;
