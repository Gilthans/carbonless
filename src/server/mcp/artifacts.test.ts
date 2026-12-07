import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture";
import { ARTIFACT_INSTRUCTION } from "../../shared/agent";
import {
	ARTIFACT_LIMITS,
	type ArtifactsResponse,
} from "../../shared/artifacts";
import { buildApp } from "../app";
import { SessionRegistry } from "../registry";

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

type Tool = { error: boolean; value: Record<string, unknown> };

describe("/mcp artifacts", () => {
	let pr: PrFixture;
	let registry: SessionRegistry;
	let id: string;
	let app: FastifyInstance;
	let host: string;
	let clients: Client[];

	const start = async () => {
		app = await buildApp(registry, {
			accessKey: null,
			mcpKeepAliveMs: 50,
		});
		await app.listen({ port: 0, host: "127.0.0.1" });
		const address = app.server.address();
		if (!address || typeof address === "string") throw new Error("no port");
		host = `127.0.0.1:${address.port}`;
	};

	beforeEach(async () => {
		pr = createPrFixture();
		registry = new SessionRegistry();
		({ id } = await registry.open({ pr: pr.arg }));
		clients = [];
		await start();
	});
	afterEach(async () => {
		await Promise.all(clients.map((c) => c.close().catch(() => {})));
		await app.close();
		await registry.closeAll();
		await pr.cleanup();
	});

	const connect = async (query = ""): Promise<Client> => {
		const client = new Client({ name: "test-session", version: "1.0.0" });
		await client.connect(
			new StreamableHTTPClientTransport(new URL(`http://${host}/mcp${query}`)),
		);
		clients.push(client);
		return client;
	};
	const call = async (
		client: Client,
		name: string,
		args: Record<string, unknown>,
	): Promise<Tool> => {
		const r = await client.callTool({ name, arguments: args });
		const [first] = r.content as { type: string; text: string }[];
		return { error: r.isError === true, value: JSON.parse(first?.text ?? "") };
	};
	const api = (url: string, method = "GET", payload?: unknown) =>
		app.inject({
			method: method as "GET",
			url: `/api/r/${id}${url}`,
			headers: { host },
			...(payload === undefined ? {} : { payload: payload as object }),
		});
	const link = () => `http://${host}/r/${id}`;

	/** attach, Approve in the page, attach again: the approved result. */
	const join = async (client: Client) => {
		const asked = await call(client, "attach", {
			review: link(),
			name: "carbonless · main",
			machine: "devbox",
			harness: "Claude Code 2.1",
		});
		expect(asked.error, JSON.stringify(asked.value)).toBe(false);
		const request = asked.value.request as string;
		const ok = await api(`/agent/join/${request}`, "POST", { approve: true });
		expect(ok.statusCode, ok.body).toBe(200);
		const approved = await call(client, "attach", {
			review: link(),
			name: "carbonless · main",
			request,
		});
		expect(approved.value.state).toBe("approved");
		return approved.value as {
			token: string;
			watch: string;
			waiting: number;
			review: Record<string, unknown>;
			instructions: string;
		};
	};

	const slugOf = () => {
		const repo = (registry.peek(id) as unknown as { repo: string }).repo;
		const refs = execFileSync(
			"git",
			[
				"for-each-ref",
				"--format=%(refname)",
				`refs/crb/reviews/${id}/reviewers/*/artifacts`,
			],
			{ cwd: repo, encoding: "utf8", env: testGitEnv() },
		).trim();
		return refs.split("/reviewers/")[1]?.split("/")[0] ?? "";
	};

	it("artifact attaches as ai with the agent identity and the viewer's slug", async () => {
		const client = await connect();
		const { token, instructions } = await join(client);
		expect(instructions).toContain(ARTIFACT_INSTRUCTION);
		const r = await call(client, "artifact", {
			token,
			path: "metrics/run.json",
			side: "head",
			content: '{"p95": 12}',
		});
		expect(r.error, JSON.stringify(r.value)).toBe(false);
		expect(r.value).toMatchObject({
			path: "metrics/run.json",
			side: "head",
			commit: pr.head(),
			attacher: "ai",
			agent: "carbonless · main",
			mediaType: "application/json",
			size: 11,
		});
		// Stored under the viewer's own ref (the page's slug), not another's.
		const page = (await api("/artifacts")).json() as ArtifactsResponse;
		expect(r.value.reviewer).toBe(page.attacher);
		expect(slugOf()).toBe(page.attacher);
		const shown = page.files[0]?.artifact.after;
		expect(shown).toMatchObject({ attacher: "ai", agent: "carbonless · main" });
		// Never marked: the agent has no way to, and nothing was marked.
		expect(page.progress.lines.reviewed).toBe(0);
	});

	it("artifact refuses a bad path, a type it doesn't take, and an unknown commit", async () => {
		const client = await connect();
		const { token } = await join(client);
		const bad = await call(client, "artifact", {
			token,
			path: "../x.md",
			side: "head",
			content: "x",
		});
		expect(bad.value.error).toBe("invalid");
		const type = await call(client, "artifact", {
			token,
			path: "a.exe",
			side: "head",
			content: "x",
		});
		expect(type.value.error).toBe("invalid");
		const commit = await call(client, "artifact", {
			token,
			path: "a.md",
			side: "head",
			commit: "0".repeat(40),
			content: "x",
		});
		expect(commit.value.error).toBe("artifact-limit");
	});

	it("artifact checks the bytes against the type and the file size", async () => {
		const client = await connect();
		const { token } = await join(client);
		// A .png path with text, and an SVG with a NUL, are not what they say.
		const png = await call(client, "artifact", {
			token,
			path: "shot.png",
			side: "head",
			content: "not a png",
		});
		expect(png.value.error).toBe("invalid");
		const svg = await call(client, "artifact", {
			token,
			path: "icon.svg",
			side: "head",
			content: "<svg>\0</svg>",
		});
		expect(svg.value.error).toBe("invalid");
		// Over the per-file limit: refused, not cut.
		const big = await call(client, "artifact", {
			token,
			path: "big.txt",
			side: "head",
			content: "x".repeat(ARTIFACT_LIMITS.fileBytes + 1),
		});
		expect(big.error).toBe(true);
		expect(big.value.error).toBe("artifact-limit");
		const listed = await call(client, "artifacts", { token });
		expect(listed.value).toEqual({ artifacts: [] });
	});

	it("artifacts lists versions", async () => {
		const client = await connect();
		const { token } = await join(client);
		expect((await call(client, "artifacts", { token })).value).toEqual({
			artifacts: [],
		});
		await call(client, "artifact", {
			token,
			path: "n.md",
			side: "head",
			content: "one",
		});
		await call(client, "artifact", {
			token,
			path: "n.md",
			side: "base",
			content: "zero",
		});
		await call(client, "artifact", {
			token,
			path: "n.md",
			side: "head",
			content: "two",
		});
		const r = await call(client, "artifacts", { token });
		const list = r.value.artifacts as Record<string, unknown>[];
		expect(list).toHaveLength(3);
		expect(list.map((v) => v.side).sort()).toEqual(["base", "head", "head"]);
		for (const v of list) {
			expect(v).toMatchObject({
				path: "n.md",
				attacher: "ai",
				agent: "carbonless · main",
				outdated: null,
			});
			expect(v).toEqual(
				expect.objectContaining({
					id: expect.any(String),
					reviewer: expect.any(String),
					commit: expect.any(String),
					size: expect.any(Number),
				}),
			);
			expect(v).not.toHaveProperty("content");
		}
	});

	it("both tools refuse an unknown token", async () => {
		const client = await connect();
		const fake = `${id}.${"A".repeat(43)}`;
		for (const [name, args] of [
			["artifacts", {}],
			["artifact", { path: "a.md", side: "head", content: "x" }],
		] as const) {
			const r = await call(client, name, { token: fake, ...args });
			expect(r.value.error, name).toBe("unknown-token");
		}
	});
});
