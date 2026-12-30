import { z } from "zod";
import {
	isChapterId,
	type PlaceBody,
	type RemoveBody,
} from "../../shared/chapters.js";

/*
 * The bodies of the reviewer's chapters writes (CAR-539). Their own module,
 * which the routes import on first use: zod is among what no page needs at
 * start (serveStartup.test.ts).
 */

const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * A path a chapters move names: a lookup key in the head's diff, never a
 * git argument. Relative, no `..` segment, no NUL, at most 4,096
 * characters, as the tools' bound; whether the diff has it is the
 * writer's check (an entry that matches nothing is refused).
 */
const CHAPTER_PATH = z
	.string()
	.min(1)
	.max(4096)
	.refine(
		(p) =>
			!p.startsWith("/") &&
			!p.includes("\0") &&
			!p.split(/[/\\]/).includes(".."),
		"path must be a file of the diff",
	);
const CHAPTER_RANGES = z
	.array(z.tuple([z.number().int().min(0), z.number().int().min(0)]))
	.max(100_000)
	.optional();
/** Strict, so a mark's key (`state`, `lines`, `reviewed`) or any other is refused, never dropped; the bounds are the tools'. */
const PLACE_BODY = z.strictObject({
	head: z.string().regex(OID, "head must be a commit id"),
	moves: z
		.array(
			z.strictObject({
				chapter: z
					.string()
					.refine(isChapterId, "chapter must be a chapter's id")
					.nullable(),
				files: z
					.array(
						z.strictObject({
							path: CHAPTER_PATH,
							whole: z.boolean().optional(),
							rest: z.boolean().optional(),
							old: CHAPTER_RANGES,
							new: CHAPTER_RANGES,
							fileChange: z.boolean().optional(),
							test: z.boolean().optional(),
						}),
					)
					.min(1)
					.max(100_000),
			}),
		)
		.min(1)
		.max(1000),
});
const REMOVE_BODY = z.strictObject({
	head: z.string().regex(OID, "head must be a commit id"),
});

/** A body checked, or the first problem (its place and the schema's words). */
export type Checked<T> = { ok: true; body: T } | { ok: false; error: string };

export function checkWith<T>(schema: z.ZodType<T>, body: unknown): Checked<T> {
	const parsed = schema.safeParse(body);
	if (parsed.success) return { ok: true, body: parsed.data };
	const issue = parsed.error.issues[0];
	const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
	return { ok: false, error: `${where}${issue?.message ?? "Bad body"}` };
}

export const checkPlaceBody = (body: unknown): Checked<PlaceBody> =>
	checkWith(PLACE_BODY, body);
export const checkRemoveBody = (body: unknown): Checked<RemoveBody> =>
	checkWith(REMOVE_BODY, body);
