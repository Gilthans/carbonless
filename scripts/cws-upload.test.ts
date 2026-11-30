import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cwsUpload, main } from "./cws-upload.mjs";

const ITEM = "abcdefghijklmnopabcdefghijklmnop";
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
				: url.endsWith("/publish")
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
					? (answers.upload ?? { id: ITEM, uploadState: "SUCCESS" })
					: step === "publish"
						? (answers.publish ?? { status: ["OK"], statusDetail: ["OK"] })
						: statuses.shift();
		return new Response(JSON.stringify(body), { status: 200 });
	};
	return { fetch, calls };
}

const run = (store: ReturnType<typeof fakeStore>, extra = {}) =>
	cwsUpload({
		...SECRETS,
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
	it("exchanges the refresh token, uploads the zip, then publishes", async () => {
		const store = fakeStore({});
		await run(store);
		expect(store.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
			"POST https://oauth2.googleapis.com/token",
			`PUT https://www.googleapis.com/upload/chromewebstore/v1.1/items/${ITEM}?uploadType=media`,
			`POST https://www.googleapis.com/chromewebstore/v1.1/items/${ITEM}/publish`,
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
			expect(c.headers.get("x-goog-api-version")).toBe("2");
		}
		expect(store.calls[1]?.body).toEqual(new Uint8Array([80, 75, 3, 4]));
	});

	it("an upload the store doesn't take fails with its error, and never publishes", async () => {
		const store = fakeStore({
			upload: {
				uploadState: "FAILURE",
				itemError: [
					{
						error_code: "PKG_INVALID_VERSION_NUMBER",
						error_detail: "The version must be higher than 0.2.0.",
					},
				],
			},
		});
		await expect(run(store)).rejects.toThrow(
			"upload: the store says FAILURE: PKG_INVALID_VERSION_NUMBER: The version must be higher than 0.2.0.",
		);
		expect(store.calls.some((c) => c.url.endsWith("/publish"))).toBe(false);
	});

	it("an upload still in progress is asked about until it settles, then published; one that never settles fails", async () => {
		const settles = fakeStore({
			upload: { uploadState: "IN_PROGRESS" },
			status: [{ uploadState: "IN_PROGRESS" }, { uploadState: "SUCCESS" }],
		});
		await run(settles);
		expect(
			settles.calls.filter((c) => c.url.endsWith("?projection=DRAFT")),
		).toHaveLength(2);
		expect(settles.calls.at(-1)?.url).toMatch(/\/publish$/);
		const never = fakeStore({
			upload: { uploadState: "IN_PROGRESS" },
			status: Array(3).fill({ uploadState: "IN_PROGRESS" }),
		});
		await expect(run(never, { polls: 3 })).rejects.toThrow(
			/upload: the store says IN_PROGRESS/,
		);
		expect(never.calls.some((c) => c.url.endsWith("/publish"))).toBe(false);
	});

	it("a publish the store refuses fails with its status", async () => {
		await expect(
			run(
				fakeStore({
					publish: {
						status: ["ITEM_PENDING_REVIEW"],
						statusDetail: ["The item is pending review."],
					},
				}),
			),
		).rejects.toThrow(
			"publish: the store says ITEM_PENDING_REVIEW: The item is pending review.",
		);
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
				publish: { status: ["NOT_AUTHORIZED"], statusDetail: [TOKEN] },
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
					`submitted item ${ITEM} for review`,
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
			await withDir(async (_dir, zip, output) => {
				const store = fakeStore({});
				await expect(
					main([ITEM, zip], env(output, { CWS_REFRESH_TOKEN: "" }), {
						fetch: store.fetch,
						log: () => {},
					}),
				).rejects.toThrow(
					/only some of the store's secrets are set \(missing: CWS_REFRESH_TOKEN\)/,
				);
				expect(store.calls).toEqual([]);
				expect(readFileSync(output, "utf8")).toBe("");
			});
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
