import { existsSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { JOIN } from "../../shared/agent.js";
import type { PrAttention } from "../../shared/attention.js";
import { agentsDir } from "../agent/checkout.js";
import { agentConfig } from "../agent/host.js";
import { ACP_ON_FILE } from "../agent/join.js";
import { prSlug } from "../home/facts.js";
import type { HomeService } from "../home/homeService.js";
import { StartedReviews } from "../home/started.js";
import { lazyLoad } from "../lazyLoad.js";
import { type SessionRegistry, UnknownReviewError } from "../registry.js";
import type { Session } from "../session.js";
import { slugify } from "../slug.js";
import {
	type JoinableDeps,
	type JoinableReview,
	listJoinable,
	NO_HOME_ATTENTION,
} from "./reviews.js";
import type { McpRequestContext } from "./server.js";
import {
	isSafeOrigin,
	JOIN_REQUEST,
	parseSessionToken,
	REVIEW_ID,
} from "./watch.js";

/**
 * `/mcp`: crb's MCP server over Streamable HTTP, stateless (a crb restart
 * needs no re-initialise), behind the access key and Host/Origin checks
 * like every route. `/mcp/watch/<review>`: a joined session's watcher, a
 * held GET that is its keep-alive. `/mcp/attach-wait/<review>/<request>`:
 * a session's approval wait, held until the reviewer answers its request
 * (never carries a token).
 */

export interface McpRouteDeps {
	registry: SessionRegistry;
	reviews(origin: string, query?: string): Promise<JoinableReview[]>;
	/** The key the watcher's URL carries (the server's own); null: keyless. */
	accessKey: string | null;
	/** A proxy's origin in front (config `serve.publicUrl`). */
	publicUrl?: string;
	/** This server's address, when the request's Host can't be used. */
	baseUrl(): string;
	/** Whether review `id` has a joined session on disk (joined.json). */
	joinedOnDisk(id: string): boolean;
	/** A PR's attention set for `review` (HomeService.attentionOf); none: no Home. */
	attention?(owner: string, repo: string, number: number): Promise<PrAttention>;
	/** The watcher's keep-alive period (tests). */
	keepAliveMs?: number;
}

/**
 * The MCP SDK (with zod and ajv) and crb's tools on it, loaded on the first
 * /mcp request, not before crb serve listens: about 40% of the modules a
 * start loaded, and no page needs them (CAR-433). serve.ts warms it a
 * while after listening.
 */
export const loadMcp = lazyLoad(async () => {
	const [server, http] = await Promise.all([
		import("./server.js"),
		import("@modelcontextprotocol/sdk/server/streamableHttp.js"),
	]);
	return {
		createMcpServer: server.createMcpServer,
		StreamableHTTPServerTransport: http.StreamableHTTPServerTransport,
	};
});

/** JSON-RPC's answer to a request crb couldn't handle. */
const INTERNAL_ERROR = {
	jsonrpc: "2.0",
	error: { code: -32603, message: "Internal server error" },
	id: null,
} as const;

/** This server as the request reached it: a proxy's origin, the Host, else baseUrl. */
function originOf(
	request: Pick<FastifyRequest, "headers">,
	deps: Pick<McpRouteDeps, "publicUrl" | "baseUrl">,
): string {
	const host = request.headers.host ?? "";
	if (deps.publicUrl) {
		const pub = new URL(deps.publicUrl);
		if (host.toLowerCase() === pub.host.toLowerCase()) return pub.origin;
	}
	const origin = `http://${host}`;
	return isSafeOrigin(origin) ? origin : deps.baseUrl();
}

/** The spawn secret's header (X-Crb-Spawn), when it is one string. */
function spawnHeader(request: Pick<FastifyRequest, "headers">): {
	spawn?: string;
} {
	const v = request.headers["x-crb-spawn"];
	return typeof v === "string" && v ? { spawn: v } : {};
}

/** Fastify's headers set so far (the security headers), on a hijacked reply. */
function carryHeaders(reply: FastifyReply): void {
	for (const [name, value] of Object.entries(reply.getHeaders())) {
		if (value !== undefined) reply.raw.setHeader(name, value as string);
	}
}

export function registerMcp(app: FastifyInstance, deps: McpRouteDeps): void {
	app.post("/mcp", async (request, reply) => {
		const ctx: McpRequestContext = {
			origin: originOf(request, deps),
			key: deps.accessKey,
			remote: request.ip,
			...spawnHeader(request),
		};
		let mcp: Awaited<ReturnType<typeof loadMcp>>;
		try {
			mcp = await loadMcp();
		} catch (error) {
			console.error(error);
			return reply.code(500).send(INTERNAL_ERROR);
		}
		const { createMcpServer, StreamableHTTPServerTransport } = mcp;
		const server = createMcpServer(deps, ctx);
		const transport = new StreamableHTTPServerTransport({
			sessionIdGenerator: undefined,
			enableJsonResponse: true,
		});
		reply.hijack();
		carryHeaders(reply);
		reply.raw.on("close", () => {
			void transport.close().catch(() => {});
			void server.close().catch(() => {});
		});
		try {
			await server.connect(transport);
			await transport.handleRequest(request.raw, reply.raw, request.body);
		} catch (error) {
			console.error(error);
			if (!reply.raw.headersSent) {
				reply.raw.writeHead(500, { "content-type": "application/json" });
				reply.raw.end(JSON.stringify(INTERNAL_ERROR));
			}
		}
	});
	// Stateless: no server-sent stream to open, no session to end.
	const noStream = async (_request: FastifyRequest, reply: FastifyReply) =>
		reply
			.code(405)
			.header("allow", "POST")
			.send({ error: "Method not allowed" });
	app.get("/mcp", noStream);
	app.delete("/mcp", noStream);

	app.get<{ Params: { review: string } }>(
		"/mcp/watch/:review",
		async (request, reply) => {
			const id = request.params.review;
			if (!REVIEW_ID.test(id)) {
				return reply.code(404).send({ error: "Not a review id" });
			}
			const bearer = /^Bearer (\S+)$/.exec(
				request.headers.authorization ?? "",
			)?.[1];
			const token = parseSessionToken(bearer);
			if (!token || token.id !== id) {
				return reply
					.code(401)
					.send({ error: "Expected Authorization: Bearer <token>" });
			}
			// Only attach opens a review: a token opens one only when a
			// session is joined to it on disk (a crb restart since the join).
			const open = deps.registry.peek(id);
			if (!open && !deps.joinedOnDisk(id)) {
				return reply
					.code(410)
					.send({ error: "Not joined to this review: call attach again" });
			}
			let session: Session;
			try {
				session = open ?? (await deps.registry.get(id));
			} catch (error) {
				if (error instanceof UnknownReviewError) {
					return reply.code(410).send({ error: "No such review" });
				}
				// The review can't open right now (gh, git, a restart): no
				// status at all, so curl sees a dropped connection and the
				// watcher retries (any 4xx or 5xx would end it as detached).
				reply.hijack();
				request.raw.socket.destroy();
				return;
			}
			const host = session.agent;
			const lease = host ? await host.sessionWatch(token.secret) : null;
			if (!host || !lease) {
				return reply
					.code(410)
					.send({ error: "Not joined to this review: call attach again" });
			}
			// A use of the review only once the token checks out.
			deps.registry.touch(id);
			const m = session.prMeta();
			const pr = `${m.owner}/${m.repo}#${m.number}`;
			reply.hijack();
			carryHeaders(reply);
			const res = reply.raw;
			res.writeHead(200, {
				"content-type": "text/plain; charset=utf-8",
				"cache-control": "no-store",
				"x-accel-buffering": "no",
			});
			res.flushHeaders();
			let done = false;
			// The keep-alive is contact too: its last contact on disk moves on
			// (a restart never finds a watched join idle).
			const keepAlive = setInterval(() => {
				res.write("\n");
				lease.alive();
			}, deps.keepAliveMs ?? JOIN.keepAliveMs);
			const finish = (line: string | null) => {
				if (done) return;
				done = true;
				clearInterval(keepAlive);
				if (line === null) res.destroy();
				else res.end(`${line}\n`);
			};
			res.on("close", () => {
				done = true;
				clearInterval(keepAlive);
				lease.close();
			});
			// Gone while the review opened: no 'close' is coming.
			if (request.socket.destroyed) {
				done = true;
				clearInterval(keepAlive);
				lease.close();
				return;
			}
			void lease.deliver.then(() =>
				finish(
					`carbonless: a question is waiting on ${pr}. Call crb's next tool, answer with reply, then run this watch command again.`,
				),
			);
			void lease.ended.then((how) => {
				if (how === "closed") return finish(null);
				if (how === "replaced") {
					return finish(
						"carbonless: a newer watcher took over for this session; don't run this one again.",
					);
				}
				const why = host.join.view().left?.why ?? "detached";
				finish(
					`carbonless: you are no longer joined to ${pr} (${why}); don't run this watch again. Call attach if the reviewer asks you to join again.`,
				);
			});
		},
	);

	app.get<{ Params: { review: string; request: string } }>(
		"/mcp/attach-wait/:review/:request",
		async (request, reply) => {
			const { review: id, request: ask } = request.params;
			if (!REVIEW_ID.test(id) || !JOIN_REQUEST.test(ask)) {
				return reply.code(404).send({ error: "Not a join request" });
			}
			// Never opens a review: a request lives only on an open one (a
			// crb restart forgets it, and the wait's 4xx line says ask again).
			const session = deps.registry.peek(id);
			const wait = session?.agent?.join.answerOf(ask) ?? null;
			if (!session || !wait) {
				return reply
					.code(404)
					.send({ error: "Unknown join request: call attach again" });
			}
			const m = session.prMeta();
			const pr = `${m.owner}/${m.repo}#${m.number}`;
			reply.hijack();
			carryHeaders(reply);
			const res = reply.raw;
			res.writeHead(200, {
				"content-type": "text/plain; charset=utf-8",
				"cache-control": "no-store",
				"x-accel-buffering": "no",
			});
			res.flushHeaders();
			let done = false;
			const keepAlive = setInterval(
				() => res.write("\n"),
				deps.keepAliveMs ?? JOIN.keepAliveMs,
			);
			const stop = () => {
				done = true;
				clearInterval(keepAlive);
				wait.cancel();
			};
			res.on("close", stop);
			if (request.socket.destroyed) {
				stop();
				return;
			}
			void wait.answer.then((answer) => {
				if (done) return;
				stop();
				res.end(`${waitLine(answer, pr, ask)}\n`);
			});
		},
	);
}

/** The approval wait's one line (no token: attach hands that out). */
function waitLine(
	answer: "approved" | "denied" | "expired",
	pr: string,
	request: string,
): string {
	if (answer === "approved") {
		return `carbonless: the reviewer approved your join to ${pr}. Call attach with request ${request} now.`;
	}
	if (answer === "denied") {
		return `carbonless: the reviewer denied your join to ${pr}. Don't ask again unless they tell you to.`;
	}
	return `carbonless: your join request to ${pr} expired. Call attach again to ask again.`;
}

/** listJoinable's sources on a running server: the registry, the clones, Home's cache. */
export function joinableDeps(
	registry: SessionRegistry,
	home: HomeService | undefined,
): JoinableDeps {
	// Home's own scan when there is a Home: one set of memos and one
	// coverage cache for both (CAR-324).
	const started = home?.startedSource() ?? new StartedReviews();
	const dir = (id: string, file: string) => join(agentsDir(), id, file);
	return {
		open: () =>
			registry.list().map(({ session, lastUsed }) => {
				const m = session.prMeta();
				return {
					id: session.id,
					owner: m.owner,
					repo: m.repo,
					number: m.number,
					title: m.title,
					headBranch: m.headBranch,
					baseBranch: m.baseBranch,
					state: m.state,
					lastUsed,
					agent: session.agent !== null,
					buddy: session.agent?.buddy() ?? null,
					asOf: session.info().asOf,
				};
			}),
		// An open review with an agent is the reviewer's own; else Home's
		// login (read once per server, as Home's first page does).
		viewer: async () => {
			const own = registry.list().find((e) => e.session.agent !== null);
			if (own) return own.session.info().viewer;
			const known = home?.knownViewer();
			if (known) return slugify(known);
			const login = home ? await home.viewerLoginForRead() : "";
			return login ? slugify(login) : null;
		},
		// Listed without coverage; counted only for the rows it answers.
		started: (slug) => started.list(slug, new Set()),
		coverage: async (slug, reviews) =>
			started.coverage ? started.coverage(slug, reviews) : new Map(),
		cached: (owner, repo, number) => home?.cachedPr(owner, repo, number),
		acpConfigured: async () => (await agentConfig()).agent !== null,
		spawned: (id) => existsSync(dir(id, ACP_ON_FILE)),
		joinedOnDisk: (id) => existsSync(dir(id, "joined.json")),
		// Home's facts and its batched read; a server without Home (tests)
		// says so for each, never an empty set.
		attention: async (ids) =>
			home
				? home.attentionOfMany(ids)
				: new Map(ids.map((id) => [prSlug(id), { error: NO_HOME_ATTENTION }])),
	};
}

export { listJoinable };
