import { z } from "zod";
import type { DecideInput, EditInput } from "../../shared/triage.js";
import { type Checked, checkWith } from "../chapters/bodies.js";

/*
 * The bodies of the reviewer's triage writes (CAR-604): their shape alone.
 * Limits, and what a target has, are the writer's checks (edits.ts). Their
 * own module, which the routes import on first use, as chapters/bodies.ts.
 */

const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const ID = z
	.string()
	.regex(/^[0-9a-hjkmnp-tv-z]{26}$/, "must be an analysis's id");
const HEAD = z.string().regex(OID, "head must be a commit id");
const TARGET = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("summary") }),
	z.strictObject({
		kind: z.enum(["dimension", "value", "safety", "ask"]),
		id: z.string().max(100),
	}),
]);
const FIELD = z.enum(["text", "score", "headline", "details", "title"]);
const SCORE = z.union([
	z.literal(1),
	z.literal(2),
	z.literal(3),
	z.literal(4),
	z.literal(5),
]);
const VALUE = z.union([SCORE, z.string()]);

/** Strict, so a mark's key (`state`, `lines`, `reviewed`) or any other is refused, never dropped. */
const on = { head: HEAD, analysis: ID.nullable() };
const YES = z.literal(true);
const EDIT_BODY = z.union([
	z.strictObject({ ...on, target: TARGET, field: FIELD, value: VALUE }),
	z.strictObject({ ...on, target: TARGET, field: FIELD, cleared: YES }),
	z.strictObject({ ...on, target: TARGET, removed: YES }),
	z.strictObject({ ...on, target: TARGET, restored: YES }),
	z.strictObject({
		...on,
		target: z.strictObject({ kind: z.literal("ask") }),
		field: z.literal("text").optional(),
		added: YES,
		value: z.string(),
	}),
]);
const DECISION_BODY = z.strictObject({
	head: HEAD,
	analysis: ID,
	target: TARGET,
	field: z.enum([...FIELD.options, "presence"]),
	decision: z.enum(["accepted", "dismissed"]),
	value: z.union([VALUE, YES]),
});

export const checkEditBody = (body: unknown): Checked<EditInput> =>
	checkWith(EDIT_BODY, body);
export const checkDecisionBody = (body: unknown): Checked<DecideInput> =>
	checkWith(DECISION_BODY, body);
