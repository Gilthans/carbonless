import { z } from "zod";
import type { DecideInput, EditInput } from "../../shared/triage.js";
import {
	EDIT_FIELD,
	EDIT_TARGET,
	EDIT_VALUE,
	editSchema,
	YES,
} from "../../shared/triageSchema.js";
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

/** Strict, so a mark's key (`state`, `lines`, `reviewed`) or any other is refused, never dropped. */
const EDIT_BODY = editSchema({ head: HEAD, analysis: ID.nullable() }, {});
const DECISION_BODY = z.strictObject({
	head: HEAD,
	analysis: ID,
	target: EDIT_TARGET,
	field: z.enum([...EDIT_FIELD.options, "presence"]),
	decision: z.enum(["accepted", "dismissed"]),
	value: z.union([EDIT_VALUE, YES]),
});

export const checkEditBody = (body: unknown): Checked<EditInput> =>
	checkWith(EDIT_BODY, body);
export const checkDecisionBody = (body: unknown): Checked<DecideInput> =>
	checkWith(DECISION_BODY, body);
