import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { displayLabel } from "../../shared/artifacts.js";
import { assetIdOf, assetUrl, isAssetId } from "../../shared/githubAssets.js";
import {
	GhError,
	GhTooLargeError,
	type PrRef,
	runGh,
	runGhBytes,
	runGhOnce,
} from "../gh.js";
import { isRateLimit, RateLimited } from "./github.js";

/**
 * GitHub's user-attachments assets (CAR-623): an image artifact's bytes go
 * there, as `gh`'s `--attach` sends them (not in the public REST docs, and
 * nothing deletes an upload), and are read back with `gh api <url>` (a
 * browser can't: without a token GitHub answers 404). Only ids reach a
 * URL, only our own temp path argv.
 */

const UPLOADS = "https://uploads.github.com/user-attachments/assets";

/** `gh api -i`'s answer: the status, the header lines and the body's bytes. */
function answerOf(raw: Buffer): {
	status: number;
	head: string;
	body: Buffer;
} {
	const at = raw.indexOf("\r\n\r\n");
	const head = raw.toString("latin1", 0, at < 0 ? raw.length : at);
	return {
		status: Number(/^HTTP\/\S+ (\d{3})/.exec(head)?.[1]),
		head,
		body: at < 0 ? Buffer.alloc(0) : raw.subarray(at + 4),
	};
}

export type Download =
	| { kind: "ok"; bytes: Buffer }
	/** A 4xx that asking again won't change (404, 403, 410, 451, 422…). */
	| { kind: "gone" }
	| { kind: "too-large" };

/** Room for the answer's headers beside the asset's own bytes. */
const HEAD_ROOM = 64 * 1024;

/** A 4xx that asking again won't change: not 401 (the login) or 408. */
const FINAL_4XX = /^HTTP\/\S+ (?!401|408)4\d\d\b/;

const rateLimit = (head: string) =>
	new RateLimited(
		"GitHub's rate limit is reached; it is tried again later",
		head,
	);

const limited = (status: number, head: string, body: Buffer) =>
	status === 429 || (status === 403 && isRateLimit(head, body.toString()));

/**
 * The bytes of the asset `id`, at most `maxBytes`. A failure asking again
 * may fix (a 408, a 5xx, no answer) is a GhError, the rate limit a
 * RateLimited one.
 */
export async function downloadAsset(
	id: string,
	opts: { maxBytes: number; signal?: AbortSignal },
): Promise<Download> {
	if (!isAssetId(id)) return { kind: "gone" };
	let raw: Buffer;
	try {
		raw = await runGhBytes(["api", assetUrl(id), "-i"], {
			what: "an image from GitHub",
			signal: opts.signal,
			maxBytes: opts.maxBytes + HEAD_ROOM,
			partial: (stdout) => FINAL_4XX.test(stdout),
		});
	} catch (error) {
		if (error instanceof GhTooLargeError) return { kind: "too-large" };
		throw error;
	}
	const { status, head, body } = answerOf(raw);
	if (limited(status, head, body)) throw rateLimit(head);
	if (status >= 400 && status < 500) return { kind: "gone" };
	if (status !== 200) {
		throw new GhError("gh returned an unexpected answer for an image");
	}
	return body.byteLength > opts.maxBytes
		? { kind: "too-large" }
		: { kind: "ok", bytes: body };
}

/** The repository's id, which an upload names. */
export async function fetchRepoId(
	ref: PrRef,
	signal?: AbortSignal,
): Promise<number> {
	const out = await runGh(["api", `repos/${ref.owner}/${ref.repo}`, "-i"], {
		signal,
		what: "the repository",
		partial: (stdout) => /^HTTP\/\S+ (?:403|429)\b/.test(stdout),
	});
	const { status, head, body } = answerOf(Buffer.from(out));
	if (limited(status, head, body)) throw rateLimit(head);
	let id = 0;
	try {
		id = Number((JSON.parse(body.toString()) as { id?: unknown }).id);
	} catch {
		// No id: said below.
	}
	if (status !== 200 || !Number.isSafeInteger(id) || id <= 0) {
		throw new GhError("gh returned an unexpected repository id");
	}
	return id;
}

export type Upload =
	| { kind: "ok"; id: string }
	/** A 404 or a plain 403: no write access. */
	| { kind: "denied" }
	/** A 4xx with a reason: not sent again as is. */
	| { kind: "refused"; reason: string }
	/**
	 * A 408, 429, 5xx, the rate limit or no answer: tried again, not before
	 * `after` (epoch ms) when GitHub named a time. `lost`: GitHub may have
	 * stored it (all but the rate limit), so another try may add an asset.
	 */
	| { kind: "unknown"; reason: string; lost: boolean; after?: number };

const UNAVAILABLE = "GitHub is unavailable; tried again later";
const ODD_ANSWER = "GitHub's answer to the upload wasn't understood";

/** An upload of 5 MiB over a slow link takes minutes, and can't be asked about. */
const UPLOAD_TIMEOUT_MS = 10 * 60_000;

/** When GitHub says to ask again (a rate limit's headers), if it does. */
export function retryAfter(head: string, now = Date.now()): { after?: number } {
	const at = new RateLimited("", head).until(now);
	return at === null ? {} : { after: at };
}

/**
 * Uploads `bytes` to the repository's attachments, as `name`. One try: a
 * lost answer may have stored it, and nothing can list or delete uploads.
 */
export async function uploadAsset(
	repoId: number,
	file: { name: string; mediaType: string; bytes: Uint8Array },
	signal?: AbortSignal,
): Promise<Upload> {
	const query = new URLSearchParams({
		name: file.name,
		content_type: file.mediaType,
		repository_id: String(repoId),
	});
	const dir = await mkdtemp(join(tmpdir(), "crb-upload-"));
	try {
		const input = join(dir, "image");
		await writeFile(input, file.bytes, { mode: 0o600 });
		let out: string;
		try {
			const result = await runGhOnce(
				[
					"api",
					`${UPLOADS}?${query}`,
					"-i",
					"--method",
					"POST",
					"-H",
					"Content-Type: application/octet-stream",
					"-H",
					"Accept: application/vnd.github+json",
					"--input",
					input,
				],
				{ what: "an image upload", signal, timeoutMs: UPLOAD_TIMEOUT_MS },
			);
			out = result.stdout;
		} catch (error) {
			if (signal?.aborted) throw error;
			return {
				kind: "unknown",
				reason: error instanceof Error ? error.message : String(error),
				lost: true,
			};
		}
		return uploadOutcome(out);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

function uploadOutcome(out: string): Upload {
	const { status, head, body } = answerOf(Buffer.from(out));
	const json = (): Record<string, unknown> => {
		try {
			const v: unknown = JSON.parse(body.toString());
			return typeof v === "object" && v !== null
				? (v as Record<string, unknown>)
				: {};
		} catch {
			return {};
		}
	};
	const unknown = (lost: boolean): Upload => ({
		kind: "unknown",
		reason: UNAVAILABLE,
		lost,
		...retryAfter(head),
	});
	if (!Number.isInteger(status)) return unknown(true);
	if (status >= 200 && status < 300) {
		const { url } = json();
		const id = typeof url === "string" ? assetIdOf(url) : null;
		// Sent again, it would only be stored again: a new version or a
		// toggle tries it.
		return id ? { kind: "ok", id } : { kind: "refused", reason: ODD_ANSWER };
	}
	if (limited(status, head, body)) return unknown(false);
	if (status === 404 || status === 403) return { kind: "denied" };
	if (status === 408 || status >= 500) return unknown(true);
	const { message } = json();
	return {
		kind: "refused",
		reason: `GitHub refused it: ${displayLabel(typeof message === "string" && message ? message : `HTTP ${status}`, 120)}`,
	};
}
