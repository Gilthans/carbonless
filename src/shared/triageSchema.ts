/**
 * The shapes of what is sent to the triage (CAR-604): an analysis (the
 * agent's `set_triage`, a preset's) and the reviewer's edits (the page's
 * routes, a preset's). Shape alone: limits are triageLimits.ts's, and what
 * names something is the writer's to check. Its own module, imported on
 * first use: zod is among what no page needs at start.
 */
import { z } from "zod";
import { PATHS } from "./triage.js";

/**
 * Bounds on a request only: the store refuses lengths, naming the limit.
 * Every object is strict, so an unknown key (`dryrun`, `lines`) is the
 * schema's refusal, never dropped.
 */
const TEXT = z.string().max(100_000);
const ID = z.string().max(100);
const SOURCE_KEYS =
	"exactly one of artifact, file, check, description, comment and link";
/** One object, not a union: a union's refusal doesn't say which key was wrong. */
const SOURCE = z
	.strictObject({
		artifact: TEXT.optional(),
		side: z.enum(["base", "head"]).optional(),
		file: TEXT.optional(),
		range: z.tuple([z.number(), z.number()]).optional(),
		check: TEXT.optional(),
		description: TEXT.optional(),
		comment: TEXT.optional(),
		link: TEXT.optional(),
	})
	.superRefine(({ side, range, ...kinds }, ctx) => {
		const refuse = (message: string) =>
			ctx.addIssue({ code: "custom", message });
		if (Object.values(kinds).filter((v) => v !== undefined).length !== 1) {
			refuse(`a source is ${SOURCE_KEYS}`);
		} else if (side !== undefined && kinds.artifact === undefined) {
			refuse("side goes with artifact");
		} else if (range !== undefined && kinds.file === undefined) {
			refuse("range goes with file");
		}
	})
	.describe(
		`Where the claim can be checked: ${SOURCE_KEYS}. side goes with artifact, range (first and last line at the head, both included) with file.`,
	);
const SOURCES = z.array(SOURCE).max(1000);
const EVIDENCE = z
	.array(
		z.strictObject({
			id: ID.optional().describe("Only to keep an earlier item"),
			title: TEXT,
			details: TEXT.describe("Markdown; may be empty"),
			sources: SOURCES,
		}),
	)
	.max(1000);
const DIMENSION = z.strictObject({
	id: ID.describe("a-z, 0-9 and -, as `defaults` has it"),
	name: TEXT,
	question: TEXT,
	score: z
		.number()
		.int()
		.min(1)
		.max(5)
		.describe(
			"The attention it needs: 1 is let it loose, 5 is keep it on a leash",
		),
	headline: TEXT.describe("One line that names the concrete thing"),
	details: TEXT.describe("Markdown; may be empty"),
	examples: z
		.strictObject({ low: TEXT, mid: TEXT, high: TEXT })
		.optional()
		.describe("What a 1, a 3 and a 5 look like"),
});
const TARGET = z.strictObject({
	kind: z.enum(["summary", "dimension", "value", "safety", "ask"]),
	id: ID.optional().describe("None for the summary"),
});

/** An analysis's own fields, as sent (AnalysisInput). */
export const ANALYSIS_SHAPE = {
	summary: TEXT,
	dimensions: z.array(DIMENSION).max(1000),
	value: EVIDENCE,
	safety: EVIDENCE,
	asks: z
		.array(
			z.strictObject({
				id: ID.optional().describe("Only to keep an earlier ask"),
				text: TEXT,
				why: TEXT.optional(),
				dimension: ID.optional(),
			}),
		)
		.max(1000),
	recommendation: z.strictObject({
		path: z.enum(PATHS),
		reason: TEXT,
	}),
	suggestions: z
		.array(
			z.strictObject({
				target: TARGET,
				field: z.enum([
					"text",
					"score",
					"headline",
					"details",
					"title",
					"presence",
				]),
				why: TEXT,
			}),
		)
		.max(1000)
		.optional(),
	previousAsks: z
		.array(
			z.strictObject({
				ask: ID,
				status: z.enum(["answered", "partly", "open"]),
				why: TEXT,
				sources: SOURCES,
			}),
		)
		.max(1000)
		.optional(),
};

/** What an edit or a decision is about. */
export const EDIT_TARGET = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("summary") }),
	z.strictObject({
		kind: z.enum(["dimension", "value", "safety", "ask"]),
		id: ID,
	}),
]);
export const EDIT_FIELD = z.enum([
	"text",
	"score",
	"headline",
	"details",
	"title",
]);
const SCORE = z.union([
	z.literal(1),
	z.literal(2),
	z.literal(3),
	z.literal(4),
	z.literal(5),
]);
export const EDIT_VALUE = z.union([SCORE, z.string()]);
export const YES = z.literal(true);

/**
 * The reviewer's edits (EditInput's changes), each with the keys of `on`;
 * `ask`: what names an ask they add. Strict, so a mark's key (`state`,
 * `lines`, `reviewed`) or any other is refused, never dropped.
 */
export const editSchema = <On extends z.ZodRawShape, Ask extends z.ZodRawShape>(
	on: On,
	ask: Ask,
) =>
	z.union([
		z.strictObject({
			...on,
			target: EDIT_TARGET,
			field: EDIT_FIELD,
			value: EDIT_VALUE,
		}),
		z.strictObject({
			...on,
			target: EDIT_TARGET,
			field: EDIT_FIELD,
			cleared: YES,
		}),
		z.strictObject({ ...on, target: EDIT_TARGET, removed: YES }),
		z.strictObject({ ...on, target: EDIT_TARGET, restored: YES }),
		z.strictObject({
			...on,
			target: z.strictObject({ kind: z.literal("ask"), ...ask }),
			field: z.literal("text").optional(),
			added: YES,
			value: z.string(),
		}),
	]);
