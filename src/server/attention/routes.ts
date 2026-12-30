import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import {
	nextProblem,
	removedProblem,
	sameLogin,
} from "../../shared/attention.js";
import { GhError, WriteRefusedError } from "../errors.js";
import { validOwnerRepo } from "../gh.js";
import type { HomeService } from "../home/homeService.js";
import { passTurn } from "./handoff.js";

/**
 * The attention set's API (CAR-47): a PR's set (the review page's header,
 * Pass to…), and Pass to… itself, the one write here (an explicit press).
 * Its own scope, so a bad request is 400 and GitHub failing 502.
 */

const NUMBER = /^[1-9]\d{0,9}$/;

class AttentionRequestError extends Error {}

type PrParams = { owner: string; repo: string; number: string };

function prOf(params: PrParams) {
	const { owner, repo, number } = params;
	if (!validOwnerRepo(owner, repo) || !NUMBER.test(number)) {
		throw new AttentionRequestError(`Not a PR: ${owner}/${repo}#${number}`);
	}
	return { owner, repo, number: Number(number) };
}

export async function registerAttentionRoutes(
	app: FastifyInstance,
	home: Pick<
		HomeService,
		"attentionOf" | "attentionSoon" | "refreshPr" | "turnMoved" | "viewerLogin"
	>,
): Promise<void> {
	await app.register((async (scope) => {
		scope.setErrorHandler((error, _request, reply) => {
			const send = (status: number, message: string) =>
				reply.status(status).send({ error: message });
			if (error instanceof AttentionRequestError) {
				return send(400, error.message);
			}
			if (error instanceof WriteRefusedError && error.code === "writes-off") {
				return reply
					.status(403)
					.send({ error: error.message, code: error.code });
			}
			if (error instanceof GhError) return send(502, error.message);
			const status = (error as { statusCode?: number }).statusCode;
			if (status && status >= 400 && status < 500) {
				return send(status, (error as Error).message);
			}
			console.error(error);
			return send(500, "Internal server error");
		});

		// From old details at once, marked `refreshing`, while the PR is read
		// again (CAR-463); `?fresh=1` waits for that read.
		scope.get<{ Params: PrParams; Querystring: { fresh?: string } }>(
			"/api/attention/:owner/:repo/:number",
			(request) => {
				const pr = prOf(request.params);
				return request.query.fresh === "1"
					? home.attentionOf(pr.owner, pr.repo, pr.number)
					: home.attentionSoon(pr.owner, pr.repo, pr.number);
			},
		);
		// Pass to…: hands the turn to the line's people (REST review requests).
		scope.post<{ Params: PrParams }>(
			"/api/attention/:owner/:repo/:number/pass",
			async (request) => {
				const pr = prOf(request.params);
				const body = request.body as {
					next?: unknown;
					removed?: unknown;
					viewer?: unknown;
				} | null;
				const problem =
					nextProblem(body?.next) ?? removedProblem(body?.removed ?? []);
				if (problem) throw new AttentionRequestError(problem);
				if (typeof body?.viewer !== "string" || body.viewer === "") {
					throw new AttentionRequestError("viewer must be a login");
				}
				// The line was built for `viewer`; the writes go as the gh login.
				// Anyone else (a session viewing as someone else) writes nothing.
				const viewer = await home.viewerLogin();
				if (viewer === "") {
					throw new GhError("Couldn't read who you are on GitHub");
				}
				if (!sameLogin(viewer, body.viewer)) {
					throw new WriteRefusedError(
						"Writing to GitHub is off when viewing as someone else",
						"writes-off",
					);
				}
				return passTurn(home, pr, {
					viewer,
					next: body.next as string[],
					removed: (body.removed ?? []) as string[],
				});
			},
		);
	}) satisfies FastifyPluginAsync);
}
