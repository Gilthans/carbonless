import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import {
	type AnnotationOp,
	slotKey,
	type TriageSlot,
	type TriageSlots,
} from "../../shared/home.js";
import { GhError } from "../errors.js";
import { validOwnerRepo } from "../gh.js";
import { GitError } from "../git.js";
import type { QueuedPr, TriageQueue } from "../triage/queue.js";
import {
	HomeRequestError,
	type HomeService,
	NotOnHomeError,
} from "./homeService.js";
import { HomePeople } from "./people.js";
import type { HomeSearch } from "./search.js";
import type { TriageSlotReader } from "./triageSlots.js";

/**
 * Home's API, `/api/home/*` (contract: src/shared/home.ts). Registered as
 * its own Fastify scope so its errors map here: a bad request 400, a PR
 * Home doesn't list 404, GitHub failing 502. The app's own hooks (host,
 * access key, cross-site writes, version) run first, as for every route.
 */

export const MAX_NOTE = 500;
const MAX_REPOS = 100;
const MAX_QUERY = 300;
/** PRs one request may ask to analyze. */
const MAX_ANALYZED = 100;
const NUMBER = /^[1-9]\d{0,9}$/;

/** The op a request body names, or a HomeRequestError saying what's wrong. */
export function parseAnnotationOp(
	body: unknown,
	now: number = Date.now(),
): AnnotationOp {
	const fail = (m: string) => new HomeRequestError(m);
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		throw fail("Expected a JSON body");
	}
	const b = body as Record<string, unknown>;
	switch (b.op) {
		case "snooze": {
			const until =
				typeof b.until === "string" ? Date.parse(b.until) : Number.NaN;
			if (!Number.isFinite(until)) throw fail("until must be an ISO date-time");
			if (until <= now) throw fail("A snooze must end in the future");
			if (typeof b.wakeOnActivity !== "boolean") {
				throw fail("wakeOnActivity must be true or false");
			}
			return {
				op: "snooze",
				until: new Date(until).toISOString(),
				wakeOnActivity: b.wakeOnActivity,
			};
		}
		case "note":
			if (typeof b.text !== "string") throw fail("text must be a string");
			if (b.text.length > MAX_NOTE) {
				throw fail(`A note is at most ${MAX_NOTE} characters`);
			}
			return { op: "note", text: b.text };
		case "wake":
			return { op: "wake" };
		default:
			throw fail("op must be snooze, note or wake");
	}
}

/** The PRs a request asks to analyze, each once. */
function parseAnalyze(body: unknown): QueuedPr[] {
	const prs = (body as { prs?: unknown } | null)?.prs;
	if (!Array.isArray(prs) || prs.length === 0 || prs.length > MAX_ANALYZED) {
		throw new HomeRequestError(`prs must be 1 to ${MAX_ANALYZED} PRs`);
	}
	const named = new Map<string, QueuedPr>();
	for (const p of prs as unknown[]) {
		const { owner, repo, number } = (p ?? {}) as Record<string, unknown>;
		if (
			typeof owner !== "string" ||
			typeof repo !== "string" ||
			typeof number !== "number" ||
			!validOwnerRepo(owner, repo) ||
			!NUMBER.test(String(number))
		) {
			throw new HomeRequestError("Each PR must be { owner, repo, number }");
		}
		const pr = { owner, repo, number };
		named.set(slotKey(pr), pr);
	}
	return [...named.values()];
}

/** Whether an analysis of the PR adds anything: not while one is on its way, nor of a version that has one. */
const toAsk = (slot: TriageSlot | undefined): boolean =>
	slot !== undefined &&
	slot.state !== "queued" &&
	slot.state !== "running" &&
	!(slot.state === "done" && !slot.older);

export async function registerHomeRoutes(
	app: FastifyInstance,
	home: HomeService,
	search: HomeSearch,
	options: {
		/** The people picker's suggestions; one for `home` by default. */
		people?: HomePeople;
		/** The rows' triage slots, and what Analyze adds to; none: no such routes. */
		triage?: {
			slots: Pick<TriageSlotReader, "read">;
			queue: Pick<TriageQueue, "add">;
		};
	} = {},
): Promise<void> {
	const people = options.people ?? new HomePeople(home);
	await app.register((async (scope) => {
		scope.setErrorHandler((error, _request, reply) => {
			const send = (status: number, message: string) =>
				reply.status(status).send({ error: message });
			if (error instanceof HomeRequestError) return send(400, error.message);
			if (error instanceof NotOnHomeError) return send(404, error.message);
			if (error instanceof GhError) return send(502, error.message);
			if (error instanceof GitError) return send(500, error.message);
			const status = (error as { statusCode?: number }).statusCode;
			if (status && status >= 400 && status < 500) {
				return send(status, (error as Error).message);
			}
			console.error(error);
			return send(500, "Internal server error");
		});

		scope.get("/api/home", () => home.view());
		// A repo's rows (in the view, or picked in its settings: any repo);
		// `fresh=1` reads GitHub now (Refresh, Retry, a save after a failed pick);
		// `seen=N`: a first read's answer after its Nth batch (RepoHome.progress);
		// `whole=1`: the page shows a whole list, so only a whole one answers;
		// `wait=1`: a refresh is out (RepoHome.refreshing), answer once it's done.
		scope.get<{
			Params: { owner: string; repo: string };
			Querystring: {
				fresh?: unknown;
				seen?: unknown;
				whole?: unknown;
				wait?: unknown;
			};
		}>("/api/home/repos/:owner/:repo", (request) => {
			const { owner, repo } = request.params;
			if (!validOwnerRepo(owner, repo)) {
				throw new HomeRequestError(`Not a repository: ${owner}/${repo}`);
			}
			const { seen } = request.query;
			if (
				seen !== undefined &&
				(typeof seen !== "string" || !/^(0|[1-9]\d{0,8})$/.test(seen))
			) {
				throw new HomeRequestError("seen must be a whole number");
			}
			return home.repo(owner, repo, {
				fresh: request.query.fresh === "1",
				whole: request.query.whole === "1",
				wait: request.query.wait === "1",
				...(seen === undefined ? {} : { seen: Number(seen) }),
			});
		});
		scope.post<{ Params: { owner: string; repo: string; number: string } }>(
			"/api/home/prs/:owner/:repo/:number/annotations",
			(request) => {
				const { owner, repo, number } = request.params;
				if (!validOwnerRepo(owner, repo) || !NUMBER.test(number)) {
					throw new HomeRequestError(`Not a PR: ${owner}/${repo}#${number}`);
				}
				return home.annotate(
					owner,
					repo,
					Number(number),
					parseAnnotationOp(request.body),
				);
			},
		);
		const { triage } = options;
		if (triage) {
			const slots = async (): Promise<TriageSlots> => ({
				slots: await triage.slots.read(),
			});
			scope.get("/api/home/triage", slots);
			scope.post("/api/home/triage/analyze", async (request, reply) => {
				// All of them, before any is queued.
				const prs = await Promise.all(
					parseAnalyze(request.body).map((p) =>
						home.toAnalyze(p.owner, p.repo, p.number),
					),
				);
				const now = (await slots()).slots;
				const several = prs.length > 1;
				for (const pr of prs) {
					if (!toAsk(now[slotKey(pr)])) continue;
					const { owner, repo, number } = pr;
					triage.queue.add(
						{ owner, repo, number },
						// An agent for one PR stays ready; one of several ends (call 26).
						{ by: "human", endAfter: several, front: !several },
					);
				}
				return reply.status(202).send(await slots());
			});
		}
		scope.put("/api/home/view", (request) => {
			const repos = (request.body as { repos?: unknown } | null)?.repos;
			if (
				!Array.isArray(repos) ||
				repos.length > MAX_REPOS ||
				!repos.every((r) => typeof r === "string" && r.length <= 300)
			) {
				throw new HomeRequestError(
					`repos must be at most ${MAX_REPOS} strings`,
				);
			}
			return home.setRepos(repos as string[]);
		});
		scope.get<{ Querystring: { q?: unknown; only?: unknown } }>(
			"/api/home/search",
			(request) => {
				const q = request.query.q ?? "";
				if (typeof q !== "string" || q.length > MAX_QUERY) {
					throw new HomeRequestError(
						`q must be at most ${MAX_QUERY} characters`,
					);
				}
				const { only } = request.query;
				if (only !== undefined && only !== "repos") {
					throw new HomeRequestError("only must be repos");
				}
				return search.search(q, only === "repos" ? { only } : {});
			},
		);
		scope.get<{ Querystring: { q?: unknown } }>(
			"/api/home/people",
			(request) => {
				const q = request.query.q ?? "";
				if (typeof q !== "string" || q.length > MAX_QUERY) {
					throw new HomeRequestError(
						`q must be at most ${MAX_QUERY} characters`,
					);
				}
				return people.people(q);
			},
		);
	}) satisfies FastifyPluginAsync);
}
