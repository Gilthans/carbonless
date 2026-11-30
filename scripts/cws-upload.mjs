#!/usr/bin/env node
// Uploads the extension's store zip to the Chrome Web Store and submits it
// for review (CAR-370; docs/releasing.md, "Extension releases"), through
// the Chrome Web Store API v1.1. No dependencies, on purpose: it runs in
// extension-release.yml's job that holds the store's credentials, where no
// dependency code runs (as scripts/rc-fixup.mjs for npm's OIDC).
//
//   CWS_CLIENT_ID=… CWS_CLIENT_SECRET=… CWS_REFRESH_TOKEN=… \
//     node scripts/cws-upload.mjs <item id> <zip>
//
// Writes `submitted=true` to $GITHUB_OUTPUT once the store took the upload
// and the publish (Google's review follows, about a day). Without any of
// the three variables it writes `submitted=false`, warns, and exits 0: the
// owner hasn't set the store up yet (docs/releasing.md, "Setup"); with only
// some of them it fails. The credentials never appear in what it prints or
// throws.
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://www.googleapis.com/chromewebstore/v1.1";
const UPLOAD_API = "https://www.googleapis.com/upload/chromewebstore/v1.1";
const ITEM_ID = /^[a-p]{32}$/;

/** `text` with every secret replaced (never printed, never thrown). */
function redact(text, secrets) {
	let out = String(text);
	for (const s of secrets) {
		if (s) out = out.split(s).join("***");
	}
	return out;
}

/** A response's JSON, or an error naming the step and the store's text. */
async function json(response, step) {
	const text = await response.text();
	if (!response.ok) {
		throw new Error(`${step}: HTTP ${response.status}: ${text.slice(0, 500)}`);
	}
	try {
		return JSON.parse(text);
	} catch {
		throw new Error(`${step}: not JSON: ${text.slice(0, 500)}`);
	}
}

/** The store's errors in an item (`itemError`), as one line. */
function itemErrors(item) {
	const errors = Array.isArray(item?.itemError) ? item.itemError : [];
	const text = errors
		.map((e) => `${e?.error_code ?? "?"}: ${e?.error_detail ?? ""}`.trim())
		.join("; ");
	return text || "no error given";
}

/**
 * Uploads `zip` (bytes) to item `item` and submits it. `fetch` and `sleep`
 * are injected (tests fake the store). Throws on any refusal, with the
 * store's text and never a credential.
 */
export async function cwsUpload({
	clientId,
	clientSecret,
	refreshToken,
	item,
	zip,
	fetch = globalThis.fetch,
	sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
	log = (line) => console.log(line),
	polls = 10,
	pollMs = 6000,
}) {
	const secrets = [clientId, clientSecret, refreshToken];
	let token = "";
	try {
		if (!ITEM_ID.test(String(item))) throw new Error(`not an item id: ${item}`);
		const auth = await json(
			await fetch(TOKEN_URL, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					client_id: clientId,
					client_secret: clientSecret,
					refresh_token: refreshToken,
					grant_type: "refresh_token",
				}).toString(),
			}),
			"token",
		);
		token = typeof auth.access_token === "string" ? auth.access_token : "";
		if (!token) throw new Error("token: no access_token in the answer");
		secrets.push(token);
		const headers = {
			authorization: `Bearer ${token}`,
			"x-goog-api-version": "2",
		};
		let upload = await json(
			await fetch(`${UPLOAD_API}/items/${item}?uploadType=media`, {
				method: "PUT",
				headers: { ...headers, "content-type": "application/zip" },
				body: zip,
			}),
			"upload",
		);
		// A large upload may still be processed: ask until it settles.
		for (let i = 0; upload.uploadState === "IN_PROGRESS" && i < polls; i++) {
			await sleep(pollMs);
			upload = await json(
				await fetch(`${API}/items/${item}?projection=DRAFT`, { headers }),
				"upload status",
			);
		}
		if (upload.uploadState !== "SUCCESS") {
			throw new Error(
				`upload: the store says ${upload.uploadState ?? "nothing"}: ${itemErrors(upload)}`,
			);
		}
		log(`uploaded to item ${item}`);
		const published = await json(
			await fetch(`${API}/items/${item}/publish`, {
				method: "POST",
				headers: { ...headers, "content-length": "0" },
			}),
			"publish",
		);
		const status = Array.isArray(published.status) ? published.status : [];
		if (!status.includes("OK")) {
			const detail = Array.isArray(published.statusDetail)
				? published.statusDetail.join("; ")
				: "";
			throw new Error(
				`publish: the store says ${status.join(", ") || "nothing"}${detail ? `: ${detail}` : ""}`,
			);
		}
		log(`submitted item ${item} for review`);
	} catch (error) {
		throw new Error(redact(error?.message ?? error, secrets));
	}
}

const SECRET_NAMES = [
	"CWS_CLIENT_ID",
	"CWS_CLIENT_SECRET",
	"CWS_REFRESH_TOKEN",
];

/**
 * The command: `submitted=true|false` goes to $GITHUB_OUTPUT itself (the
 * file the runner names; stdout without one), never mixed with the log
 * lines and workflow commands it prints, which aren't KEY=value. With none
 * of the three secrets: not set up (a warning, submitted=false, success).
 * With only some: a mistake, which fails. `deps` lets tests fake the store.
 */
export async function main(argv, env, deps = {}) {
	const [item, zipPath] = argv;
	if (!item || !zipPath || argv.length !== 2) {
		// Exit code 2, as a usage error always was.
		throw Object.assign(
			new Error("usage: node scripts/cws-upload.mjs <item id> <zip>"),
			{ exitCode: 2 },
		);
	}
	const output = (line) => {
		if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${line}\n`);
		else console.log(line);
	};
	const log = deps.log ?? ((line) => console.log(line));
	const set = SECRET_NAMES.filter((n) => (env[n] ?? "") !== "");
	if (set.length === 0) {
		log(
			"::warning::the Chrome Web Store isn't set up (no CWS_CLIENT_ID, CWS_CLIENT_SECRET, CWS_REFRESH_TOKEN in the chrome-web-store environment): nothing uploaded, nothing tagged",
		);
		output("submitted=false");
		return;
	}
	if (set.length < SECRET_NAMES.length) {
		throw new Error(
			`only some of the store's secrets are set (missing: ${SECRET_NAMES.filter((n) => !set.includes(n)).join(", ")}): set all three in the chrome-web-store environment`,
		);
	}
	await cwsUpload({
		clientId: env.CWS_CLIENT_ID,
		clientSecret: env.CWS_CLIENT_SECRET,
		refreshToken: env.CWS_REFRESH_TOKEN,
		item,
		zip: readFileSync(zipPath),
		log,
		...(deps.fetch ? { fetch: deps.fetch } : {}),
		...(deps.sleep ? { sleep: deps.sleep } : {}),
	});
	output("submitted=true");
}

const isMain = (() => {
	try {
		return (
			process.argv[1] !== undefined &&
			realpathSync(process.argv[1]) ===
				realpathSync(fileURLToPath(import.meta.url))
		);
	} catch {
		return false;
	}
})();
if (isMain) {
	main(process.argv.slice(2), process.env).catch((error) => {
		console.error(`error: ${error?.message ?? error}`);
		process.exit(error?.exitCode ?? 1);
	});
}
