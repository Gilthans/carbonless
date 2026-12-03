/**
 * crb's side of the Chrome extension (CAR-370,
 * `docs/superpowers/specs/2026-11-30-chrome-extension-design.md`): the key
 * for Connect, the key's digest for Global settings' status, and the
 * extension's release notes this build bundles.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { EXTENSION_ID, keyDigest, TURN_PATH } from "../shared/extension.js";
import {
	compareReleaseVersions,
	parseReleaseNotesFile,
	type ReleaseNotesFile,
} from "../shared/releaseNotes.js";
import type { HomeService } from "./home/homeService.js";

/** The header Connect's request carries (a custom one forces a CORS preflight). */
const EXTENSION_HEADER = "x-crb-extension";

/** This build's bundled notes (`dist/extension-notes.json`, scripts/extension-notes.mjs). */
export const bundledExtensionNotes = (): string =>
	fileURLToPath(new URL("../../dist/extension-notes.json", import.meta.url));

/**
 * The extension's notes in `path`, newest first: a version that fails
 * the strict reader is left out, a missing or unreadable file is none.
 */
async function readExtensionNotes(path: string): Promise<ReleaseNotesFile[]> {
	let value: unknown;
	try {
		value = JSON.parse(await readFile(path, "utf8"));
	} catch {
		return [];
	}
	if (!Array.isArray(value)) return [];
	const files: ReleaseNotesFile[] = [];
	for (const entry of value.slice(0, 500)) {
		const parsed = parseReleaseNotesFile(entry);
		if (parsed.ok) files.push(parsed.file);
	}
	return files.sort((a, b) => compareReleaseVersions(b.version, a.version));
}

export function registerExtensionRoutes(
	app: FastifyInstance,
	options: {
		accessKey: string | null;
		notesPath: string;
		/** Absent: crb runs without Home, and the turn route doesn't exist (404). */
		home?: HomeService;
	},
): void {
	// The key for the extension's connect page. Behind the access key like
	// every route; the custom header makes any other site's request a
	// CORS preflight, which crb never answers, so only crb's own page gets
	// here. POST: no link or <img> reaches it.
	app.post("/api/extension/connect", async (request, reply) => {
		if (request.headers[EXTENSION_HEADER] !== "1") {
			return reply.status(403).send({ error: "Not from crb's page" });
		}
		return reply
			.header("cache-control", "no-store")
			.header("cross-origin-resource-policy", "same-origin")
			.send({ key: options.accessKey });
	});
	// Whether the extension holds this crb's current key, without showing it.
	const key = options.accessKey;
	const digest = key ? keyDigest(key) : Promise.resolve(null);
	app.get("/api/extension/status", async (_request, reply) => {
		reply.header("cache-control", "no-store");
		return { keyDigest: await digest };
	});
	// The notes are this build's, bundled and fixed: read once, here, and
	// every request is served from memory (no file read per request).
	const notes = readExtensionNotes(options.notesPath);
	app.get("/api/extension/notes", async () => notes);
	// The toolbar badge's count (CAR-413). The extension's service worker
	// reads it with ?key=: CORS answers its origin only, and the host check's
	// one cross-site exception (access.ts) is this path, for this origin.
	const home = options.home;
	if (home) {
		app.get(TURN_PATH, async (request, reply) => {
			reply.header("cache-control", "no-store").header("vary", "Origin");
			if (request.headers.origin === `chrome-extension://${EXTENSION_ID}`) {
				reply.header(
					"access-control-allow-origin",
					`chrome-extension://${EXTENSION_ID}`,
				);
			}
			try {
				return await home.turnCounts();
			} catch {
				return reply.status(500).send({ error: "Could not count" });
			}
		});
	}
}
