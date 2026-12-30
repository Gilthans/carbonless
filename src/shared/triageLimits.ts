/**
 * The triage's limits and checks (CAR-604, spec "Storage", "Write rules"):
 * what the writers refuse, naming the limit and what was sent, and what a
 * reader of the ref drops. Never truncated. Shared with the page, which
 * says so before it sends. Lengths in UTF-16 code units (`.length`), of a
 * text once cleaned (`cleanName`, `cleanDefinition`).
 */
import {
	cleanDefinition,
	cleanName,
	count,
	lengthProblem,
	quoted,
} from "./text.js";
import type {
	Analysis,
	Dimension,
	Evidence,
	Source,
	Target,
} from "./triage.js";

export const TRIAGE_LIMITS = {
	summary: 600,
	dimensions: 8,
	/** A dimension's. */
	name: 40,
	question: 200,
	headline: 140,
	/** A dimension's or an evidence item's. */
	details: 2000,
	/** Each of a dimension's three. */
	example: 100,
	/** Items a side. */
	evidence: 5,
	/** An evidence item's. */
	title: 120,
	/** Per evidence item, and per previous ask. */
	sources: 4,
	/** A file's or an artifact's. */
	path: 1024,
	/** A check's name. */
	check: 200,
	/** Of the description. */
	quote: 500,
	/** A comment's id. */
	comment: 200,
	link: 2000,
	/** From the agent. */
	asks: 10,
	/** On the page in all, the reviewer's too. */
	pageAsks: 20,
	/** One ask's text. */
	ask: 500,
	askWhy: 300,
	/** The recommendation's. */
	reason: 140,
	suggestions: 40,
	suggestionWhy: 300,
	previousAsks: 20,
	previousAskWhy: 500,
	/** Why a post failed. */
	failure: 300,
	/** One event as JSON; the writer's alone, a reader has no byte cap. */
	eventBytes: 256 * 1024,
} as const;
const L = TRIAGE_LIMITS;

const DIMENSION_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const LOWER_ULID = /^[0-9a-hjkmnp-tv-z]{26}$/;

/** What a field holds: a score, or a text (`line`: of one line, else Markdown) of `min` to `max`. */
type FieldRule = "score" | { max: number; min: 0 | 1; line: boolean };
const line = (max: number): FieldRule => ({ max, min: 1, line: true });
const fields = (rules: Record<string, FieldRule>) =>
	new Map(Object.entries(rules));
const DETAILS: FieldRule = { max: L.details, min: 0, line: false };
const EVIDENCE = fields({ title: line(L.title), details: DETAILS });

/** Each kind of target's editable fields (spec, "Targets and fields"). Maps: a name comes from the ref. */
const FIELDS: ReadonlyMap<string, ReadonlyMap<string, FieldRule>> = new Map([
	["summary", fields({ text: { max: L.summary, min: 1, line: false } })],
	[
		"dimension",
		fields({
			score: "score",
			headline: line(L.headline),
			details: DETAILS,
		}),
	],
	["value", EVIDENCE],
	["safety", EVIDENCE],
	["ask", fields({ text: line(L.ask) })],
]);

/** Whether the reviewer can remove such an item, and an agent suggest it back. */
export const isRemovable = (kind: Target["kind"]): boolean =>
	kind === "value" || kind === "safety" || kind === "ask";

/** Why `target` names nothing, or null. */
export function targetProblem(target: Target): string | null {
	const { kind, id } = target as { kind: string; id?: unknown };
	if (!FIELDS.has(kind)) return `a target of kind ${quoted(String(kind))}`;
	if (kind === "summary") {
		return id === undefined ? null : "a summary target with an id: it has none";
	}
	if (kind === "dimension") return dimensionIdProblem(id);
	return itemIdProblem(id);
}

const dimensionIdProblem = (id: unknown): string | null =>
	typeof id === "string" && DIMENSION_ID.test(id)
		? null
		: `a dimension id that is not 1 to 40 of a-z, 0-9 and "-": ${quoted(String(id))}`;

const itemIdProblem = (id: unknown): string | null =>
	typeof id === "string" && LOWER_ULID.test(id)
		? null
		: `an id that is not a lowercase ULID: ${quoted(String(id))}`;

const scoreProblem = (score: unknown): string | null =>
	Number.isInteger(score) && (score as number) >= 1 && (score as number) <= 5
		? null
		: `a score of ${quoted(String(score)).slice(1, -1)}: a whole number, 1 to 5`;

/** A text of one line as it is kept and measured, checked. */
const lineProblem = (what: string, text: string, max: number, min = 1) =>
	lengthProblem(what, cleanName(text), max, min);
const markdownProblem = (what: string, text: string, max: number, min = 0) =>
	lengthProblem(what, cleanDefinition(text), max, min);

/**
 * `value` of a target's field as it is kept and compared: a text cleaned
 * and trimmed, on one line where the field holds one; a score as it is.
 */
export function cleanValue<T extends string | number>(
	target: Target,
	field: string,
	value: T,
): T {
	if (typeof value !== "string") return value;
	const rule = FIELDS.get(target.kind)?.get(field);
	const line = typeof rule === "object" && rule.line;
	return (line ? cleanName(value) : cleanDefinition(value)) as T;
}

/** Why the reviewer can't set `field` of `target` to `value`, or null. */
export function editProblem(
	target: Target,
	field: string,
	value: unknown,
): string | null {
	const bad = targetProblem(target);
	if (bad) return bad;
	const rule = FIELDS.get(target.kind)?.get(field);
	if (!rule) return `${kindName(target.kind)} has no ${quoted(field)} to edit`;
	if (rule === "score") return scoreProblem(value);
	if (typeof value !== "string") return `a ${field} that is not text`;
	const what = field === "text" ? target.kind : field;
	return rule.line
		? lineProblem(what, value, rule.max, rule.min)
		: markdownProblem(what, value, rule.max, rule.min);
}

const kindName = (kind: Target["kind"]) =>
	kind === "value" || kind === "safety"
		? "evidence"
		: kind === "ask"
			? "an ask"
			: `a ${kind}`;

/** Why `field` (or `presence`) can't be suggested for `target`, or null. */
export function suggestionProblem(
	target: Target,
	field: string,
): string | null {
	const bad = targetProblem(target);
	if (bad) return bad;
	const known =
		field === "presence"
			? isRemovable(target.kind)
			: FIELDS.get(target.kind)?.has(field);
	return known ? null : `${kindName(target.kind)} has no ${quoted(field)}`;
}

/** Control and bidi characters, in a path, a name or an address. */
const HIDDEN =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
	/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

function pathProblem(path: string): string | null {
	const long = lengthProblem("path", path, L.path, 1);
	if (long) return long;
	const inside =
		!HIDDEN.test(path) &&
		!path.includes("\\") &&
		path.split("/").every((s) => s !== "" && s !== "." && s !== "..");
	return inside ? null : `a path outside the repository: ${quoted(path)}`;
}

const SOURCE_KINDS = [
	"artifact",
	"file",
	"check",
	"description",
	"comment",
	"link",
] as const;

/** Why a source can't be kept, or null. Whether it resolves is the writer's to check. */
export function sourceProblem(s: Source): string | null {
	const kinds = SOURCE_KINDS.filter((k) => k in s);
	if (kinds.length !== 1) {
		return `a source of ${kinds.length === 0 ? "no kind" : kinds.join(" and ")}: exactly one of ${SOURCE_KINDS.join(", ")}`;
	}
	if ("artifact" in s) return pathProblem(s.artifact);
	if ("file" in s) return pathProblem(s.file) ?? rangeProblem(s.range);
	if ("description" in s) {
		return markdownProblem("quote", s.description, L.quote, 1);
	}
	if ("link" in s) return linkProblem(s.link);
	const [what, name, max] =
		"check" in s
			? (["check name", s.check, L.check] as const)
			: (["comment id", s.comment, L.comment] as const);
	return (
		lengthProblem(what, name, max, 1) ??
		(HIDDEN.test(name)
			? `a ${what} with control characters: ${quoted(name)}`
			: null)
	);
}

function rangeProblem(range: [number, number] | undefined): string | null {
	if (range === undefined) return null;
	const [from, to] = range;
	return Number.isSafeInteger(from) &&
		Number.isSafeInteger(to) &&
		from >= 1 &&
		from <= to
		? null
		: `lines ${from} to ${to}: whole numbers from 1, the first not after the last`;
}

function linkProblem(link: string): string | null {
	const long = lengthProblem("link", link, L.link);
	if (long) return long;
	const web =
		!HIDDEN.test(link) &&
		URL.canParse(link) &&
		/^https?:$/.test(new URL(link).protocol);
	return web ? null : `a link that is not http or https: ${quoted(link)}`;
}

const tooMany = (what: string, n: number, max: number): string | null =>
	n > max ? `${count(n)} ${what}: at most ${count(max)}` : null;

/** The first of `list`'s problems, each naming its item (`value 2: …`). */
function firstOf<T>(
	what: string,
	list: readonly T[],
	problem: (item: T) => string | null,
): string | null {
	for (const [i, item] of list.entries()) {
		const p = problem(item);
		if (p) return `${what} ${i + 1}: ${p}`;
	}
	return null;
}

const repeated = (ids: readonly string[]): string | null => {
	const seen = new Set<string>();
	for (const id of ids) {
		if (seen.has(id)) return `the id ${id} twice`;
		seen.add(id);
	}
	return null;
};

const sourcesProblem = (sources: readonly Source[]): string | null =>
	tooMany("sources", sources.length, L.sources) ??
	firstOf("source", sources, sourceProblem);

const examplesProblem = (e: Dimension["examples"]): string | null =>
	e
		? (lineProblem("example of a 1", e.low, L.example) ??
			lineProblem("example of a 3", e.mid, L.example) ??
			lineProblem("example of a 5", e.high, L.example))
		: null;

const evidenceProblem = (e: Evidence): string | null =>
	itemIdProblem(e.id) ??
	lineProblem("title", e.title, L.title) ??
	markdownProblem("details", e.details, L.details) ??
	sourcesProblem(e.sources);

/**
 * The first limit an analysis breaks, as a sentence that names the item,
 * the limit and what was sent; null when fine. Ids are unique: the
 * dimensions' among themselves, evidence and asks (crb mints them) among
 * all. An ask's dimension is one of the analysis's. The commits (`head`, `base`) and `request` are the event's to check.
 */
export function analysisProblem(a: Analysis): string | null {
	const { dimensions, value, safety, asks } = a;
	const suggestions = a.suggestions ?? [];
	const previousAsks = a.previousAsks ?? [];
	return (
		markdownProblem("summary", a.summary, L.summary, 1) ??
		(dimensions.length === 0
			? `no dimensions: 1 to ${L.dimensions}`
			: tooMany("dimensions", dimensions.length, L.dimensions)) ??
		firstOf(
			"dimension",
			dimensions,
			(d) =>
				dimensionIdProblem(d.id) ??
				lineProblem("name", d.name, L.name) ??
				lineProblem("question", d.question, L.question) ??
				scoreProblem(d.score) ??
				lineProblem("headline", d.headline, L.headline) ??
				markdownProblem("details", d.details, L.details) ??
				examplesProblem(d.examples),
		) ??
		repeated(dimensions.map((d) => d.id)) ??
		tooMany("value items", value.length, L.evidence) ??
		firstOf("value", value, evidenceProblem) ??
		tooMany("safety items", safety.length, L.evidence) ??
		firstOf("safety", safety, evidenceProblem) ??
		tooMany("asks", asks.length, L.asks) ??
		firstOf(
			"ask",
			asks,
			(k) =>
				itemIdProblem(k.id) ??
				lineProblem("ask", k.text, L.ask) ??
				lineProblem("why", k.why ?? "", L.askWhy, 0) ??
				(k.dimension === undefined ||
				dimensions.some((d) => d.id === k.dimension)
					? null
					: `for the dimension ${quoted(k.dimension)}, which the analysis doesn't have`),
		) ??
		repeated([...value, ...safety, ...asks].map((x) => x.id)) ??
		lineProblem("reason", a.recommendation.reason, L.reason) ??
		tooMany("suggestions", suggestions.length, L.suggestions) ??
		firstOf(
			"suggestion",
			suggestions,
			(s) =>
				suggestionProblem(s.target, s.field) ??
				lineProblem("why", s.why, L.suggestionWhy),
		) ??
		tooMany("previous asks", previousAsks.length, L.previousAsks) ??
		firstOf(
			"previous ask",
			previousAsks,
			(p) =>
				itemIdProblem(p.ask) ??
				lineProblem("why", p.why, L.previousAskWhy, 0) ??
				sourcesProblem(p.sources),
		)
	);
}
