import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cwsUpload, main } from "./cws-upload.mjs";

const ITEM = "abcdefghijklmnopabcdefghijklmnop";
const PUBLISHER = "a1b2c3d4-0000-4000-8000-publisher01";
// The v2 endpoints (https://developer.chrome.com/docs/webstore/using-api).
const ITEM_PATH = `publishers/${PUBLISHER}/items/${ITEM}`;
const SECRETS = {
	clientId: "client-id-1234.apps.example",
	clientSecret: "SECRET-client-secret-xyz",
	refreshToken: "1//refresh-token-abc",
};
const TOKEN = "ya29.access-token-def";

type Call = { url: string; method: string; headers: Headers; body: unknown };

/** A fake store: answers by URL, records every request. */
function fakeStore(answers: {
	token?: unknown;
	upload?: unknown;
	status?: unknown[];
	publish?: unknown;
	httpError?: {
		step: "token" | "upload" | "publish";
		status: number;
		text: string;
	};
}) {
	const calls: Call[] = [];
	const statuses = [...(answers.status ?? [])];
	const fetch = async (url: string, init?: RequestInit) => {
		calls.push({
			url,
			method: init?.method ?? "GET",
			headers: new Headers(init?.headers),
			body: init?.body,
		});
		const step = url.startsWith("https://oauth2.googleapis.com/token")
			? "token"
			: url.includes("/upload/")
				? "upload"
				: url.endsWith(":publish")
					? "publish"
					: "status";
		if (answers.httpError?.step === step) {
			return new Response(answers.httpError.text, {
				status: answers.httpError.status,
			});
		}
		const body =
			step === "token"
				? (answers.token ?? { access_token: TOKEN, expires_in: 3599 })
				: step === "upload"
					? (answers.upload ?? {
							name: ITEM_PATH,
							itemId: ITEM,
							crxVersion: "0.2.0",
							uploadState: "SUCCEEDED",
						})
					: step === "publish"
						? (answers.publish ?? {
								name: ITEM_PATH,
								itemId: ITEM,
								state: "PENDING_REVIEW",
							})
						: statuses.shift();
		return new Response(JSON.stringify(body), { status: 200 });
	};
	return { fetch, calls };
}

const run = (store: ReturnType<typeof fakeStore>, extra = {}) =>
	cwsUpload({
		...SECRETS,
		publisher: PUBLISHER,
		item: ITEM,
		zip: new Uint8Array([80, 75, 3, 4]),
		fetch: store.fetch,
		sleep: async () => {},
		log: () => {},
		...extra,
	});

/** No credential (nor the access token) in a text. */
const clean = (text: string) => {
	for (const s of [...Object.values(SECRETS), TOKEN]) {
		expect(text).not.toContain(s);
	}
};

describe("the Chrome Web Store upload (CAR-370)", () => {
	it("exchanges the refresh token, uploads the zip, then publishes, through the v2 API", async () => {
		const store = fakeStore({});
		await run(store);
		expect(store.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
			"POST https://oauth2.googleapis.com/token",
			`POST https://chromewebstore.googleapis.com/upload/v2/${ITEM_PATH}:upload`,
			`POST https://chromewebstore.googleapis.com/v2/${ITEM_PATH}:publish`,
		]);
		const form = new URLSearchParams(String(store.calls[0]?.body));
		expect(Object.fromEntries(form)).toEqual({
			client_id: SECRETS.clientId,
			client_secret: SECRETS.clientSecret,
			refresh_token: SECRETS.refreshToken,
			grant_type: "refresh_token",
		});
		expect(store.calls[0]?.headers.get("content-type")).toBe(
			"application/x-www-form-urlencoded",
		);
		for (const c of store.calls.slice(1)) {
			expect(c.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
		}
		expect(store.calls[1]?.body).toEqual(new Uint8Array([80, 75, 3, 4]));
		expect(store.calls[1]?.headers.get("content-type")).toBe("application/zip");
		// No body: DEFAULT_PUBLISH (live once approved), never staged.
		expect(store.calls[2]?.body).toBeUndefined();
	});

	it("an upload the store doesn't take fails with its error, and never publishes", async () => {
		const failed = fakeStore({
			upload: { name: ITEM_PATH, itemId: ITEM, uploadState: "FAILED" },
		});
		await expect(run(failed)).rejects.toThrow(
			"upload: the store says FAILED (see the item in the Developer Dashboard)",
		);
		expect(failed.calls.some((c) => c.url.endsWith(":publish"))).toBe(false);
		// A refused package is a Google API error: its text is in the error.
		const refused = fakeStore({
			httpError: {
				step: "upload",
				status: 400,
				text: '{"error":{"code":400,"message":"The version must be higher than 0.2.0.","status":"INVALID_ARGUMENT"}}',
			},
		});
		await expect(run(refused)).rejects.toThrow(
			/upload: HTTP 400: .*The version must be higher than 0\.2\.0\./,
		);
		expect(refused.calls.some((c) => c.url.endsWith(":publish"))).toBe(false);
	});

	it("an upload still in progress is asked about until it settles, then published; one that never settles fails", async () => {
		const settles = fakeStore({
			upload: { name: ITEM_PATH, itemId: ITEM, uploadState: "IN_PROGRESS" },
			status: [
				{ itemId: ITEM, lastAsyncUploadState: "IN_PROGRESS" },
				{ itemId: ITEM, lastAsyncUploadState: "SUCCEEDED" },
			],
		});
		await run(settles);
		const asked = settles.calls.filter((c) => c.url.endsWith(":fetchStatus"));
		expect(asked.map((c) => `${c.method} ${c.url}`)).toEqual(
			Array(2).fill(
				`GET https://chromewebstore.googleapis.com/v2/${ITEM_PATH}:fetchStatus`,
			),
		);
		expect(settles.calls.at(-1)?.url).toMatch(/:publish$/);
		const never = fakeStore({
			upload: { uploadState: "IN_PROGRESS" },
			status: Array(3).fill({ lastAsyncUploadState: "IN_PROGRESS" }),
		});
		await expect(run(never, { polls: 3 })).rejects.toThrow(
			/upload: the store says IN_PROGRESS/,
		);
		expect(never.calls.some((c) => c.url.endsWith(":publish"))).toBe(false);
		const failsLater = fakeStore({
			upload: { uploadState: "IN_PROGRESS" },
			status: [{ lastAsyncUploadState: "FAILED" }],
		});
		await expect(run(failsLater)).rejects.toThrow(
			/upload: the store says FAILED/,
		);
	});

	it("a submission in review or through it succeeds; a rejected, cancelled or unset one fails with its state", async () => {
		for (const state of [
			"PENDING_REVIEW",
			"STAGED",
			"PUBLISHED",
			"PUBLISHED_TO_TESTERS",
		]) {
			const logged: string[] = [];
			await run(fakeStore({ publish: { itemId: ITEM, state } }), {
				log: (l: string) => logged.push(l),
			});
			expect(logged.at(-1)).toBe(
				`submitted item ${ITEM} for review (${state})`,
			);
		}
		for (const state of ["REJECTED", "CANCELLED", "ITEM_STATE_UNSPECIFIED"]) {
			await expect(
				run(fakeStore({ publish: { itemId: ITEM, state } })),
			).rejects.toThrow(`publish: the store says ${state}`);
		}
		await expect(run(fakeStore({ publish: {} }))).rejects.toThrow(
			"publish: the store says nothing",
		);
		// The old v1.1 answer is no v2 success.
		await expect(
			run(fakeStore({ publish: { status: ["OK"] } })),
		).rejects.toThrow("publish: the store says nothing");
	});

	it("never a credential or the access token in what it throws, even when the store echoes them", async () => {
		const echoed = [
			fakeStore({
				httpError: {
					step: "token",
					status: 400,
					text: `{"error":"invalid_grant","refresh_token":"${SECRETS.refreshToken}","client_secret":"${SECRETS.clientSecret}"}`,
				},
			}),
			fakeStore({
				httpError: {
					step: "upload",
					status: 401,
					text: `bad token ${TOKEN} for ${SECRETS.clientId}`,
				},
			}),
			fakeStore({
				httpError: {
					step: "publish",
					status: 403,
					text: `{"error":{"message":"token ${TOKEN} may not publish"}}`,
				},
			}),
		];
		for (const store of echoed) {
			const message = await run(store).then(
				() => "",
				(e: Error) => e.message,
			);
			expect(message).not.toBe("");
			clean(message);
		}
		await expect(run(fakeStore({ token: {} }))).rejects.toThrow(
			"token: no access_token in the answer",
		);
		await expect(run(fakeStore({}), { item: "../../evil" })).rejects.toThrow(
			/not an item id/,
		);
		for (const publisher of ["", "a/b", "x?y", "../evil", "a b"]) {
			const store = fakeStore({});
			await expect(run(store, { publisher })).rejects.toThrow(
				"CWS_PUBLISHER_ID is not a publisher id",
			);
			expect(store.calls).toEqual([]);
		}
	});

	it("without the store's secrets (not set up yet): a warning, submitted=false, exit 0", () => {
		const dir = mkdtempSync(join(tmpdir(), "crb-cws-"));
		try {
			const zip = join(dir, "x.zip");
			writeFileSync(zip, "PK");
			const output = join(dir, "output");
			writeFileSync(output, "");
			const out = execFileSync(
				process.execPath,
				[join(import.meta.dirname, "cws-upload.mjs"), ITEM, zip],
				{
					encoding: "utf8",
					env: {
						PATH: process.env.PATH ?? "",
						GITHUB_OUTPUT: output,
						CWS_CLIENT_ID: "",
						CWS_CLIENT_SECRET: "",
						CWS_REFRESH_TOKEN: "",
						CWS_PUBLISHER_ID: "",
					},
				},
			);
			expect(out).toMatch(/^::warning::the Chrome Web Store isn't set up/m);
			// $GITHUB_OUTPUT gets KEY=value lines only (the runner fails a
			// step whose output file has anything else).
			expect(readFileSync(output, "utf8")).toBe("submitted=false\n");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("a usage error exits with code 2; a failure with 1", () => {
		const status = (args: string[], env: Record<string, string> = {}) => {
			try {
				execFileSync(
					process.execPath,
					[join(import.meta.dirname, "cws-upload.mjs"), ...args],
					{ stdio: "pipe", env: { PATH: process.env.PATH ?? "", ...env } },
				);
				return 0;
			} catch (error) {
				return (error as { status?: number }).status ?? -1;
			}
		};
		expect(status([])).toBe(2);
		expect(status([ITEM])).toBe(2);
		expect(status([ITEM, "x.zip", "extra"])).toBe(2);
		// Only some of the secrets: a failure, not a usage error.
		expect(status([ITEM, "x.zip"], { CWS_CLIENT_ID: "x" })).toBe(1);
	});

	describe("the command's $GITHUB_OUTPUT", () => {
		const withDir = async (
			f: (dir: string, zip: string, output: string) => Promise<void>,
		) => {
			const dir = mkdtempSync(join(tmpdir(), "crb-cws-"));
			try {
				const zip = join(dir, "x.zip");
				writeFileSync(zip, "PK");
				const output = join(dir, "output");
				writeFileSync(output, "");
				await f(dir, zip, output);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		};
		const env = (output: string, over: Record<string, string> = {}) => ({
			GITHUB_OUTPUT: output,
			CWS_CLIENT_ID: SECRETS.clientId,
			CWS_CLIENT_SECRET: SECRETS.clientSecret,
			CWS_REFRESH_TOKEN: SECRETS.refreshToken,
			CWS_PUBLISHER_ID: PUBLISHER,
			...over,
		});
		const keyValueOnly = (text: string) => {
			for (const line of text.split("\n").filter((l) => l !== "")) {
				expect(line).toMatch(/^[a-z_]+=/);
			}
		};

		it("a successful upload and publish: submitted=true there, the log lines elsewhere", async () => {
			await withDir(async (_dir, zip, output) => {
				const logged: string[] = [];
				await main([ITEM, zip], env(output), {
					fetch: fakeStore({}).fetch,
					sleep: async () => {},
					log: (l) => logged.push(l),
				});
				const text = readFileSync(output, "utf8");
				keyValueOnly(text);
				expect(text).toBe("submitted=true\n");
				expect(logged).toEqual([
					`uploaded to item ${ITEM}`,
					`submitted item ${ITEM} for review (PENDING_REVIEW)`,
				]);
			});
		});

		it("not set up: submitted=false there, the warning elsewhere", async () => {
			await withDir(async (_dir, zip, output) => {
				const logged: string[] = [];
				await main(
					[ITEM, zip],
					{ GITHUB_OUTPUT: output },
					{ log: (l) => logged.push(l) },
				);
				const text = readFileSync(output, "utf8");
				keyValueOnly(text);
				expect(text).toBe("submitted=false\n");
				expect(logged[0]).toMatch(/^::warning::/);
			});
		});

		it("only some of the secrets: fails, naming what's missing, and writes nothing", async () => {
			for (const missing of ["CWS_REFRESH_TOKEN", "CWS_PUBLISHER_ID"]) {
				await withDir(async (_dir, zip, output) => {
					const store = fakeStore({});
					await expect(
						main([ITEM, zip], env(output, { [missing]: "" }), {
							fetch: store.fetch,
							log: () => {},
						}),
					).rejects.toThrow(
						`only some of the store's secrets are set (missing: ${missing}): set all four`,
					);
					expect(store.calls).toEqual([]);
					expect(readFileSync(output, "utf8")).toBe("");
				});
			}
		});
	});

	it("imports nothing but node's own modules (it runs where the store's secrets are)", () => {
		const source = readFileSync(
			join(import.meta.dirname, "cws-upload.mjs"),
			"utf8",
		);
		expect(source.match(/^import .* from "([^"]+)";$/gm)).toEqual([
			'import { appendFileSync, readFileSync, realpathSync } from "node:fs";',
			'import { fileURLToPath } from "node:url";',
		]);
	});
});
