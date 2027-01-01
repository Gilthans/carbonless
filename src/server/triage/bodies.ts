import { z } from "zod";
import {
	type DecideInput,
	type EditInput,
	PATHS,
	type PathInput,
} from "../../shared/triage.js";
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

const PATH_BODY = z
	.strictObject({
		head: HEAD,
		path: z.enum(PATHS, `path must be ${PATHS.join(", ")}`),
		asks: z
			.array(
				z.strictObject({
					id: z.string().max(100),
					text: z.string().max(100_000),
				}),
			)
			.max(1000)
			.optional(),
		clientId: z
			.string()
			.regex(
				/^tri\.[0-9a-hjkmnp-tv-z]{26}$/,
				"clientId must be tri. and a lowercase ULID",
			)
			.optional(),
	})
	.superRefine(({ path, asks = [], clientId }, ctx) => {
		const refuse = (message: string) =>
			ctx.addIssue({ code: "custom", message });
		if (path === "quick" && asks.length > 0) refuse("quick posts no asks");
		if (path === "send-back" && asks.length === 0) {
			refuse("send-back needs at least one ask");
		}
		if (asks.length > 0 && clientId === undefined) {
			refuse("asks need a clientId");
		}
	});

export const checkPathBody = (body: unknown): Checked<PathInput> =>
	checkWith(PATH_BODY, body);
export const checkEditBody = (body: unknown): Checked<EditInput> =>
	checkWith(EDIT_BODY, body);
export const checkDecisionBody = (body: unknown): Checked<DecideInput> =>
	checkWith(DECISION_BODY, body);
