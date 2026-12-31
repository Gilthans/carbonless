// The fake `gh` for tests. It answers exactly the calls src/server/gh.ts and
// src/server/clone.ts make, from the scenario JSON at $CRB_FAKE_GH (see
// scenario.ts), or from the scenario a router file there picks (route.mjs).
// Every call is appended to $CRB_FAKE_GH_LOG when set (a router's test log).
//
// One call is one run of fakeGh(io), with the semantics of a gh process:
// the scenario is read at its start, a write saves what it read (see the
// hazards in scenario.ts), and exit() ends the call wherever it is. It runs
// in the fake gh server (server.mjs: test/fake-gh/gh, a shell shim, forwards
// each call there) or, without one, in a process of its own (cli.mjs).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { writeFileAtomic } from "./atomic.mjs";
import { KEPT_TAGS as GITHUB_KEPT_TAGS } from "./keptTags.mjs";
import { routeCall } from "./route.mjs";

const run = promisify(execFile);

/** Thrown by exit(): ends a call with its exit code. */
class FakeGhExit extends Error {
	constructor(code) {
		super(`fake gh exited ${code}`);
		this.code = code;
	}
}

/**
 * Runs one gh call; resolves to its exit code. `io`: `args`, `env`, `cwd`,
 * `stdin()` (the body of `--input -`), `out`/`err` (text written to stdout
 * and stderr), `log(path, line)` (appends the call to $CRB_FAKE_GH_LOG;
 * resolves false when gh was killed instead), and optionally `killed()`,
 * true once the caller killed gh.
 */
/**
 * A PR's mergeStateStatus when its view gives none. Not one value on
 * purpose: the Final Verdict's read keeps GitHub's "not known yet"
 * (UNKNOWN), which its tests' cards are built on (as BLOCKED, update.spec's
 * unsaved-work test fails); the merge banner's read says BLOCKED, as
 * UNKNOWN would make every page re-read it every 5 s as if GitHub were
 * still computing (and knock on a crb an update restarts). A test that
 * cares sets the view's own.
 */
const DEFAULT_VERDICT_MERGE_STATE = "UNKNOWN";
/** Every repository's REST id. */
const REPO_ID = 4242;
const DEFAULT_BANNER_MERGE_STATE = "BLOCKED";

/**
 * The PR's mergeStateStatus as a read says it: BLOCKED while its base
 * requires conversation resolution (`mergeRepo.requiresConversationResolution`)
 * and one of its threads is open, else the view's own (or `fallback`).
 */
function mergeStateOf(s, pr, fallback) {
	const open =
		s.mergeRepo?.requiresConversationResolution === true &&
		(pr.graphql?.reviewThreads ?? []).some((t) => !t.isResolved);
	return open ? "BLOCKED" : (pr.view?.mergeStateStatus ?? fallback);
}

export async function fakeGh(io) {
	try {
		await call(io);
		return 0;
	} catch (error) {
		if (error instanceof FakeGhExit) return error.code;
		// What node prints for an uncaught error, and its exit code.
		io.err(`${error?.stack ?? error}\n`);
		return 1;
	}
}

async function call(io) {
	const { args, env, stdin } = io;
	const writeOut = io.out;
	const writeErr = io.err;
	const exit = (code) => {
		throw new FakeGhExit(code);
	};
	// Relative paths against the call's cwd, as a process of its own would.
	const at = (path) => resolve(io.cwd, path);
	// $CRB_FAKE_GH is the scenario, or a router naming each test's (route.mjs).
	const routed = routeCall(at(env.CRB_FAKE_GH), args, env);
	if (routed.stray) {
		writeErr(`${routed.stray}\n`);
		exit(1);
	}
	const { scenarioPath, logPath } = routed;
	const s = JSON.parse(routed.text);
	// Logged after reading the scenario: once a call shows in the log, a test may
	// rewrite the scenario without affecting that call.
	// io.log writes it (the shim, in the server: only a gh still alive logs,
	// as a process does), or says the gh was killed meanwhile.
	if (logPath?.includes("\n")) {
		writeErr(`fake gh: a log path with a newline: ${JSON.stringify(logPath)}\n`);
		exit(1);
	}
	if (logPath && !(await io.log(logPath, `${args.join(" ")}\n`))) {
		exit(137);
	}

	function fail(message, code = 1) {
		writeErr(`${message}\n`);
		exit(code);
	}
	function print(value) {
		writeOut(`${JSON.stringify(value)}\n`);
		exit(0);
	}
	const unsupported = () => fail(`fake gh: unsupported: ${args.join(" ")}`, 2);
	/**
	 * Waits `ms`; a call whose gh was killed meanwhile ends there, saving
	 * nothing. setImmediate after the timer: news of a kill that came while
	 * it waited (the server's socket closing) is taken in first.
	 */
	const sleep = async (ms) => {
		await new Promise((resolve) => setTimeout(resolve, ms));
		await new Promise((resolve) => setImmediate(resolve));
		if (io.killed?.()) exit(137);
	};
	/**
	 * Waits `ms`, then for as long as the scenario holds `op` (a test's gate:
	 * it releases the call by taking `op` out of `hold`, whatever the clock),
	 * unless `op` was let through when this call began. The scenario is re-read
	 * for that only; its new `hold` is kept, so a write saved after doesn't put
	 * the gate back. Other test edits made while it waited are overwritten if
	 * this call saves (a write): see the hazards in scenario.ts (HoldOp).
	 *
	 * A release seen ends the wait only after one more turn for news of a
	 * kill: a test kills gh, awaits its exit, then releases, and the kill
	 * may land between sleep()'s check and the read that sees the release.
	 * Its socket closed before the release was written, so the next turn
	 * takes it in, and the killed call saves nothing (CAR-274).
	 */
	async function delay(op, ms) {
		if (ms) await sleep(ms);
		if (!s.hold?.includes(op) || s.letThrough?.includes(op)) return;
		for (;;) {
			const hold = JSON.parse(readFileSync(scenarioPath, "utf8")).hold;
			if (!hold?.includes(op)) {
				s.hold = hold;
				await sleep(0);
				return;
			}
			await sleep(20);
		}
	}
	/**
	 * Writes the scenario back: writes (replies, resolving) last for the test.
	 * Atomically, as other gh processes and the test read the file meanwhile.
	 */
	const save = () =>
		writeFileAtomic(scenarioPath, JSON.stringify(s, null, "\t"));
	/** The scenario's failNext when it is for `op`, used up. */
	function failNextFor(op) {
		const f = s.failNext;
		if (!f || f.op !== op) return undefined;
		// `times`: fails that many calls in a row, then is used up.
		if (typeof f.times === "number" && f.times > 1) s.failNext = { ...f, times: f.times - 1 };
		else delete s.failNext;
		save();
		return f;
	}
	/**
	 * A thread as GitHub's GraphQL lists it now: without replies still within
	 * their `hiddenUntil` (replyUnlistedMs) or posted while `replyUnlisted`
	 * holds (until a test clears it), which come last.
	 */
	function unlisted(t) {
		const all = t.comments?.nodes ?? [];
		const shown = all.filter(
			(c) => !(c.hiddenUntil > Date.now()) && !(c.unlisted && s.replyUnlisted),
		);
		if (shown.length === all.length) return t;
		const last = shown.at(-1);
		return {
			...t,
			comments: {
				...t.comments,
				totalCount: t.comments.totalCount - (all.length - shown.length),
				nodes: shown,
			},
			latest: last
				? {
						nodes: [
							{
								author: last.author,
								createdAt: last.createdAt,
								publishedAt: last.publishedAt,
								state: last.state,
							},
						],
					}
				: t.latest,
		};
	}
	/** The REST id of a thread's comment: (index + 1) * 1000 + its position. */
	const restId = (i, j) => (i + 1) * 1000 + j;
	/** Whether a write's change (an edit, a delete) still waits to show in GraphQL. */
	const lagging = (c) => c.changedAt !== undefined && c.changedAt + (s.writeUnlistedMs ?? 0) > Date.now();
	/**
	 * A comment as GraphQL shows it now: within writeUnlistedMs of an edit,
	 * its text before it.
	 */
	function asShown(c) {
		const { changedAt, before, removed, ...rest } = c;
		return before && lagging(c) ? { ...rest, ...before } : rest;
	}
	/**
	 * A thread node without its deleted comments (`removed`, once
	 * writeUnlistedMs has passed): the next one becomes its first, keeping
	 * the opener's commit and hunk, and the last one left its latest.
	 */
	function withoutRemoved(t) {
		const all = t.comments?.nodes;
		const gone = (c) => c.removed && !lagging(c);
		if (!all) return { ...t, ...(t.first ? { first: { ...t.first, nodes: t.first.nodes.map(asShown) } } : {}) };
		const shown = all.filter((c) => !gone(c)).map(asShown);
		const opener = t.first?.nodes?.[0];
		const first =
			opener && gone(opener) && shown[0]
				? { nodes: [{ ...shown[0], originalCommit: opener.originalCommit, diffHunk: opener.diffHunk ?? "" }] }
				: t.first
					? { ...t.first, nodes: t.first.nodes.map(asShown) }
					: undefined;
		const last = shown.at(-1);
		const lastGone = all.length > 0 && gone(all.at(-1));
		return {
			...t,
			...(first ? { first } : {}),
			comments: {
				...t.comments,
				totalCount: t.comments.totalCount - (all.length - shown.length),
				nodes: shown,
			},
			...(lastGone && last
				? {
						latest: {
							nodes: [
								{
									author: last.author,
									createdAt: last.createdAt,
									publishedAt: last.publishedAt,
									state: last.state,
								},
							],
						},
					}
				: {}),
		};
	}
	/**
	 * A PR's thread nodes, each with an id (`T<pr>-<index>` unless it has
	 * one), what the viewer may do (GitHub's defaults: reply, and resolve an
	 * open thread or unresolve a resolved one) and its comments' REST ids.
	 */
	const threadNodes = (pr, nodes) =>
		nodes.map(unlisted).map((t, i) => {
			// Comment ids: `C<pr>-<index>` for the opener, `-<n>` after for the rest.
			const cid = (c, j) => c?.id ?? (j === 0 ? `C${pr}-${i}` : `C${pr}-${i}-${j}`);
			// A fixture may give its own databaseId (null: GitHub gave none).
			const ided = (c, j) => ({
				...c,
				id: cid(c, j),
				databaseId: c && "databaseId" in c ? c.databaseId : restId(i, j),
			});
			return withoutRemoved({
				viewerCanReply: true,
				viewerCanResolve: !t.isResolved,
				viewerCanUnresolve: t.isResolved === true,
				// The PR's head as this answer has it: what `line` counts on.
				headOf: { headRefOid: s.prs[pr]?.view?.headRefOid ?? null },
				...t,
				id: t.id ?? `T${pr}-${i}`,
				...(t.first
					? {
							first: {
								...t.first,
								nodes: (t.first.nodes ?? []).map(ided),
							},
						}
					: {}),
				...(t.comments
					? {
							comments: {
								...t.comments,
								nodes: (t.comments.nodes ?? []).map(ided),
							},
						}
					: {}),
			});
		});
	/** Whether a thread's every comment is deleted (`removed`, shown so no more). */
	const allRemoved = (t) => t.removed === true && !lagging(t);
	/** A thread started while `threadUnlisted` held: GraphQL doesn't list it yet. */
	const hiddenThread = (t) => t.unlisted === true && s.threadUnlisted === true;
	/**
	 * Where thread `id` is: its PR's number, its index there and the node as
	 * served; none once deleted (deletedThreads).
	 */
	function threadPlace(id) {
		if ((s.deletedThreads ?? []).includes(id)) return undefined;
		for (const [n, p] of Object.entries(s.prs)) {
			const raw = p.graphql?.reviewThreads ?? [];
			const nodes = threadNodes(n, raw);
			const i = nodes.findIndex((t) => t.id === id);
			if (i >= 0) {
				return allRemoved(raw[i]) || hiddenThread(raw[i]) ? undefined : { n, i, node: nodes[i] };
			}
		}
		return undefined;
	}
	/** A thread node by its id, in any PR; none once deleted (deletedThreads). */
	const threadById = (id) => threadPlace(id)?.node;
	/** A thread node as a summary query gets it: no text, a page of comments. */
	const summarize = (t) => ({
		...t,
		first: { nodes: (t.first?.nodes ?? []).map(summaryOf) },
		...(t.comments
			? {
					comments: {
						totalCount: t.comments.totalCount,
						...commentPage((t.comments.nodes ?? []).map(summaryOf), 0),
					},
				}
			: {}),
	});
	const escapeHtml = (t) =>
		t.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
	/**
	 * Appends the viewer's reply to the thread at index `i` of PR `n` (in the
	 * scenario, saved) and returns it as GitHub's REST API answers.
	 */
	function storeReply(n, i, body) {
		const t = s.prs[n].graphql.reviewThreads[i];
		const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
		const author = {
			login: s.user.login,
			__typename: "User",
			...(s.user.avatarUrl ? { avatarUrl: s.user.avatarUrl } : {}),
		};
		const times = { createdAt: now, publishedAt: now, state: "SUBMITTED" };
		const listed = t.comments?.nodes ?? [];
		// Older fixtures keep the opener only in `first`.
		const before = listed.length ? listed : (t.first?.nodes ?? []).slice(0, 1);
		const html = renderedHtml(body);
		t.comments = {
			...(t.comments ?? {}),
			totalCount: (t.comments?.totalCount ?? before.length) + 1,
			nodes: [
				...before,
				{
					author,
					...times,
					body,
					bodyText: rendered(body),
					bodyHTML: html,
					...(s.replyUnlistedMs ? { hiddenUntil: Date.now() + s.replyUnlistedMs } : {}),
					...(s.replyUnlisted ? { unlisted: true } : {}),
				},
			],
		};
		t.latest = { nodes: [{ author, ...times }] };
		save();
		const j = t.comments.nodes.length - 1;
		return {
			id: restId(i, j),
			node_id: t.comments.nodes[j].id ?? `C${n}-${i}-${j}`,
			in_reply_to_id: restId(i, 0),
			body,
			body_text: rendered(body),
			body_html: html,
			user: { login: s.user.login, type: "User", avatar_url: s.user.avatarUrl ?? "" },
			created_at: now,
		};
	}
	/**
	 * Fails like `gh api` on an HTTP error: GitHub's answer on stdout, and on
	 * stderr only its top-level message with the status (the details stay in
	 * the answer).
	 */
	function httpFail(status, message, errors) {
		writeOut(
			`${JSON.stringify({ message, ...(errors ? { errors } : {}), status: String(status) })}\n`,
		);
		fail(`gh: ${message} (HTTP ${status})`);
	}
	/**
	 * Fails like `gh api graphql` on GraphQL errors: the answer (data null)
	 * on stdout, `gh: <messages>` on stderr; an error's `type` only if given.
	 */
	function graphqlFail(field, errors) {
		writeOut(
			`${JSON.stringify({ data: { [field]: null }, errors: errors.map((e) => ({ ...e, path: [field] })) })}\n`,
		);
		fail(`gh: ${errors.map((e) => e.message).join("\n")}`);
	}
	/** The scenario's failNext, as gh would fail with it. */
	function failAs(f, field) {
		if (f.graphql) graphqlFail(field, [f.graphql]);
		httpFail(f.status, f.message ?? HTTP_MESSAGES[f.status] ?? "Error");
	}
	const HTTP_MESSAGES = {
		400: "Problems parsing JSON",
		401: "Bad credentials",
		403: "Resource not accessible by integration",
		410: "Gone",
		404: "Not Found",
		422: "Unprocessable Entity",
		500: "Server Error",
		502: "Bad Gateway",
		503: "Service Unavailable",
		504: "Gateway Timeout",
	};
	/**
	 * Check contexts as GraphQL answers them: with `isRequired` (a context's
	 * `required`, default false) when asked, never the scenario's own field.
	 */
	const checkContexts = (contexts, required) =>
		contexts.map(({ required: r, ...c }) => (required ? { ...c, isRequired: r === true } : c));
	/** A comment without its text, as a summary lists it. */
	const summaryOf = ({ body, bodyText, bodyHTML, diffHunk, ...rest }) => rest;
	/**
	 * Every comment of a thread node with its text: the listed ones, the
	 * opener's text and hunk from `first` (older fixtures keep it only there).
	 */
	function commentTexts(node) {
		const listed = node.comments?.nodes ?? [];
		const opener = node.first?.nodes?.[0] ?? {};
		return (listed.length ? listed : [opener]).map((c, j) => {
			const own = j === 0 ? { ...c, ...opener, id: c.id ?? opener.id } : c;
			const mine = own.author?.login?.toLowerCase() === s.user.login.toLowerCase();
			return {
				...own,
				body: own.body ?? own.bodyText ?? "",
				bodyText: own.bodyText ?? "",
				bodyHTML: own.bodyHTML ?? "",
				diffHunk: j === 0 ? (opener.diffHunk ?? "") : (own.diffHunk ?? ""),
				lastEditedAt: own.lastEditedAt ?? null,
				// GitHub's for a writer: their own comments (maintainers' others' too).
				viewerCanUpdate: own.viewerCanUpdate ?? mine,
				viewerCanDelete: own.viewerCanDelete ?? mine,
				viewerDidAuthor: mine,
			};
		});
	}
	/** A page of a thread's comments from `start` (cursor `cursor:<n>`). */
	function commentPage(all, start) {
		const end = start + (s.commentPageSize ?? 100);
		const hasNextPage = end < all.length;
		return {
			pageInfo: { hasNextPage, endCursor: hasNextPage ? `cursor:${end}` : null },
			nodes: all.slice(start, end),
		};
	}
	const notFound = (n) =>
		fail(
			`GraphQL: Could not resolve to a PullRequest with the number of ${n}. (repository.pullRequest)`,
		);

	/** Values of `-f key=value` / `-F key=value` pairs. */
	function fields() {
		const out = {};
		for (let i = 0; i < args.length - 1; i++) {
			if (args[i] !== "-f" && args[i] !== "-F") continue;
			const [key, ...rest] = args[i + 1].split("=");
			out[key] = rest.join("=");
		}
		return out;
	}

	/**
	 * A PR's review comments as GitHub's REST API lists them, one per comment of
	 * its thread nodes (opener first, replies with `in_reply_to_id`), each
	 * merged with `restEdits[<comment node id>]`.
	 */
	function restComments(n, pr) {
		const out = [];
		const raw = pr.graphql?.reviewThreads ?? [];
		threadNodes(n, raw).forEach((t, i) => {
			if (allRemoved(raw[i])) return;
			const opener = t.first?.nodes?.[0] ?? t.comments?.nodes?.[0];
			if (!opener) return;
			const file = t.subjectType === "FILE";
			const anchor = {
				path: t.path,
				subject_type: file ? "file" : "line",
				line: t.line ?? null,
				original_line: t.originalLine ?? null,
				start_line: t.startLine ?? null,
				original_start_line: t.originalStartLine ?? null,
				side: file ? null : (t.diffSide ?? "RIGHT"),
				start_side: t.startDiffSide ?? null,
				original_commit_id: opener.originalCommit?.oid ?? null,
				// What `line` counts on: the head while GitHub places it, else
				// (outdated) the commit it was written on.
				commit_id:
					t.line == null
						? (opener.originalCommit?.oid ?? null)
						: (s.prs[n]?.view?.headRefOid ?? null),
			};
			const replies = (t.comments?.nodes ?? []).slice(1);
			const openerId = opener.databaseId ?? (i + 1) * 1000;
			[opener, ...replies].forEach((c, j) => {
				out.push({
					id: c.databaseId ?? openerId + j,
					node_id: c.id,
					...anchor,
					diff_hunk: opener.diffHunk ?? "",
					body: (j === 0 ? (t.first?.nodes?.[0]?.body ?? c.body) : c.body) ?? c.bodyText ?? "",
					user: {
						login: c.author?.login ?? "",
						type: c.author?.__typename === "Bot" ? "Bot" : "User",
						avatar_url: c.author?.avatarUrl ?? "",
					},
					created_at: c.createdAt,
					...(j ? { in_reply_to_id: openerId } : {}),
					...(s.restEdits?.[c.id] ?? {}),
				});
			});
		});
		return out;
	}

	// REST reply: `api -X POST repos/<o>/<r>/pulls/<n>/comments/<id>/replies
	// -H "Accept: …" -f body=…`, to the opening comment's REST id.
	const restReply =
		args[0] === "api" && args[1] === "-X" && args[2] === "POST"
			? /^repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/comments\/(\d+)\/replies$/.exec(args[3] ?? "")
			: null;
	const restComment =
		args[0] === "api" && args[1] === "-X" && (args[2] === "PATCH" || args[2] === "DELETE")
			? /^repos\/[^/]+\/[^/]+\/pulls\/comments\/(\d+)$/.exec(args[3] ?? "")
			: null;
	if (restComment) restComment.splice(1, 0, args[2]);
	// REST read of one review comment: `api repos/<o>/<r>/pulls/comments/<id> -H "Accept: …"`.
	const restGetComment =
		args[0] === "api" && args[1] !== "-X"
			? /^repos\/[^/]+\/[^/]+\/pulls\/comments\/(\d+)$/.exec(args[1] ?? "")
			: null;
	// REST new thread: `api -X POST repos/<o>/<r>/pulls/<n>/comments -H "Accept: …" --input -`.
	const restCreate =
		args[0] === "api" && args[1] === "-X" && args[2] === "POST"
			? /^repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/comments$/.exec(args[3] ?? "")
			: null;
	// REST compare, for its merge base, its smallest page (no files):
	// `api repos/<o>/<r>/compare/<base>...<head>?per_page=1&page=2 --jq .merge_base_commit.sha`.
	const restCompare =
		args[0] === "api" && args[1] !== "-X"
			? /^repos\/[^/]+\/[^/]+\/compare\/(.+)\.\.\.([0-9a-f]{7,64})\?per_page=1&page=2$/.exec(args[1] ?? "")
			: null;
	/**
	 * Runs git; its stdout. Async: the server's other calls go on meanwhile.
	 * A gh killed while it ran ends here, as a killed process would.
	 */
	async function git(a, cwd) {
		const { stdout } = await run("git", a, { cwd, env, encoding: "utf8" });
		// As sleep(): news of a kill that came meanwhile is taken in first.
		await new Promise((resolve) => setImmediate(resolve));
		if (io.killed?.()) exit(137);
		return stdout;
	}
	/** Runs git in the GitHub-side repository; its stdout. */
	const repoGit = (...a) => git(a, at(s.repoPath));
	/**
	 * GitHub's merge base of a base branch (PR `n`'s, or `base`) and
	 * `commit`: the scenario's (mergeBases, by commit), else git's in the
	 * repository.
	 */
	async function mergeBaseOf(n, commit, base) {
		const given = s.mergeBases?.[commit];
		if (given) return given;
		const branch = base ?? s.prs[n]?.view?.baseRefName ?? "main";
		// A commit (the PR's baseRefOid) or a branch.
		const ref = /^[0-9a-f]{40}$/.test(branch) ? branch : `refs/heads/${branch}`;
		return (await repoGit("merge-base", ref, commit)).trim();
	}
	/**
	 * PR `n`'s diff at `commit` as GitHub resolves a comment's lines against
	 * it (merge base...commit): the file at `path` (old and new names; null
	 * when the diff hasn't it) and its hunks' rows, with their old and new
	 * line numbers.
	 */
	/** PR `n`'s commits as GitHub lists them now: its base's merge base..head, oldest first. */
	async function prCommits(n, head = s.prs[n]?.view?.headRefOid) {
		if (!head) return [];
		const mb = await mergeBaseOf(n, head);
		return (await repoGit("rev-list", "--reverse", `${mb}..${head}`))
			.split("\n")
			.filter(Boolean);
	}
	async function diffAt(n, commit, path) {
		const mb = await mergeBaseOf(n, commit);
		const status = (await repoGit("-c", "core.quotePath=false", "diff", "-M", "--name-status", "-z", mb, commit)).split("\0");
		const files = [];
		for (let k = 0; k < status.length - 1; ) {
			const code = status[k] ?? "";
			if (code.startsWith("R") || code.startsWith("C")) {
				files.push({ old: status[k + 1], new: status[k + 2] });
				k += 3;
			} else {
				files.push({ old: status[k + 1], new: status[k + 1] });
				k += 2;
			}
		}
		const file = files.find((f) => f.new === path || f.old === path);
		if (!file) return { file: null, hunks: [] };
		const text = await repoGit("-c", "core.quotePath=false", "diff", "-M", "-U3", mb, commit, "--", ...new Set([file.old, file.new]));
		const hunks = [];
		let hunk = null;
		let oldNo = 0;
		let newNo = 0;
		for (const l of text.split("\n")) {
			const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
			if (h) {
				hunk = { header: l, rows: [] };
				hunks.push(hunk);
				oldNo = Number(h[1]);
				newNo = Number(h[2]);
				continue;
			}
			if (!hunk || l.startsWith("\\")) continue;
			if (l.startsWith("+")) hunk.rows.push({ text: l, old: null, new: newNo++ });
			else if (l.startsWith("-")) hunk.rows.push({ text: l, old: oldNo++, new: null });
			else if (l.startsWith(" ")) hunk.rows.push({ text: l, old: oldNo++, new: newNo++ });
		}
		return { file, hunks };
	}
	/**
	 * GitHub's diff hunk for a comment ending at `line` on `side`: the hunk's
	 * header and its rows down to that line; null when the diff hasn't it.
	 */
	function hunkTo(hunks, side, line) {
		for (const h of hunks) {
			const k = h.rows.findIndex((r) => (side === "LEFT" ? r.old : r.new) === line);
			if (k >= 0) return [h.header, ...h.rows.slice(0, k + 1).map((r) => r.text)].join("\n");
		}
		return null;
	}
	/** Tags GitHub's markdown leaves void (nothing to close). */
	const VOID_TAGS = new Set(["br", "hr", "img", "source", "wbr"]);
	/**
	 * A body as GitHub's plain text and HTML have it: an HTML comment at its
	 * end dropped and, like GitHub's markdown, outside code (fences and
	 * backtick spans) a backslash escape gives its character, a tag GitHub
	 * keeps (GITHUB_KEPT_TAGS) stays a tag in the HTML (closed at the end
	 * if left open, as GitHub's parser does), and any other tag
	 * (`<String>` in `List<String>`) is dropped. A sketch, not CommonMark.
	 */
	function render(body) {
		const source = body.replace(/\s*<!--(?:(?!-->)[^])*-->\s*$/, "");
		let text = "";
		let html = "";
		const open = [];
		const literal = (t) => {
			text += t;
			html += escapeHtml(t);
		};
		let fence = false;
		source.split("\n").forEach((line, n) => {
			if (n > 0) literal("\n");
			if (/^\s*(```|~~~)/.test(line)) fence = !fence;
			if (fence || /^\s*(```|~~~)/.test(line)) return literal(line);
			line.split(/(`+[^`]*`+)/).forEach((part, k) => {
				if (k % 2) return literal(part);
				const inline =
					/\\([!-/:-@[-`{-~])|<(\/?)([A-Za-z][A-Za-z0-9-]*)(?:\s[^<>]*)?\/?>/g;
				let from = 0;
				for (const m of part.matchAll(inline)) {
					literal(part.slice(from, m.index));
					from = m.index + m[0].length;
					if (m[1] !== undefined) {
						literal(m[1]);
						continue;
					}
					const name = m[3].toLowerCase();
					if (!GITHUB_KEPT_TAGS.has(name)) continue;
					html += m[0];
					if (VOID_TAGS.has(name)) continue;
					if (m[2]) {
						const at = open.lastIndexOf(name);
						if (at >= 0) open.splice(at, 1);
					} else open.push(name);
				}
				literal(part.slice(from));
			});
		});
		html += open.reverse().map((name) => `</${name}>`).join("");
		return { text, html };
	}
	/** A body as GitHub's plain text has it (render). */
	const rendered = (body) => render(body).text;
	/** A comment's bodyHTML as GitHub renders it (render). */
	const renderedHtml = (body) => `<p dir="auto">${render(body).html}</p>`;
	/** The Home node of PR `n` of `owner/repo` (any case), if the scenario has one. */
	const homeNodeOf = (owner, repo, n) => {
		const key = Object.keys(s.repos ?? {}).find((k) => k.toLowerCase() === `${owner}/${repo}`.toLowerCase());
		return key ? s.repos[key].prs.find((p) => p.number === Number(n)) : undefined;
	};
	/** Who a Home node's or a review PR's request names: a login, or `org/slug`. */
	const requestKey = (r) =>
		r.__typename === "Team" ? `${r.organization?.login ?? s.nameWithOwner?.split("/")[0] ?? ""}/${r.slug}` : (r.login ?? "");
	/** Drops `who` (logins or `org/slug`, any case) from PR `n`'s pending requests. */
	function dropRequests(owner, repo, n, who) {
		const gone = (r) => who.some((w) => w.toLowerCase() === requestKey(r).toLowerCase());
		const node = homeNodeOf(owner, repo, n);
		if (node) node.reviewRequests.nodes = node.reviewRequests.nodes.filter((x) => !gone(x.requestedReviewer));
		const view = s.prs[n]?.view;
		if (view?.reviewRequests) view.reviewRequests = view.reviewRequests.filter((r) => !gone(r));
	}
	/**
	 * A comment by the gh login (a review, a reply, a new thread) drops
	 * their pending review request (GitHub behaviour 1 in the attention
	 * set's spec): at once, or, with `dropRequestOnComment`, after that many
	 * more reads of REST `pulls/<n>` (GitHub's delay).
	 */
	function commentDropsRequest(owner, repo, n) {
		if (typeof s.dropRequestOnComment === "number") {
			s.requestDrops = [
				...(s.requestDrops ?? []),
				{ number: Number(n), login: s.user.login, reads: s.dropRequestOnComment },
			];
		} else {
			dropRequests(owner, repo, n, [s.user.login]);
		}
	}
	// GitHub unavailable (a 5xx) or unreachable (the network), as gh fails then.
	if (s.unavailable && !s.loggedOut) {
		const cmd = `${args[0]} ${args[1]}`;
		const u = s.unavailable;
		const status = u.status ?? 504;
		// "windows": a reset as Go prints it there (Winsock's text after wsarecv).
		const reset = (verb, url) =>
			`${verb} "${url}": read tcp 192.0.2.10:50123->192.0.2.1:443: wsarecv: An existing connection was forcibly closed by the remote host.`;
		const cause =
			u.network === "windows"
				? reset("Post", "https://api.github.com/graphql")
				: u.network
					? "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com"
					: `HTTP ${status}: ${status} ${HTTP_MESSAGES[status] ?? "Server Error"} (https://api.github.com/graphql)`;
		if (cmd === "auth status" && (!u.match || args.join(" ").includes(u.match))) {
			// gh asks GitHub for the token's scopes: a 5xx reads as an invalid
			// token, a network timeout as one (status.go).
			// A reset isn't a timeout to gh: it reads as an invalid token, as a 5xx does.
			if (u.network === "windows") {
				fail(
					`github.com\n  X Failed to log in to github.com account ${s.user.login} (keyring)\n  - Active account: true\n  - The token in keyring is invalid.\n  - To re-authenticate, run: gh auth login -h github.com\n  - To forget about this account, run: gh auth logout -h github.com -u ${s.user.login}\n  - Error: ${reset("Get", "https://api.github.com/")}`,
				);
			}
			fail(
				u.network
					? `github.com\n  X Timeout trying to log in to github.com account ${s.user.login} (keyring)\n  - Active account: true\n  - Error: dial tcp: i/o timeout`
					: `github.com\n  X Failed to log in to github.com account ${s.user.login} (keyring)\n  - Active account: true\n  - The token in keyring is invalid.\n  - To re-authenticate, run: gh auth login -h github.com\n  - To forget about this account, run: gh auth logout -h github.com -u ${s.user.login}\n  - Error: ${cause.replace(/\n.*/s, "")}`,
			);
		}
		if (cmd !== "auth token" && (!u.match || args.join(" ").includes(u.match))) {
			const times = u.times ?? 1;
			if (times !== "always") {
				if (times > 1) s.unavailable = { ...u, times: times - 1 };
				else delete s.unavailable;
				save();
			}
			if (u.network) fail(cause);
			// `gh api` prints its own line for a non-JSON body.
			fail(cmd.startsWith("api") ? `gh: HTTP ${status}` : cause);
		}
	}
	if (restCreate && !s.loggedOut) {
		const [, owner, repo, n] = restCreate;
		if (args.slice(4).join(" ") !== "-H Accept: application/vnd.github.full+json --input -") {
			unsupported();
		}
		const req = JSON.parse(stdin());
		const pr = s.prs[n];
		if (!pr) httpFail(404, "Not Found");
		const f = failNextFor("comment");
		if (f && !f.afterWrite) failAs(f);
		await delay("comment", s.commentDelayMs);
		if (!req.body?.trim()) httpFail(422, "Validation Failed", ["Body can't be blank"]);
		const pending = (pr.graphql?.reviews ?? []).some(
			(r) =>
				r.state === "PENDING" &&
				r.author?.login?.toLowerCase() === s.user.login.toLowerCase(),
		);
		if (pending) {
			httpFail(422, "Unprocessable Entity", [
				"user_id can only have one pending review per pull request",
			]);
		}
		// GitHub's own behaviour (probed on a scratch repo, CAR-233): a
		// commit_id that is no longer one of the PR's commits (a head a
		// force-push dropped) isn't refused: the comment goes on the PR's
		// head instead, at the same line numbers, silently.
		// The head as it is now: a test may move it (a force-push) while
		// this post is held; kept in what this write saves.
		const head =
			JSON.parse(readFileSync(scenarioPath, "utf8")).prs?.[n]?.view?.headRefOid ??
			pr.view?.headRefOid;
		if (head && pr.view) pr.view.headRefOid = head;
		if (head && req.commit_id !== head) {
			// A scenario whose merge base git can't range from (a made-up
			// one) lists no commits: nothing is moved then.
			const commits = await prCommits(n, head).catch(() => null);
			if (commits && !commits.includes(req.commit_id)) req.commit_id = head;
		}
		const file = req.subject_type === "file";
		const unresolved = (field) =>
			httpFail(422, "Unprocessable Entity", [`pull_request_review_thread.${field} could not be resolved`]);
		let diff;
		try {
			diff = await diffAt(n, req.commit_id, req.path);
		} catch (error) {
			if (error instanceof FakeGhExit) throw error;
			httpFail(422, "Unprocessable Entity", ["commit_id is not part of the pull request"]);
		}
		if (!diff.file) unresolved("path");
		const side = file ? null : (req.side ?? "RIGHT");
		const startSide = req.start_line ? (req.start_side ?? side) : null;
		let diffHunk = "";
		if (!file) {
			const inDiff = (sd, l) =>
				diff.hunks.some((h) => h.rows.some((r) => (sd === "LEFT" ? r.old : r.new) === l));
			if (!inDiff(side, req.line)) unresolved("line");
			if (req.start_line && !inDiff(startSide, req.start_line)) unresolved("start_line");
			diffHunk = hunkTo(diff.hunks, side, req.line) ?? "";
		}
		// GitHub's quirk (gallery #2): a range starting on LEFT on a context
		// line reads back from GraphQL with startLine its NEW number
		// (originalStartLine keeps the old one).
		const startRow =
			startSide === "LEFT"
				? diff.hunks.flatMap((h) => h.rows).find((r) => r.old === req.start_line)
				: undefined;
		const shownStart = startRow?.new ?? req.start_line ?? null;
		const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
		const author = {
			login: s.user.login,
			__typename: "User",
			...(s.user.avatarUrl ? { avatarUrl: s.user.avatarUrl } : {}),
		};
		const times = { createdAt: now, publishedAt: now, state: "SUBMITTED" };
		const html = renderedHtml(req.body);
		const text = { body: req.body, bodyText: rendered(req.body), bodyHTML: html };
		const opener = { author, ...times, ...text, diffHunk, originalCommit: { oid: req.commit_id } };
		const thread = {
			isResolved: false,
			isOutdated: false,
			path: req.path,
			subjectType: file ? "FILE" : "LINE",
			// GitHub's: a file thread on line 1 (RIGHT); a single line's
			// startLine is the line, with no start side or original start.
			line: file ? 1 : req.line,
			originalLine: file ? 1 : req.line,
			startLine: file ? null : (shownStart ?? req.line),
			originalStartLine: req.start_line ?? null,
			diffSide: side ?? "RIGHT",
			startDiffSide: startSide,
			first: { nodes: [opener] },
			latest: { nodes: [{ author, ...times }] },
			comments: { totalCount: 1, nodes: [{ author, ...times, ...text }] },
			...(s.threadUnlisted ? { unlisted: true } : {}),
		};
		pr.graphql ??= {};
		pr.graphql.reviewThreads ??= [];
		pr.graphql.reviewThreads.push(thread);
		commentDropsRequest(owner, repo, n);
		save();
		const i = pr.graphql.reviewThreads.length - 1;
		if (f) failAs(f);
		print({
			id: restId(i, 0),
			node_id: `C${n}-${i}`,
			path: req.path,
			commit_id: req.commit_id,
			original_commit_id: req.commit_id,
			subject_type: file ? "file" : "line",
			line: thread.line,
			original_line: thread.originalLine,
			side: side ?? "RIGHT",
			start_line: req.start_line ?? null,
			original_start_line: thread.originalStartLine,
			start_side: startSide,
			diff_hunk: diffHunk,
			body: req.body,
			body_text: text.bodyText,
			body_html: html,
			user: { login: s.user.login, type: "User", avatar_url: s.user.avatarUrl ?? "" },
			created_at: now,
			updated_at: now,
		});
	}
	if (restCompare && !s.loggedOut) {
		if (args.slice(2).join(" ") !== "--jq .merge_base_commit.sha") unsupported();
		await delay("compare", s.compareDelayMs);
		const [, base, head] = restCompare;
		let mb;
		try {
			mb = await mergeBaseOf(null, head, decodeURIComponent(base));
		} catch (error) {
			if (error instanceof FakeGhExit) throw error;
			httpFail(404, "Not Found");
		}
		writeOut(`${mb}\n`);
		exit(0);
	}
	// Review requests (hand-offs, src/server/attention/handoff.ts): REST
	// `api repos/<o>/<r>/pulls/<n>` (author and pending requests), and
	// `api -X POST|DELETE repos/<o>/<r>/pulls/<n>/requested_reviewers --input -`
	// (`{reviewers, team_reviewers}`), which change the PR's requests on its
	// Home node (`repos`) and its review PR (`prs`) alike, add the request
	// events (the viewer the actor) to the Home node's timeline, and are
	// logged in `requestWrites`. A review (the verdict's REST post) drops
	// its author's request, as GitHub does.
	/**
	 * The review PRs (`prs`) as Home's details query reads a PR, for a repo
	 * Home has no nodes of (`repos`): on GitHub every PR answers it. From
	 * the review PR's view (author, state, draft, requests; its URL names
	 * its repo, else `nameWithOwner`), its reviews
	 * and the request events hand-offs wrote (`graphql.attentionRequests`).
	 */
	function reviewPrsAsHome(owner, name) {
		const want = `${owner}/${name}`.toLowerCase();
		// A PR's repo: the one its URL names, else the scenario's.
		const repoOf = (pr) =>
			(/github\.com\/([^/]+\/[^/]+)\/pull\//.exec(pr.view?.url ?? "")?.[1] ?? s.nameWithOwner ?? "").toLowerCase();
		const mine = Object.entries(s.prs ?? {}).filter(([, pr]) => repoOf(pr) === want);
		if (mine.length === 0) return undefined;
		const prs = mine.map(([n, pr]) => {
			const v = pr.view ?? {};
			const reviews = (pr.graphql?.reviews ?? []).filter((r) => r.state !== "PENDING");
			const latest = new Map();
			for (const r of reviews) latest.set(r.author?.login?.toLowerCase(), r);
			const requested = (v.reviewRequests ?? []).map(({ asCodeOwner, ...r }) =>
				r.__typename === "Team" ? { ...r, organization: { login: owner } } : r,
			);
			const state = typeof v.state === "string" ? v.state : "OPEN";
			return {
				number: Number(n),
				title: v.title ?? `PR ${n}`,
				url: v.url ?? `https://github.com/${owner}/${name}/pull/${n}`,
				isDraft: v.isDraft === true,
				state,
				updatedAt: v.updatedAt ?? "2026-01-01T00:00:00Z",
				closedAt: state === "OPEN" ? null : (v.closedAt ?? v.updatedAt ?? null),
				mergedAt: state === "MERGED" ? (v.mergedAt ?? v.updatedAt ?? null) : null,
				headRefOid: v.headRefOid ?? "",
				author: v.author?.login ? { login: v.author.login, avatarUrl: "" } : null,
				reviewDecision: v.reviewDecision ?? null,
				reviewRequests: { nodes: requested.map((r) => ({ requestedReviewer: r })) },
				latestReviews: {
					nodes: [...latest.values()].map((r) => ({
						author: { __typename: r.author?.__typename ?? "User", login: r.author?.login ?? "", avatarUrl: "" },
						state: r.state,
						submittedAt: r.submittedAt,
					})),
				},
				reviewThreads: { totalCount: 0, nodes: [] },
				commits: { nodes: [] },
				timelineItems: { nodes: [] },
				attentionRequests: { nodes: (pr.graphql?.attentionRequests ?? []).slice(-50) },
				attentionReviews: {
					nodes: reviews.slice(-50).map((r) => ({
						__typename: "PullRequestReview",
						submittedAt: r.submittedAt,
						state: r.state,
						body: r.body ?? "",
						author: { __typename: r.author?.__typename ?? "User", login: r.author?.login ?? "" },
					})),
				},
			};
		});
		return { prs };
	}
	const restPullRead =
		args[0] === "api" && args.length === 2 ? /^repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(args[1] ?? "") : null;
	if (restPullRead && !s.loggedOut) {
		const [, owner, repo, n] = restPullRead;
		const node = homeNodeOf(owner, repo, n);
		const view = s.prs[n]?.view;
		if (!node && !view) httpFail(404, "Not Found");
		const f = failNextFor("pull");
		if (f) failAs(f);
		await delay("pull", 0);
		// GitHub drops a reviewer's request seconds after their comment:
		// `dropRequestOnComment` reads still list them, the next one doesn't.
		const due = (s.requestDrops ?? []).filter((d) => d.number === Number(n));
		if (due.length > 0) {
			const dropped = due.filter((d) => d.reads <= 0);
			for (const d of dropped) dropRequests(owner, repo, n, [d.login]);
			for (const d of due) d.reads -= 1;
			s.requestDrops = (s.requestDrops ?? []).filter((d) => !dropped.includes(d));
			save();
		}
		const requests = node
			? node.reviewRequests.nodes.map((x) => x.requestedReviewer)
			: (view.reviewRequests ?? []).map(({ asCodeOwner, ...r }) => r);
		const state = node?.state ?? view?.state ?? "OPEN";
		print({
			number: Number(n),
			state: state === "OPEN" ? "open" : "closed",
			user: { login: node?.author?.login ?? view?.author?.login ?? "" },
			requested_reviewers: requests.filter((r) => r.__typename !== "Team").map((r) => ({ login: r.login })),
			requested_teams: requests
				.filter((r) => r.__typename === "Team")
				.map((r) => ({ slug: r.slug, name: r.name ?? r.slug })),
		});
	}
	const restRequested =
		args[0] === "api" && args[1] === "-X" && (args[2] === "POST" || args[2] === "DELETE")
			? /^repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/requested_reviewers$/.exec(args[3] ?? "")
			: null;
	if (restRequested && !s.loggedOut) {
		const [, owner, repo, n] = restRequested;
		const method = args[2];
		if (args.slice(4).join(" ") !== "--input -") unsupported();
		const req = JSON.parse(stdin());
		const node = homeNodeOf(owner, repo, n);
		const view = s.prs[n]?.view;
		if (!node && !view) httpFail(404, "Not Found");
		const users = Array.isArray(req.reviewers) ? req.reviewers : [];
		const slugs = Array.isArray(req.team_reviewers) ? req.team_reviewers : [];
		s.requestWrites = [...(s.requestWrites ?? []), { method, number: Number(n), reviewers: users, team_reviewers: slugs }];
		// `method`: only a POST (a request) or a DELETE (a withdrawal) fails.
		const f =
			!s.failNext?.method || s.failNext.method === method ? failNextFor("requested_reviewers") : undefined;
		if (f && !f.afterWrite) {
			save();
			failAs(f);
		}
		await delay("requested_reviewers", 0);
		const author = node?.author?.login ?? view?.author?.login ?? "";
		if (method === "POST" && users.some((u) => u.toLowerCase() === author.toLowerCase())) {
			// GitHub's text (a PR's author can't review it).
			save();
			httpFail(422, "Unprocessable Entity", ["Review cannot be requested from pull request author."]);
		}
		const teams = slugs.map((slug) => `${owner}/${slug}`);
		const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
		const reviewerNode = (who) => {
			const team = who.includes("/");
			const [org, slug] = who.split("/");
			return team
				? { __typename: "Team", slug, organization: { login: org }, avatarUrl: `https://avatars.example/${who}` }
				: { __typename: "User", login: who, avatarUrl: `https://avatars.example/${who}` };
		};
		const all = [...users, ...teams];
		const pending = new Set(
			(node ? node.reviewRequests.nodes.map((x) => requestKey(x.requestedReviewer)) : (view.reviewRequests ?? []).map(requestKey)).map(
				(k) => k.toLowerCase(),
			),
		);
		// GitHub records an event only for a change: none for re-requesting
		// one pending, or withdrawing one not asked (checked on carbonless-scratch).
		const changed = all.filter((who) => pending.has(who.toLowerCase()) === (method === "DELETE"));
		if (method === "DELETE") {
			dropRequests(owner, repo, n, all);
		} else {
			for (const who of changed) {
				if (node) node.reviewRequests.nodes.push({ requestedReviewer: reviewerNode(who) });
				if (view) {
					const r = reviewerNode(who);
					delete r.avatarUrl;
					if (r.__typename === "Team") r.name = r.slug;
					view.reviewRequests = [...(view.reviewRequests ?? []), r];
				}
			}
		}
		const events = changed.map((who) => ({
			__typename: method === "DELETE" ? "ReviewRequestRemovedEvent" : "ReviewRequestedEvent",
			createdAt: now,
			actor: { __typename: "User", login: s.user.login },
			requestedReviewer: reviewerNode(who),
		}));
		if (!node && s.prs[n]) {
			// Read back by reviewPrsAsHome.
			s.prs[n].graphql ??= {};
			s.prs[n].graphql.attentionRequests = [...(s.prs[n].graphql.attentionRequests ?? []), ...events];
		}
		if (node) {
			node.attentionRequests.nodes.push(...events);
			node.updatedAt = now;
		}
		save();
		if (f) failAs(f);
		print({ number: Number(n) });
	}
	// A verdict: `api -X POST repos/<o>/<r>/pulls/<n>/reviews --input -`
	// (GitHub's REST review, submitted at once), and the REST list of a PR's
	// reviews: `api repos/<o>/<r>/pulls/<n>/reviews --paginate --slurp`.
	const restReviewPost =
		args[0] === "api" && args[1] === "-X" && args[2] === "POST"
			? /^repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/reviews$/.exec(args[3] ?? "")
			: null;
	const restReviews =
		args[0] === "api" && args[1] !== "-X"
			? /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/reviews$/.exec(args[1] ?? "")
			: null;
	/** A review node as GraphQL lists it: with its `url` (REST's html_url) unless it has one. */
	const withUrl = (n, r, i) =>
		r.state === "PENDING" || r.url ? r : { ...r, url: restReview(n, r, i).html_url };
	/** A review node as REST shows it (`PRR_<pr>_<index>` unless it has an id). */
	const restReview = (n, r, i) => ({
		id: r.databaseId ?? 9000 + i,
		node_id: r.id ?? `PRR_${n}_${i}`,
		user: { login: r.author?.login ?? "", avatar_url: r.author?.avatarUrl ?? "" },
		body: r.body ?? "",
		state: r.state,
		...(r.state === "PENDING" ? {} : { submitted_at: r.submittedAt ?? null }),
		commit_id: r.commit?.oid ?? null,
		html_url: `https://github.com/${s.nameWithOwner ?? "acme/widget"}/pull/${n}#pullrequestreview-${r.databaseId ?? 9000 + i}`,
	});
	/**
	 * What the standing opinions (each reviewer's latest opinionated review)
	 * say together: "changes" if anyone requests changes, else "approved" if
	 * anyone approves, else "none".
	 */
	function standingSay(pr) {
		const latest = new Map();
		for (const r of pr.graphql?.reviews ?? []) {
			if (!["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state)) continue;
			latest.set(r.author?.login?.toLowerCase(), r.state);
		}
		const states = [...latest.values()];
		if (states.includes("CHANGES_REQUESTED")) return "changes";
		return states.includes("APPROVED") ? "approved" : "none";
	}
	/**
	 * GitHub's reviewDecision after a review write that changed what the
	 * standing opinions say (`before`, standingSay's): CHANGES_REQUESTED
	 * once someone asks; when the last such opinion goes (dismissed,
	 * replaced), what it was before (default REVIEW_REQUIRED); APPROVED
	 * becomes REVIEW_REQUIRED when the last approval goes. A decision these
	 * can't derive (APPROVED once enough approve: the count is the rule's)
	 * stays the scenario's.
	 */
	function decide(pr, before) {
		const after = standingSay(pr);
		if (after === before) return;
		pr.view ??= {};
		if (after === "changes") {
			pr.decisionBefore = pr.view.reviewDecision ?? null;
			pr.view.reviewDecision = "CHANGES_REQUESTED";
		} else if (pr.view.reviewDecision === "CHANGES_REQUESTED") {
			pr.view.reviewDecision =
				pr.decisionBefore === undefined ? "REVIEW_REQUIRED" : pr.decisionBefore;
			delete pr.decisionBefore;
		}
		if (after === "none" && pr.view.reviewDecision === "APPROVED") {
			pr.view.reviewDecision = "REVIEW_REQUIRED";
		}
	}
	if (restReviewPost && !s.loggedOut) {
		const [, owner, repo, n] = restReviewPost;
		if (args.slice(4).join(" ") !== "--input -") unsupported();
		const req = JSON.parse(stdin());
		const pr = s.prs[n];
		if (!pr) httpFail(404, "Not Found");
		const f = failNextFor("verdict");
		if (f && !f.afterWrite) failAs(f);
		await delay("verdict", 0);
		const states = { APPROVE: "APPROVED", COMMENT: "COMMENTED", REQUEST_CHANGES: "CHANGES_REQUESTED" };
		if (!states[req.event]) httpFail(422, "Unprocessable Entity", ["Review event is not included in the list"]);
		if (req.comments) unsupported();
		const viewer = s.user.login.toLowerCase();
		const reviews = pr.graphql?.reviews ?? [];
		if (reviews.some((r) => r.state === "PENDING" && r.author?.login?.toLowerCase() === viewer)) {
			// Checked on carbonless-scratch (2026-10-31).
			httpFail(422, "Unprocessable Entity", ["User can only have one pending review per pull request"]);
		}
		if (pr.view?.author?.login?.toLowerCase() === viewer && req.event !== "COMMENT") {
			// GitHub's exact texts (carbonless-scratch, 2026-11-01).
			httpFail(422, "Unprocessable Entity", [
				req.event === "APPROVE"
					? "Review Can not approve your own pull request"
					: "Review Can not request changes on your own pull request",
			]);
		}
		if (req.event !== "APPROVE" && !req.body?.trim()) {
			httpFail(422, "Unprocessable Entity", ["Review Body is required"]);
		}
		const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
		const i = reviews.length;
		const review = {
			id: `PRR_${n}_${i}`,
			databaseId: 9000 + i,
			author: {
				login: s.user.login,
				__typename: "User",
				...(s.user.avatarUrl ? { avatarUrl: s.user.avatarUrl } : {}),
			},
			state: states[req.event],
			submittedAt: now,
			body: req.body ?? "",
			commit: { oid: req.commit_id },
		};
		pr.graphql ??= {};
		const before = standingSay(pr);
		pr.graphql.reviews = [...reviews, review];
		decide(pr, before);
		pr.graphql.timelineItems = [
			...(pr.graphql.timelineItems ?? []),
			{
				__typename: "PullRequestReview",
				author: { login: s.user.login, __typename: "User", avatarUrl: s.user.avatarUrl ?? "" },
				state: review.state,
				submittedAt: now,
				bodyText: rendered(review.body),
				url: restReview(n, review, i).html_url,
				comments: { totalCount: 0, nodes: [] },
			},
		];
		// A review drops its author's request (GitHub behaviour 1 in the
		// attention set's spec), and shows on the PR's Home node.
		commentDropsRequest(owner, repo, n);
		const node = homeNodeOf(owner, repo, n);
		if (node) {
			node.attentionReviews.nodes.push({
				__typename: "PullRequestReview",
				submittedAt: now,
				state: review.state,
				body: review.body,
				author: { __typename: "User", login: s.user.login },
			});
			const mine = (x) => x.author?.login?.toLowerCase() === s.user.login.toLowerCase();
			const latest = node.latestReviews.nodes.filter((x) => !mine(x));
			const prev = node.latestReviews.nodes.find(mine);
			// latestReviews keeps an opinion over a later comment, as GitHub's does.
			const keep = prev && review.state === "COMMENTED" && prev.state !== "COMMENTED";
			node.latestReviews.nodes = [
				...latest,
				keep
					? prev
					: {
							author: { __typename: "User", login: s.user.login, avatarUrl: `https://avatars.example/${s.user.login}` },
							state: review.state,
							submittedAt: now,
						},
			];
			node.updatedAt = now;
		}
		save();
		if (f) failAs(f);
		print(restReview(n, review, i));
	}
	if (restReviews && !s.loggedOut) {
		if (args.slice(2).join(" ") !== "--paginate --slurp") unsupported();
		const pr = s.prs[restReviews[1]];
		if (!pr) httpFail(404, "Not Found");
		const f = failNextFor("reviews");
		if (f) failAs(f);
		const all = (pr.graphql?.reviews ?? []).map((r, i) => restReview(restReviews[1], r, i));
		const size = s.pageSize ?? 30;
		const pages = [];
		for (let i = 0; i < all.length; i += size) pages.push(all.slice(i, i + size));
		print(pages.length ? pages : [[]]);
	}
	// A dismissal: `api -X PUT repos/<o>/<r>/pulls/<n>/reviews/<id>/dismissals
	// --input -` (by REST id), GitHub's texts as checked on carbonless-scratch
	// (2026-11-01). Any review by its id becomes DISMISSED, whoever wrote it
	// (as GitHub lets a repo admin); only an approval or a change request.
	const restDismiss =
		args[0] === "api" && args[1] === "-X" && args[2] === "PUT"
			? /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/reviews\/(\d+)\/dismissals$/.exec(args[3] ?? "")
			: null;
	if (restDismiss && !s.loggedOut) {
		const [, n, id] = restDismiss;
		if (args.slice(4).join(" ") !== "--input -") unsupported();
		const req = JSON.parse(stdin());
		const pr = s.prs[n];
		if (!pr) httpFail(404, "Not Found");
		const f = failNextFor("dismiss");
		if (f && !f.afterWrite) failAs(f);
		await delay("dismiss", 0);
		if (typeof req.message !== "string" || !req.message) {
			httpFail(422, 'Invalid request.\n\n"message" wasn\'t supplied.');
		}
		const reviews = pr.graphql?.reviews ?? [];
		const i = reviews.findIndex((r, k) => (r.databaseId ?? 9000 + k) === Number(id));
		if (i < 0) httpFail(404, "Not Found");
		const review = reviews[i];
		if (review.state !== "APPROVED" && review.state !== "CHANGES_REQUESTED") {
			httpFail(422, "Validation Failed", [
				`Can not dismiss a ${review.state.toLowerCase()} pull request review`,
			]);
		}
		const before = standingSay(pr);
		review.state = "DISMISSED";
		decide(pr, before);
		save();
		if (f) failAs(f);
		print(restReview(n, review, i));
	}
	// The base branch's rule (verdict.ts ruleOf): `api repos/<o>/<r>/branches/<b>`,
	// `…/branches/<b>/protection` and `api repos/<o>/<r>/rules/branches/<b>
	// --paginate --slurp`, from the rule of the PR whose base it is (`rule`).
	const ruleRead = (() => {
		if (args[0] !== "api" || args[1] === "-X") return null;
		const path = args[1] ?? "";
		const protection = /^repos\/[^/]+\/[^/]+\/branches\/(.+)\/protection$/.exec(path);
		if (protection) return { read: "protection", branch: protection[1] };
		const rules = /^repos\/[^/]+\/[^/]+\/rules\/branches\/(.+)$/.exec(path);
		if (rules) return { read: "rules", branch: rules[1] };
		const branch = /^repos\/[^/]+\/[^/]+\/branches\/(.+)$/.exec(path);
		if (branch) return { read: "branch", branch: branch[1] };
		return null;
	})();
	if (ruleRead && !s.loggedOut) {
		const { read } = ruleRead;
		const branch = ruleRead.branch.split("/").map(decodeURIComponent).join("/");
		if (args.slice(2).join(" ") !== (read === "rules" ? "--paginate --slurp" : "")) unsupported();
		if (s.ruleFail?.read === read) {
			if (s.ruleFail.malformed) {
				writeOut("{not json\n");
				exit(0);
			}
			const status = s.ruleFail.status ?? 500;
			httpFail(status, HTTP_MESSAGES[status] ?? "Error");
		}
		const pr = Object.values(s.prs).find((p) => (p.view?.baseRefName ?? "main") === branch);
		// No PR on it: an unprotected branch. A PR's without a rule: protected,
		// its rule hidden (no admin access: 404 Not Found, an empty rules list).
		const none = { approvals: 0, codeOwners: false, strict: false };
		const rule = pr ? pr.rule : none;
		const any = rule && (rule.approvals > 0 || rule.codeOwners || rule.strict);
		if (read === "branch") print({ name: branch, protected: rule ? Boolean(any) : true });
		if (read === "protection") {
			if (!rule) httpFail(404, "Not Found");
			// An admin's answer for a branch without classic protection.
			if (!rule.classic || !any) httpFail(404, "Branch not protected");
			print({
				required_pull_request_reviews: {
					required_approving_review_count: rule.approvals,
					require_code_owner_reviews: rule.codeOwners,
				},
				required_status_checks: { strict: rule.strict, contexts: [] },
			});
		}
		const list = [];
		if (rule && !rule.classic && (rule.approvals > 0 || rule.codeOwners)) {
			list.push({
				type: "pull_request",
				parameters: {
					required_approving_review_count: rule.approvals,
					require_code_owner_review: rule.codeOwners,
				},
				ruleset_source_type: "Repository",
				ruleset_id: 1,
			});
		}
		if (rule && !rule.classic && rule.strict) {
			list.push({
				type: "required_status_checks",
				parameters: { strict_required_status_checks_policy: true, required_status_checks: [] },
				ruleset_source_type: "Repository",
				ruleset_id: 1,
			});
		}
		print([list]);
	}
	// GitHub's user-attachments (CAR-623): the repository's id, an upload as
	// `gh api <uploads url> -i --method POST -H … --input <file>` sends it,
	// and `gh api <asset url> -i` for its bytes. Assets are the scenario's
	// (`assets`, id → base64). failNext "asset-upload" / "asset-download"
	// fails one (with its Retry-After), hold the same names holds one.
	const assetAnswer = (status, text, type, body, head = []) => {
		const lines = [`HTTP/2.0 ${status} ${text}`, `Content-Type: ${type}`, ...head];
		writeOut(Buffer.concat([Buffer.from(`${lines.join("\r\n")}\r\n\r\n`), body]));
		if (status >= 300) fail(`gh: ${text} (HTTP ${status})`);
		exit(0);
	};
	const assetFail = (status, message = HTTP_MESSAGES[status] ?? "Error", head = []) =>
		assetAnswer(status, HTTP_MESSAGES[status] ?? "Error", "application/json", Buffer.from(JSON.stringify({ message, status: String(status) })), head);
	const assetFailNext = (op) => {
		const f = failNextFor(op);
		if (f) assetFail(f.status ?? 502, f.message, f.retryAfter ? [`Retry-After: ${f.retryAfter}`] : []);
	};
	// `api repos/<o>/<r> -i`: the repository, for its id.
	const repo = args[0] === "api" && /^repos\/[^/]+\/[^/]+$/.test(args[1] ?? "") && args[2] === "-i" && args.length === 3;
	if (repo && !s.loggedOut) {
		assetFailNext("repo-id");
		await delay("repo-id", 0);
		assetAnswer(200, "OK", "application/json; charset=utf-8", Buffer.from(`${JSON.stringify({ id: REPO_ID })}\n`));
	}
	const upload = args[0] === "api" && /^https:\/\/uploads\.github\.com\/user-attachments\/assets\?(.*)$/.exec(args[1] ?? "");
	if (upload && !s.loggedOut) {
		if (args.slice(2, -1).join(" ") !== "-i --method POST -H Content-Type: application/octet-stream -H Accept: application/vnd.github+json --input") {
			unsupported();
		}
		const query = new URLSearchParams(upload[1]);
		const name = query.get("name");
		const contentType = query.get("content_type");
		if (!name || !contentType || query.get("repository_id") !== String(REPO_ID) || query.size !== 3) unsupported();
		const bytes = readFileSync(at(args.at(-1)));
		assetFailNext("asset-upload");
		await delay("asset-upload", 0);
		// Held meanwhile: the assets as they are once it goes.
		const now = JSON.parse(readFileSync(scenarioPath, "utf8"));
		s.assets = now.assets ?? {};
		s.uploads = now.uploads ?? [];
		const id = `00000000-0000-4000-8000-${String(s.uploads.length + 1).padStart(12, "0")}`;
		s.assets[id] = bytes.toString("base64");
		s.uploads.push({ id, name, contentType });
		save();
		assetAnswer(201, "Created", "application/json; charset=utf-8", Buffer.from(`${JSON.stringify({ url: `https://github.com/user-attachments/assets/${id}` })}\n`));
	}
	const download = args[0] === "api" && /^https:\/\/github\.com\/user-attachments\/assets\/([0-9a-f-]{36})$/.exec(args[1] ?? "");
	if (download && !s.loggedOut) {
		if (args.slice(2).join(" ") !== "-i") unsupported();
		// One that always answers so (`failAssets`, id → status).
		const broken = s.failAssets?.[download[1]];
		if (broken) assetFail(broken, undefined, s.failAssetsRetryAfter ? [`Retry-After: ${s.failAssetsRetryAfter}`] : []);
		assetFailNext("asset-download");
		await delay("asset-download", 0);
		const held = (s.assets ?? {})[download[1]] ?? JSON.parse(readFileSync(scenarioPath, "utf8")).assets?.[download[1]];
		if (held === undefined) assetFail(404);
		assetAnswer(200, "OK", "application/octet-stream", Buffer.from(held, "base64"));
	}

	// A PR artifact's write (CAR-613), answered below.
	const restArtifactPut =
		args[0] === "api" && args[1] === "-X" && args[2] === "PUT"
			? /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/artifacts\/([^/?]+)$/.exec(args[3] ?? "")
			: null;
	if (args[0] === "api" && args[1] === "-X" && !restReply && !restComment && !restCreate && !restReviewPost && !restDismiss && !restArtifactPut) unsupported();
	if (restReply && !s.loggedOut) {
		const [, owner, repo, n, id] = restReply;
		if (args.slice(4).join(" ") !== "-H Accept: application/vnd.github.full+json --input -") {
			unsupported();
		}
		const { body } = JSON.parse(stdin());
		const pr = s.prs[n];
		if (!pr) httpFail(404, "Not Found");
		const raw = pr.graphql?.reviewThreads ?? [];
		const nodes = threadNodes(n, raw);
		// To any comment of the thread (GitHub's: the opener's, or the next
		// one's once the opener is deleted).
		const i = nodes.findIndex((t) =>
			[...(t.first?.nodes ?? []), ...(t.comments?.nodes ?? [])].some(
				(c) => c.databaseId === Number(id),
			),
		);
		if (i < 0 || (s.deletedThreads ?? []).includes(nodes[i].id) || allRemoved(raw[i])) {
			httpFail(404, "Not Found");
		}
		const f = failNextFor("reply");
		if (f && !f.afterWrite) failAs(f);
		await delay("reply", s.replyDelayMs);
		const pending = (pr.graphql?.reviews ?? []).some(
			(r) =>
				r.state === "PENDING" &&
				r.author?.login?.toLowerCase() === s.user.login.toLowerCase(),
		);
		if (pending) {
			httpFail(422, "Unprocessable Entity", [
				"user_id can only have one pending review per pull request",
			]);
		}
		if (nodes[i].viewerCanReply === false) httpFail(403, HTTP_MESSAGES[403]);
		if (!body?.trim()) httpFail(422, "Validation Failed", ["Body can't be blank"]);
		commentDropsRequest(owner, repo, n);
		const posted = storeReply(n, i, body);
		if (s.replyDeletesThread) {
			s.deletedThreads = [...(s.deletedThreads ?? []), nodes[i].id];
			save();
		}
		if (f) failAs(f);
		print(posted);
	}

	/**
	 * A review comment by its REST id, as it is now in the scenario (REST
	 * shows writes at once: no writeUnlistedMs): its PR, raw thread, raw
	 * comment and served thread node; none once deleted. REST ids are
	 * restId's (thread index, position), matched in each PR in turn: with
	 * several PRs having threads, the first PR's thread at that index wins.
	 */
	function commentPlace(id) {
		const i = Math.floor(Number(id) / 1000) - 1;
		const j = Number(id) % 1000;
		return Object.entries(s.prs).flatMap(([n, p]) => {
			const raw = p.graphql?.reviewThreads ?? [];
			const node = threadNodes(n, raw)[i];
			if (!node || raw[i]?.removed || (s.deletedThreads ?? []).includes(node.id)) return [];
			const t = raw[i];
			const listed = t.comments?.nodes ?? [];
			const c = listed.length ? listed[j] : j === 0 ? t.first?.nodes?.[0] : undefined;
			return c && !c.removed ? [{ n, t, c, j, node }] : [];
		})[0];
	}
	if (restGetComment && !s.loggedOut) {
		if (args.slice(2).join(" ") !== "-H Accept: application/vnd.github.full+json") unsupported();
		const place = commentPlace(restGetComment[1]);
		if (!place) httpFail(404, "Not Found");
		const { c, t, j } = place;
		const own = j === 0 ? { ...c, ...(t.first?.nodes?.[0] ?? {}) } : c;
		print({
			id: Number(restGetComment[1]),
			body: own.body ?? own.bodyText ?? "",
			body_text: own.bodyText ?? "",
			body_html: own.bodyHTML ?? "",
			user: { login: own.author?.login ?? "" },
			created_at: own.createdAt,
			updated_at: own.lastEditedAt ?? own.createdAt,
		});
	}

	// REST edit and delete of one review comment by its REST id:
	// `api -X PATCH repos/<o>/<r>/pulls/comments/<id> -H "Accept: …" --input -`
	// and `api -X DELETE repos/<o>/<r>/pulls/comments/<id>`.
	if (restComment && !s.loggedOut) {
		const [, method, id] = restComment;
		const edit = method === "PATCH";
		const rest = args.slice(4).join(" ");
		if (edit ? rest !== "-H Accept: application/vnd.github.full+json --input -" : rest !== "") {
			unsupported();
		}
		const { body } = edit ? JSON.parse(stdin()) : {};
		const j = Number(id) % 1000;
		const place = commentPlace(id);
		if (!place) httpFail(404, "Not Found");
		const op = edit ? "edit" : "delete";
		const f = failNextFor(op);
		if (f && !f.afterWrite) failAs(f);
		await delay(op, edit ? s.editDelayMs : s.deleteDelayMs);
		const shown = commentTexts(place.node).find((c) => c.databaseId === Number(id));
		const allowed = edit ? shown?.viewerCanUpdate : shown?.viewerCanDelete;
		if (allowed === false) httpFail(403, HTTP_MESSAGES[403]);
		const { t, c } = place;
		const opener = t.first?.nodes?.[0];
		const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
		if (edit) {
			if (!body?.trim()) httpFail(422, "Validation Failed", ["Body can't be blank"]);
			const html = renderedHtml(body);
			// The opener's text may live only in `first` (older fixtures).
			const targets = j === 0 && opener && opener !== c ? [c, opener] : [c];
			for (const x of targets) {
				const was = {
					body: x.body ?? x.bodyText ?? "",
					bodyText: x.bodyText ?? "",
					bodyHTML: x.bodyHTML ?? "",
					lastEditedAt: x.lastEditedAt ?? null,
				};
				Object.assign(x, { body, bodyText: rendered(body), bodyHTML: html, lastEditedAt: now });
				if (s.writeUnlistedMs) Object.assign(x, { changedAt: Date.now(), before: was });
			}
			save();
			if (f) failAs(f);
			print({
				id: Number(id),
				node_id: place.node.comments?.nodes?.find((x) => x.databaseId === Number(id))?.id ?? place.node.first?.nodes?.[0]?.id,
				body,
				body_text: rendered(body),
				body_html: html,
				user: { login: c.author?.login ?? "", avatar_url: c.author?.avatarUrl ?? "" },
				created_at: c.createdAt,
				updated_at: now,
			});
		}
		const mark = (x) => Object.assign(x, { removed: true, changedAt: Date.now() });
		mark(c);
		if (j === 0 && opener && opener !== c) mark(opener);
		const left = (t.comments?.nodes ?? []).filter((x) => !x.removed);
		if (left.length === 0) mark(t);
		save();
		if (f) failAs(f);
		// GitHub's 204: no body.
		exit(0);
	}

	// REST: `api repos/<owner>/<repo>/pulls/<n>/commits --paginate --jq .[].sha`:
	// the PR's commits as GitHub lists them now (merge base..head), one oid
	// per line (CAR-233).
	const restCommits = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/commits$/.exec(
		args[1] ?? "",
	);
	if (restCommits && args[0] === "api" && !s.loggedOut) {
		if (args.slice(2).join(" ") !== "--paginate --jq .[].sha") unsupported();
		const n = restCommits[1];
		if (!s.prs[n]) fail("gh: Not Found (HTTP 404)");
		const oids = await prCommits(n);
		writeOut(oids.map((o) => `${o}\n`).join(""));
		exit(0);
	}

	// REST: a write of a PR artifact's version (CAR-613), as `gh api -X PUT
	// repos/<o>/<r>/pulls/<n>/artifacts/<url-encoded name> -i -H
	// X-GitHub-Api-Version: 2026-03-10 --input -` with `{type, body,
	// commit_oid}`: 201 with the artifact when it is new (the viewer's,
	// by name), 200 after; each write adds a version by the scenario's login.
	// The answer carries no version number (as GitHub's). `writeDenied`
	// answers 404 (a read-only viewer); failNext "artifact-push" fails it,
	// after the write with `afterWrite` (a lost answer); hold "artifact-push".
	if (restArtifactPut && !s.loggedOut) {
		const [, n, encoded] = restArtifactPut;
		if (args.slice(4).join(" ") !== "-i -H X-GitHub-Api-Version: 2026-03-10 --input -") unsupported();
		let name = "";
		try {
			name = decodeURIComponent(encoded);
		} catch {
			unsupported();
		}
		// As the URL carries it: a name sent unencoded (a space, a `#`) is not
		// what a real request would make of it.
		if (encodeURIComponent(name) !== encoded) unsupported();
		const req = JSON.parse(stdin());
		const answer = (status, text, body) => {
			writeOut(`HTTP/2.0 ${status} ${text}\r\nContent-Type: application/json; charset=utf-8\r\n\r\n${JSON.stringify(body)}\n`);
			if (status >= 300) fail(`gh: ${text} (HTTP ${status})`);
			exit(0);
		};
		const failWith = (status, message) => answer(status, HTTP_MESSAGES[status] ?? "Error", { message: message ?? HTTP_MESSAGES[status] ?? "Error", status: String(status) });
		const pr = s.prs[n];
		if (!pr) failWith(404);
		const f = failNextFor("artifact-push");
		if (f && !f.afterWrite) failWith(f.status ?? 502, f.message);
		await delay("artifact-push", 0);
		// A write held meanwhile sees GitHub's artifacts as they are once it
		// goes (a second writer's versions in between are kept, not undone).
		pr.artifacts = JSON.parse(readFileSync(scenarioPath, "utf8")).prs[n]?.artifacts;
		const art = pr.artifacts ?? { items: [] };
		if (art.writeDenied || art.unavailable) failWith(404);
		// GitHub's rule on a name, as its 422 states it (a real PR,
		// 2026-12-21): a letter or digit (with its combining marks) at both
		// ends, only runs of ` . _ -` between them, at most 231 characters.
		if (
			typeof name !== "string" ||
			name.length > 231 ||
			!/^[\p{L}\p{N}]\p{M}*(?:[ ._-]*[\p{L}\p{N}]\p{M}*)*$/u.test(name)
		) {
			answer(422, "Unprocessable Entity", { message: "Validation Failed", errors: [{ field: "name", code: "invalid" }], status: "422" });
		}
		if ((req.type !== "generic" && req.type !== "embedded_html") || typeof req.body !== "string" || !(req.commit_oid === null || typeof req.commit_oid === "string")) {
			answer(422, "Unprocessable Entity", { message: "Validation Failed", status: "422" });
		}
		if (Buffer.byteLength(req.body) > 15 * 1024 * 1024) {
			answer(422, "Unprocessable Entity", { message: "body exceeds the size limit", status: "422" });
		}
		const login = s.user.login;
		let item = art.items.find((a) => !a.deleted && a.creator.toLowerCase() === login.toLowerCase() && a.name === name);
		const created = !item;
		if (!item) {
			const number = art.items.reduce((m, a) => Math.max(m, a.number), 0) + 1;
			item = { number, creator: login, name, type: req.type, versions: [] };
			art.items.push(item);
		}
		const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
		item.versions.push({ commit_oid: req.commit_oid, body: req.body, actor: login, created_at: now });
		pr.artifacts = art;
		save();
		if (f?.afterWrite) failWith(f.status ?? 502);
		answer(created ? 201 : 200, created ? "Created" : "OK", {
			id: 100000 + item.number,
			number: item.number,
			type: item.type,
			name: item.name,
			body: req.body,
			commit_oid: req.commit_oid,
			creator: { login: item.creator, id: 1000 + item.creator.length },
			updated_by_actor: { login, id: 1000 + login.length },
			created_at: item.versions[0].created_at,
			updated_at: now,
		});
	}

	// REST: a PR's artifacts (CAR-575), as `gh api … -i` prints them (status
	// line and headers, a blank line, the body; a 304, 403 and 404 exit 1
	// with the answer on stdout, as gh does):
	//   `api repos/<o>/<r>/pulls/<n>/artifacts?commit_oid=all&per_page=100
	//      -i -H X-GitHub-Api-Version: 2026-03-10 [-H If-None-Match: <etag>]`
	//   `api repos/<o>/<r>/pulls/<n>/artifacts/<number>?per_page=<k> -i -H …`
	// from the PR's `artifacts` in the scenario (scenario.ts, FakeArtifacts).
	const restArtifacts =
		/^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/artifacts(?:\/(\d+))?(?:\?(.*))?$/.exec(args[1] ?? "");
	if (restArtifacts && args[0] === "api" && !s.loggedOut) {
		const [, n, number, query] = restArtifacts;
		const params = new URLSearchParams(query ?? "");
		const listPage = params.get("page") === null ? 1 : Number(params.get("page"));
		if (number === undefined ? params.get("commit_oid") !== "all" || params.get("per_page") !== "100" || !(Number.isSafeInteger(listPage) && listPage >= 2) && params.get("page") !== null || params.size !== (params.get("page") === null ? 2 : 3) : params.size !== 1 || !params.get("per_page")) unsupported();
		let version = false;
		let ifNoneMatch = null;
		const flags = args.slice(2);
		if (flags[0] !== "-i") unsupported();
		for (let i = 1; i < flags.length; i += 2) {
			if (flags[i] !== "-H") unsupported();
			const [name, ...value] = (flags[i + 1] ?? "").split(": ");
			if (name === "X-GitHub-Api-Version" && value.join(": ") === "2026-03-10") version = true;
			else if (name === "If-None-Match") ifNoneMatch = value.join(": ");
			else unsupported();
		}
		if (!version) unsupported();
		const pr = s.prs[n];
		if (!pr) httpFail(404, "Not Found");
		const f = failNextFor("artifacts");
		if (f) failAs(f);
		await delay("artifacts", s.artifactsDelayMs);
		const out = (status, text, etag, body, more = [], raw) => {
			const head = [`HTTP/2.0 ${status} ${text}`, "Content-Type: application/json; charset=utf-8", ...(etag ? [`Etag: ${etag}`] : []), ...more];
			writeOut(`${head.join("\r\n")}\r\n\r\n${raw !== undefined ? raw : body === undefined ? "" : `${JSON.stringify(body)}\n`}`);
			if (status >= 300) fail(`gh: ${status === 304 ? "" : `${text} (`}HTTP ${status}${status === 304 ? "" : ")"}`);
			exit(0);
		};
		const art = pr.artifacts ?? { items: [] };
		if (art.rateLimited) {
			out(403, "Forbidden", null, { message: "API rate limit exceeded for user ID 1.", status: "403" }, ["X-RateLimit-Limit: 5000", "X-RateLimit-Remaining: 0", `X-RateLimit-Reset: ${art.rateLimitReset ?? 1893456000}`, ...(art.retryAfter ? [`Retry-After: ${art.retryAfter}`] : [])]);
		}
		if (art.unavailable) {
			out(art.unavailable, HTTP_MESSAGES[art.unavailable] ?? "Not Found", null, { message: HTTP_MESSAGES[art.unavailable] ?? "Not Found", status: String(art.unavailable) });
		}
		const items = art.items.filter((a) => !a.deleted && a.versions.length > 0);
		const user = (login) => ({ login, id: 1000 + login.length });
		const latest = (a) => a.versions.at(-1);
		const tag = (value) => `W/"${createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32)}"`;
		if (number === undefined) {
			const sorted = items.slice().sort((a, b) => a.number - b.number);
			// Pages of 100 (`page`, from 1); a Link header with rel="next" says there is more.
			const more = sorted.length > listPage * 100;
			const body = sorted
				.slice((listPage - 1) * 100, listPage * 100)
				.map((a) => ({
					id: 100000 + a.number,
					number: a.number,
					type: a.type,
					name: a.name,
					body: latest(a).body,
					commit_oid: latest(a).commit_oid,
					creator: user(a.creator),
					updated_by_actor: user(latest(a).actor),
					created_at: a.versions[0].created_at,
					updated_at: latest(a).created_at,
				}));
			const etag = tag(body);
			if (ifNoneMatch === etag) out(304, "Not Modified", etag);
			out(200, "OK", etag, body, more ? [`Link: <https://api.github.com/repositories/1/pulls/${n}/artifacts?commit_oid=all&per_page=100&page=${listPage + 1}>; rel="next"`] : []);
		}
		const a = items.find((x) => x.number === Number(number));
		if (!a) out(404, "Not Found", null, { message: "Not Found", status: "404" });
		if (a.failRead === "http") httpFail(502, "Bad Gateway");
		if (a.failRead === "json") out(200, "OK", null, undefined, [], "<html>not json</html>\n");
		const per = Number(params.get("per_page"));
		const newestFirst = a.versions.map((v, i) => ({ ...v, version: i + 1 })).reverse();
		const shown = newestFirst.slice(0, per);
		const body = {
			artifact: {
				id: 100000 + a.number,
				number: a.number,
				type: a.type,
				name: a.name,
				body: latest(a).body,
				commit_oid: latest(a).commit_oid,
				creator: user(a.creator),
				updated_by_actor: user(latest(a).actor),
				created_at: a.versions[0].created_at,
				updated_at: latest(a).created_at,
			},
			versions: shown.map((v) => ({
				version: v.version,
				name: a.name,
				body: v.body,
				commit_oid: v.commit_oid,
				actor: user(v.actor),
				created_at: v.created_at,
			})),
			has_next_page: newestFirst.length > shown.length,
		};
		out(200, "OK", tag(body), body);
	}

	// REST: `api repos/<owner>/<repo>/pulls/<n>/comments --paginate --slurp`,
	// every page in one array.
	const restPull = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/comments$/.exec(
		args[1] ?? "",
	);
	if (restPull && args[0] === "api" && !s.loggedOut) {
		if (args.slice(2).join(" ") !== "--paginate --slurp") unsupported();
		await delay("restList", s.restListDelayMs);
		const pr = s.prs[restPull[1]];
		if (!pr) fail("gh: Not Found (HTTP 404)");
		const all = restComments(restPull[1], pr);
		const size = s.pageSize ?? 30;
		const pages = [];
		for (let i = 0; i < all.length; i += size) pages.push(all.slice(i, i + size));
		print(pages);
	}

	const cmd = `${args[0]} ${args[1]}`;
	// Home's open box: `search prs --repo o/r --limit N --sort updated --json … -- <words…>`.
	if (args[0] === "search" && args[1] === "prs" && !s.loggedOut) {
		const dash = args.indexOf("--");
		if (dash < 0) unsupported();
		const words = args.slice(dash + 1).join(" ").toLowerCase().split(/\s+/).filter(Boolean);
		if (s.search?.delayMs) await sleep(s.search.delayMs);
		if (s.search?.fail) fail(`gh: ${s.search.fail}`);
		const repoName = args[args.indexOf("--repo") + 1] ?? "";
		const key = Object.keys(s.repos ?? {}).find((k) => k.toLowerCase() === repoName.toLowerCase());
		const prs = (key ? s.repos[key].prs : [])
			.filter((p) => words.every((w) => p.title.toLowerCase().includes(w)))
			.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
		print(
			prs.map((p) => ({
				number: p.number,
				title: p.title,
				author: { login: p.author?.login ?? "", is_bot: false },
				state: p.state.toLowerCase(),
				updatedAt: p.updatedAt,
				repository: { name: repoName.split("/")[1], nameWithOwner: key },
			})),
		);
	}
	const known = [
		"auth status",
		"auth token",
		"api user",
		"api graphql",
		"repo view",
		"repo clone",
		"pr view",
	];
	if (!known.includes(cmd) && !restPull && !restReply && !restComment && !restGetComment && !restCreate && !restCompare && !restReviewPost && !restReviews && !restDismiss && !ruleRead) {
		unsupported();
	}

	if (s.loggedOut) {
		if (cmd === "auth status") {
			fail(
				"You are not logged into any GitHub hosts. To log in, run: gh auth login",
			);
		}
		fail("To get started with GitHub CLI, please run:  gh auth login", 4);
	}

	switch (cmd) {
		case "auth status":
			writeOut(
				`github.com\n  ✓ Logged in to github.com account ${s.user.login}\n`,
			);
			exit(0);
			break;
		case "auth token":
			// `gh auth token --hostname <host>`: crb's fetches' login (fetchAuth.ts).
			if (args.length !== 4 || args[2] !== "--hostname") unsupported();
			writeOut(`${s.authToken ?? "gho_fakeToken0"}\n`);
			exit(0);
			break;
		case "api user":
			if (args.length !== 2) unsupported();
			print(s.user);
			break;
		case "repo view":
			if (args.slice(2).join(" ") !== "--json nameWithOwner") unsupported();
			if (!s.nameWithOwner) {
				fail(
					"none of the git remotes configured for this repository point to a known GitHub host",
				);
			}
			print({ nameWithOwner: s.nameWithOwner });
			break;
		case "repo clone": {
			const [, , , path, ...flags] = args;
			if (flags.join(" ") !== "--no-upstream -- --bare --progress") unsupported();
			await delay("clone", 0);
			// Like a real clone failing: git's progress line, then its fatal line.
			if (s.cloneError) {
				fail(`Cloning into bare repository '${path}'...\n${s.cloneError}`, 128);
			}
			try {
				await git(["clone", "--quiet", "--bare", at(s.repoPath), path], io.cwd);
			} catch (error) {
				if (error instanceof FakeGhExit) throw error;
				fail(String(error.stderr).trim() || "git clone failed");
			}
			exit(0);
			break;
		}
		case "pr view": {
			const [, , n, r, , json, wanted, ...extra] = args;
			if (r !== "-R" || json !== "--json" || !wanted || extra.length) {
				unsupported();
			}
			const pr = s.prs[n];
			if (!pr) notFound(n);
			await delay("prView", s.prViewDelayMs);
			const out = {};
			for (const f of wanted.split(",")) if (f in pr.view) out[f] = pr.view[f];
			print(out);
			break;
		}
		case "api graphql": {
			const f = fields();
			const pr0 = () => s.prs[f.number];
			if (s.failGraphql && f.query?.includes(s.failGraphql)) {
				fail("GraphQL: Something went wrong while executing your query.");
			}
			const endSize = s.pageSize ?? 100;
			/** A connection's first or last `size` nodes, as GitHub pages them. */
			const endOf = (all, end) => {
				const start = end === "last" ? Math.max(0, all.length - endSize) : 0;
				const hasNextPage = end === "first" && endSize < all.length;
				return {
					totalCount: all.length,
					pageInfo: { hasNextPage, endCursor: hasNextPage ? `cursor:${endSize}` : null },
					nodes: all.slice(start, start + endSize),
				};
			};
			/** A commit's checks as a statusCheckRollup (null: none reported). */
			const rollupOf = (contexts) => {
				if (contexts === null) return null;
				const all = checkContexts(contexts ?? [], false);
				const hasNextPage = endSize < all.length;
				return {
					contexts: {
						pageInfo: { hasNextPage, endCursor: hasNextPage ? `cursor:${endSize}` : null },
						nodes: all.slice(0, endSize),
					},
				};
			};
			// An agent's code link (codeLinks.ts): the PR, the commits and the
			// file (`<commit>:<path>`) it names, from the repository.
			if (/^query CodeAt\(/.test(f.query ?? "")) {
				await delay("codeAt", 0);
				const read = (...a) =>
					repoGit(...a).catch((error) => {
						if (error instanceof FakeGhExit) throw error;
						return null;
					});
				const repository = { pullRequest: pr0() ? { number: Number(f.number) } : null };
				for (const [k, oid] of Object.entries(f)) {
					if (!/^c\d+$/.test(k)) continue;
					const type = (await read("cat-file", "-t", oid))?.trim();
					repository[k] = type ? { __typename: type === "commit" ? "Commit" : "Blob" } : null;
				}
				const text = await read("cat-file", "blob", f.file);
				repository.file =
					text === null ? null : { text, isBinary: text.includes("\0"), isTruncated: false };
				if (!pr0()) {
					const message = `Could not resolve to a PullRequest with the number of ${f.number}.`;
					writeOut(`${JSON.stringify({ data: { repository }, errors: [{ type: "NOT_FOUND", path: ["repository", "pullRequest"], message }] })}\n`);
					fail(`gh: ${message}`);
				}
				print({ data: { repository } });
			}
			// Whether GitHub has a commit (gh.ts commitOnGithub).
			if (/^query CommitAt\(/.test(f.query ?? "")) {
				const object = await repoGit("cat-file", "-t", f.oid).then(
					(type) => (type.trim() === "commit" ? { __typename: "Commit" } : null),
					(error) => {
						if (error instanceof FakeGhExit) throw error;
						return null;
					},
				);
				print({ data: { repository: { object } } });
			}
			// The PR's head and the ones force-pushes took away (prCommits.ts).
			if (/^query PrHeads\(/.test(f.query ?? "")) {
				await delay("prHeads", 0);
				const pr = pr0();
				if (!pr) notFound(f.number);
				const nodes = (pr.graphql?.timelineItems ?? [])
					.filter((n) => n.__typename === "HeadRefForcePushedEvent")
					.map(({ beforeCommit = null, afterCommit = null }) => ({ beforeCommit, afterCommit }));
				print({
					data: {
						repository: {
							pullRequest: {
								headRefOid: pr.view.headRefOid,
								timelineItems: { filteredCount: nodes.length, nodes },
							},
						},
					},
				});
			}
			// A PR's stack (stack.ts): the scenario's PRs by their branches.
			if (/^query PrStack\(/.test(f.query ?? "")) {
				await delay("stack", 0);
				const all = Object.entries(s.prs)
					.map(([n, p]) => ({
						number: Number(n),
						title: p.view.title ?? "",
						state: p.view.state ?? "OPEN",
						isDraft: p.view.isDraft === true,
						headRefName: p.view.headRefName,
						headRefOid: p.view.headRefOid,
						baseRefName: p.view.baseRefName,
						isCrossRepository: p.view.isCrossRepository === true,
					}))
					.sort((a, b) => a.number - b.number);
				const repository = { defaultBranchRef: { name: s.defaultBranch ?? "main" } };
				for (const [k, branch] of Object.entries(f)) {
					if (k === "down") {
						const nodes = all.filter((p) => p.headRefName === branch).reverse();
						const tip = s.branchTips?.[branch] ?? nodes[0]?.headRefOid;
						repository.down = { nodes };
						repository.tip = tip ? { target: { oid: tip } } : null;
					}
					if (/^up\d+$/.test(k)) {
						const nodes = all.filter((p) => p.state === "OPEN" && p.baseRefName === branch);
						repository[k] = { totalCount: nodes.length, nodes: nodes.slice(0, 20) };
					}
				}
				print({ data: { repository } });
			}
			// The overview's one query (gh.ts overviewQuery): the PR's fields
			// from its `view` (gh pr view's), its description, the first and
			// last pages of comments and reviews, and the checks: the head's,
			// or as of a cutoff the snapshot head's (`oid`). Held as `prView`.
			if (/^query PrOverview\(/.test(f.query ?? "")) {
				const pr = pr0();
				if (!pr) notFound(f.number);
				await delay("prView", s.prViewDelayMs);
				const v = pr.view ?? {};
				const q = f.query;
				// Only what the query selects, as GitHub: the PR's own fields
				// (those before its first connection), and a node's id only
				// when its fields ask for it (the ends are joined by it).
				const own = q.slice(q.indexOf("pullRequest(number: $number) {"), q.search(/reviewRequests\(|\w+: comments\(/));
				const asked = (name) => new RegExp(`\\b${name}\\b`).test(own.replace(/\{[^{}]*\}/g, ""));
				const withId = (alias, prefix) => (n, i) => {
					const fields = new RegExp(`${alias}: \\w+\\((?:first|last): \\d+\\) \\{[^]*?nodes \\{([^{}]*)`).exec(q)?.[1] ?? "";
					return /\bid\b/.test(fields) ? { id: `${prefix}_${f.number}_${i}`, ...n } : n;
				};
				const comments = pr.graphql?.comments ?? [];
				const reviews = (pr.graphql?.reviews ?? []).map((r, i) => withUrl(f.number, r, i));
				// gh pr view's `app/<name>` is GraphQL's Bot `<name>`.
				const login = v.author?.login ?? "";
				const author = v.author
					? login.startsWith("app/")
						? { login: login.slice(4), __typename: v.author.__typename ?? "Bot" }
						: { login, __typename: v.author.__typename ?? "User" }
					: null;
				const fieldsOfPr = {
					number: v.number ?? Number(f.number),
					title: v.title ?? "",
					url: v.url ?? "",
					author,
					body: v.body ?? "",
					bodyHTML: pr.graphql?.bodyHTML ?? "",
					state: v.state ?? "OPEN",
					isDraft: v.isDraft ?? false,
					createdAt: v.createdAt ?? null,
					updatedAt: v.updatedAt ?? null,
					baseRefName: v.baseRefName ?? "main",
					headRefName: v.headRefName ?? "",
					mergeable: v.mergeable ?? "UNKNOWN",
				};
				const pull = Object.fromEntries(Object.entries(fieldsOfPr).filter(([k]) => asked(k)));
				Object.assign(pull, {
					reviewRequests: {
						nodes: (v.reviewRequests ?? []).map(({ asCodeOwner, ...r }) => ({ requestedReviewer: r })),
					},
					comments: endOf(comments.map(withId("comments", "IC")), "first"),
					commentsLast: endOf(comments.map(withId("commentsLast", "IC")), "last"),
					reviews: endOf(reviews.map(withId("reviews", "PRR")), "first"),
					reviewsLast: endOf(reviews.map(withId("reviewsLast", "PRR")), "last"),
				});
				const repository = { pullRequest: pull };
				if (f.oid) {
					// Else the head of a PR: its statusCheckRollup.
					const headOf = Object.values(s.prs).find((p) => p.view?.headRefOid === f.oid);
					const commit =
						s.commits?.[f.oid] ?? (headOf ? { contexts: headOf.view.statusCheckRollup ?? [] } : undefined);
					repository.asOfHead = commit === undefined ? null : { statusCheckRollup: rollupOf(commit.contexts) };
				} else {
					pull.headCommit = {
						nodes: [{ commit: { oid: v.headRefOid, statusCheckRollup: rollupOf(v.statusCheckRollup ?? []) } }],
					};
				}
				print({ data: { repository } });
			}
			// The merge banner (CAR-454): its read (gh.ts MERGE_FACTS_QUERY),
			// from `mergeRepo` and the PR's view, held as `mergeFacts`; and its
			// writes by the PR's node id (`PR_fake_<n>`, its head branch
			// `REF_fake_<n>`), held as `merge`, logged in `mergeWrites`.
			if (/^query PrMergeFacts\(/.test(f.query ?? "")) {
				const pr = pr0();
				if (!pr) notFound(f.number);
				await delay("mergeFacts", 0);
				const v = pr.view ?? {};
				const r = s.mergeRepo ?? {};
				const n = Number(f.number);
				const title = v.title ?? "";
				const head = v.headRefName ?? "feature";
				const state = v.state ?? "OPEN";
				const deleteOnMerge = r.deleteBranchOnMerge === true;
				print({
					data: {
						repository: {
							mergeCommitAllowed: r.mergeCommitAllowed ?? true,
							squashMergeAllowed: r.squashMergeAllowed ?? true,
							rebaseMergeAllowed: r.rebaseMergeAllowed ?? true,
							viewerDefaultMergeMethod: r.viewerDefaultMergeMethod ?? "MERGE",
							viewerPermission: r.viewerPermission ?? "WRITE",
							deleteBranchOnMerge: deleteOnMerge,
							pullRequest: {
								id: `PR_fake_${n}`,
								state,
								isDraft: v.isDraft ?? false,
								mergeable: v.mergeable ?? "UNKNOWN",
								mergeStateStatus: mergeStateOf(s, pr, DEFAULT_BANNER_MERGE_STATE),
								headRefOid: v.headRefOid,
								isMergeQueueEnabled: r.mergeQueue === true,
								isInMergeQueue: v.isInMergeQueue === true,
								mergeQueueEntry: v.isInMergeQueue
									? { position: v.queuePosition ?? 1, state: "QUEUED" }
									: null,
								viewerCanDeleteHeadRef:
									state === "MERGED" && !v.headDeleted && (r.viewerPermission ?? "WRITE") !== "READ",
								headRef: v.headDeleted ? null : { id: `REF_fake_${n}`, name: head },
								viewerDidAuthor: (v.author?.login ?? "").toLowerCase() === s.user.login.toLowerCase(),
								reviewDecision: v.reviewDecision ?? null,
								headChecks: {
									nodes: [
										{
											commit: {
												statusCheckRollup: v.statusCheckRollup?.length
													? {
															state: v.statusCheckRollup.every(
																(c) => c.conclusion === "SUCCESS" || c.state === "SUCCESS",
															)
																? "SUCCESS"
																: "FAILURE",
														}
													: null,
											},
										},
									],
								},
								mergeHeadline: `Merge pull request #${n} from ${head}`,
								mergeBody: title,
								// The repo's squash settings, as GitHub applies them: the
								// title PR_TITLE (COMMIT_OR_PR_TITLE alike here), the body
								// BLANK, PR_BODY or (by default) COMMIT_MESSAGES.
								squashHeadline: `${title} (#${n})`,
								squashBody:
									r.squashMergeCommitMessage === "BLANK"
										? ""
										: r.squashMergeCommitMessage === "PR_BODY"
											? (v.body ?? "")
											: `* ${title}`,
							},
						},
					},
				});
			}
			const mergeOp = /^mutation (PrMerge|PrEnqueue|PrDequeue|PrDeleteBranch)\(/.exec(f.query ?? "")?.[1];
			if (mergeOp) {
				const field = {
					PrMerge: "mergePullRequest",
					PrEnqueue: "enqueuePullRequest",
					PrDequeue: "dequeuePullRequest",
					PrDeleteBranch: "deleteRef",
				}[mergeOp];
				const gqlFail = (type, message) => graphqlFail(field, [{ type, message }]);
				const id = mergeOp === "PrDeleteBranch" ? f.ref : f.id;
				const n = /^(?:PR|REF)_fake_(\d+)$/.exec(id ?? "")?.[1];
				const pr = n === undefined ? undefined : s.prs[n];
				if (!pr) gqlFail("NOT_FOUND", `Could not resolve to a node with the global id of '${id}'`);
				await delay("merge", 0);
				const failing = failNextFor("merge");
				if (failing) failAs(failing, field);
				const v = pr.view;
				const r = s.mergeRepo ?? {};
				const log = (w) => {
					s.mergeWrites = [...(s.mergeWrites ?? []), { number: Number(n), ...w }];
				};
				const state = mergeStateOf(s, pr, undefined);
				const ready = () => v.mergeable === "MERGEABLE" && ["CLEAN", "HAS_HOOKS", "UNSTABLE"].includes(state);
				if (mergeOp === "PrMerge" || mergeOp === "PrEnqueue") {
					if (f.head !== v.headRefOid) {
						gqlFail("UNPROCESSABLE", "Head branch was modified. Review and try the merge again.");
					}
					const queueReady = mergeOp === "PrEnqueue" && v.mergeable === "MERGEABLE" && state === "BEHIND";
					if ((v.state ?? "OPEN") !== "OPEN" || !(ready() || queueReady)) {
						gqlFail("UNPROCESSABLE", "Pull Request is not mergeable");
					}
				}
				if (mergeOp === "PrMerge") {
					if (r.mergeQueue) gqlFail("UNPROCESSABLE", "Changes must be made through the merge queue");
					log({
						op: "merge",
						method: f.method,
						head: f.head,
						...(f.title === undefined ? {} : { title: f.title, body: f.body }),
					});
					v.state = "MERGED";
					if (r.deleteBranchOnMerge) v.headDeleted = true;
					save();
					// What the mutation asks of the PR after it (gh.ts MERGED_PR).
					const n0 = Number(n);
					print({
						data: {
							[field]: {
								pullRequest: {
									state: "MERGED",
									headRefOid: v.headRefOid,
									viewerCanDeleteHeadRef: !v.headDeleted && (r.viewerPermission ?? "WRITE") !== "READ",
									headRef: v.headDeleted ? null : { id: `REF_fake_${n0}`, name: v.headRefName ?? "feature" },
								},
							},
						},
					});
				}
				if (mergeOp === "PrEnqueue") {
					if (!r.mergeQueue) gqlFail("UNPROCESSABLE", "Merge queue is not enabled for this branch");
					log({ op: "enqueue", head: f.head });
					v.isInMergeQueue = true;
					save();
					print({ data: { [field]: { mergeQueueEntry: { position: v.queuePosition ?? 1, state: "QUEUED" } } } });
				}
				if (mergeOp === "PrDequeue") {
					if (!v.isInMergeQueue) gqlFail("UNPROCESSABLE", "Pull request is not in the merge queue");
					log({ op: "dequeue" });
					v.isInMergeQueue = false;
					save();
					print({ data: { [field]: { mergeQueueEntry: { id: `MQE_${n}` } } } });
				}
				if (v.state !== "MERGED" || v.headDeleted) gqlFail("UNPROCESSABLE", "Reference cannot be deleted");
				log({ op: "deleteRef" });
				v.headDeleted = true;
				save();
				print({ data: { [field]: { clientMutationId: null } } });
			}
			// The Final Verdict's read (gh.ts VERDICT_QUERY): the PR's merge
			// state, review decision, requested reviewers, first page of
			// reviews and the head's checks with isRequired.
			if (/mergeStateStatus/.test(f.query ?? "")) {
				const pr = pr0();
				if (!pr) notFound(f.number);
				const v = pr.view ?? {};
				const size = s.pageSize ?? 100;
				const reviews = pr.graphql?.reviews ?? [];
				const checks = checkContexts(v.statusCheckRollup ?? [], f.query.includes("isRequired"));
				const page = (all) => ({
					pageInfo: {
						hasNextPage: all.length > size,
						endCursor: all.length > size ? `cursor:${size}` : null,
					},
					nodes: all.slice(0, size),
				});
				print({
					data: {
						repository: {
							pullRequest: {
								state: v.state ?? "OPEN",
								mergeStateStatus: mergeStateOf(s, pr, DEFAULT_VERDICT_MERGE_STATE),
								reviewDecision: v.reviewDecision ?? null,
								headRefOid: v.headRefOid,
								baseRefName: v.baseRefName ?? "main",
								reviewRequests: {
									nodes: (v.reviewRequests ?? []).map(({ asCodeOwner, ...r }) => ({
										asCodeOwner: asCodeOwner === true,
										requestedReviewer: r,
									})),
								},
								reviews: page(reviews.map((r, i) => withUrl(f.number, r, i))),
								commits: {
									nodes: [
										{
											commit: {
												oid: v.headRefOid,
												statusCheckRollup: checks.length ? { contexts: page(checks) } : null,
											},
										},
									],
								},
							},
						},
					},
				});
			}
			// Home (src/server/home): the viewer, their teams, repos' PR lists
			// and PR details by alias, from `repos`.
			if (/^query \{ viewer \{ login avatarUrl/.test(f.query ?? "")) {
				print({ data: { viewer: { login: s.user.login, avatarUrl: s.user.avatarUrl ?? "" } } });
			}
			// Home's waiting-on suggestions: an org's members by page (the
			// orgs come with the viewer's teams, below), and GitHub's user
			// search over `githubUsers`.
			if (/organization\(login: \$org\) \{ membersWithRole\(/.test(f.query ?? "")) {
				const named = (list) => (list ?? []).some((o) => o.toLowerCase() === String(f.org).toLowerCase());
				// A failure a retry may fix: GitHub's rate limit (data null).
				if (named(s.orgMembersFlaky)) {
					graphqlFail("organization", [
						{ type: "RATE_LIMITED", message: "API rate limit exceeded for user ID 1." },
					]);
				}
				// SAML SSO refused with the org there but its members nulled.
				if (named(s.orgMembersForbiddenMembers)) {
					writeOut(
						`${JSON.stringify({
							data: { organization: { membersWithRole: null } },
							errors: [
								{
									type: "FORBIDDEN",
									path: ["organization", "membersWithRole"],
									message: "Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.",
								},
							],
						})}\n`,
					);
					fail("gh: Resource protected by organization SAML enforcement.");
				}
				// An org whose SAML SSO the token isn't authorized for.
				if (named(s.orgMembersForbidden)) {
					graphqlFail("organization", [
						{
							type: "FORBIDDEN",
							message: `Resource protected by organization SAML enforcement. You must grant your OAuth token access to an organization within this enterprise.`,
						},
					]);
				}
				const members =
					Object.entries(s.orgMembers ?? {}).find(([k]) => k.toLowerCase() === String(f.org).toLowerCase())?.[1] ?? [];
				const size = s.orgMembersPageSize ?? 100;
				const start = f.cursor ? Number(f.cursor.replace("cursor:", "")) : 0;
				const end = start + size;
				const hasNextPage = end < members.length;
				print({
					data: {
						organization: {
							membersWithRole: {
								pageInfo: { hasNextPage, endCursor: hasNextPage ? `cursor:${end}` : null },
								nodes: members.slice(start, end).map((login) => ({ login, avatarUrl: `https://avatars.example/${login}` })),
							},
						},
						rateLimit: { cost: 1, remaining: 4999, resetAt: "2030-01-01T00:00:00Z" },
					},
				});
			}
			if (/search\(query: \$q, type: USER/.test(f.query ?? "")) {
				if (s.userSearch?.delayMs) await sleep(s.userSearch.delayMs);
				if (s.userSearch?.fail) fail(`gh: ${s.userSearch.fail}`);
				const text = String(f.q ?? "").replace(/\s+type:user$/, "").toLowerCase();
				const users = (s.githubUsers ?? []).filter((u) => (typeof u === "string" ? u : u.login).toLowerCase().includes(text));
				print({
					data: {
						search: {
							nodes: users.slice(0, 10).map((u) =>
								typeof u === "string"
									? { __typename: "User", login: u, avatarUrl: `https://avatars.example/${u}` }
									: { __typename: "Organization", login: u.login, avatarUrl: "" },
							),
						},
						rateLimit: { cost: 1, remaining: 4999, resetAt: "2030-01-01T00:00:00Z" },
					},
				});
			}
			// The viewer's orgs (those of `orgMembers` and `viewerTeams`) and
			// their teams in each (`viewerTeams`), held by `teams`.
			if (/^query \{ viewer \{ organizations/.test(f.query ?? "")) {
				await delay("teams");
				if (s.viewerTeams === null) {
					graphqlFail("viewer", [
						{
							type: "INSUFFICIENT_SCOPES",
							message: "Your token has not been granted the required scopes to execute this query. The 'organizations' field requires one of the following scopes: ['read:org'].",
						},
					]);
				}
				const orgs = new Map(Object.keys(s.orgMembers ?? {}).map((o) => [o, []]));
				for (const t of s.viewerTeams ?? []) {
					const [org, slug] = t.split("/");
					orgs.set(org, [...(orgs.get(org) ?? []), { slug }]);
				}
				print({
					data: {
						viewer: {
							organizations: {
								nodes: [...orgs].map(([login, teams]) => ({ login, teams: { nodes: teams } })),
							},
						},
						rateLimit: { cost: 1, remaining: 4999, resetAt: "2030-01-01T00:00:00Z" },
					},
				});
			}
			// Home's open box: the repos the viewer is related to, paged.
			if (/^query\(\$cursor: String\) \{ viewer \{ repositories\(/.test(f.query ?? "")) {
				if (s.viewerReposDelayMs) await sleep(s.viewerReposDelayMs);
				// Held until the test lets it through (at most a minute).
				for (let i = 0; s.viewerReposHold && !existsSync(at(s.viewerReposHold)) && i < 1200; i++) await sleep(50);
				const listed = (name) =>
					(new RegExp(`${name}: \\[([A-Z_, ]*)\\]`).exec(f.query)?.[1] ?? "")
						.split(",")
						.map((a) => a.trim())
						.filter(Boolean);
				const affiliations = listed("affiliations");
				const ownerAffiliations = listed("ownerAffiliations");
				const all = (s.viewerRepos ?? []).filter(
					(r) => affiliations.includes(r.relation) && ownerAffiliations.includes(r.relation),
				);
				const size = s.viewerReposPageSize ?? 100;
				const start = f.cursor ? Number(f.cursor.replace("cursor:", "")) : 0;
				const end = start + size;
				const hasNextPage = end < all.length;
				print({
					data: {
						viewer: {
							repositories: {
								pageInfo: { hasNextPage, endCursor: hasNextPage ? `cursor:${end}` : null },
								nodes: all.slice(start, end).map((r) => ({ nameWithOwner: r.name })),
							},
						},
						rateLimit: { cost: 1, remaining: 4999, resetAt: "2030-01-01T00:00:00Z" },
					},
				});
			}
			// Home's existence check of a repo added to the view.
			if (/repository\(owner: \$owner, name: \$name\) \{ nameWithOwner \}/.test(f.query ?? "")) {
				const key = Object.keys(s.repos ?? {}).find(
					(k) => k.toLowerCase() === `${f.owner}/${f.name}`.toLowerCase(),
				);
				if (!key) {
					graphqlFail("repository", [
						{ type: "NOT_FOUND", message: `Could not resolve to a Repository with the name '${f.owner}/${f.name}'.` },
					]);
				}
				print({ data: { repository: { nameWithOwner: key } } });
			}
			// A comment keep's check for withdrawals (gh.ts fetchRequestRemovals):
			// the request events a Home node or a review PR has, the removals'
			// last 10.
			if (/^query RequestRemovals\(/.test(f.query ?? "")) {
				const node = homeNodeOf(f.owner, f.name, f.number);
				const all = node ? node.attentionRequests.nodes : (s.prs[f.number]?.graphql?.attentionRequests ?? []);
				const nodes = all.filter((e) => e.__typename === "ReviewRequestRemovedEvent").slice(-10);
				print({ data: { repository: { pullRequest: { timelineItems: { nodes } } } } });
			}
			const homeList = (f.query ?? "").includes("open: pullRequests(states: OPEN");
			const homeDetails = /\br\d+: repository\(owner: "/.test(f.query ?? "");
			if (homeList || homeDetails) {
				await delay("home", s.homeDelayMs);
				// One repo's reads held alone: `home:<owner/repo>` (lowercased).
				const named = homeList
					? [`${f.owner}/${f.name}`]
					: [...f.query.matchAll(/\br\d+: repository\(owner: ("[^"]*"), name: ("[^"]*")\)/g)].map(
							([, o, n]) => `${JSON.parse(o)}/${JSON.parse(n)}`,
						);
				for (const name of new Set(named.map((n) => n.toLowerCase()))) await delay(`home:${name}`);
				// One details batch held: `homePr:<number>`, any batch reading that PR.
				if (homeDetails) {
					for (const [, n] of f.query.matchAll(/\bp(\d+): pullRequest\(number: \d+\)/g)) await delay(`homePr:${n}`);
				}
				if (s.rateLimited) {
					writeOut(
						`${JSON.stringify({ data: null, errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded for user ID 1." }] })}\n`,
					);
					fail("gh: API rate limit exceeded for user ID 1.");
				}
				const homeRepo = (owner, name) => {
					const key = Object.keys(s.repos ?? {}).find(
						(k) => k.toLowerCase() === `${owner}/${name}`.toLowerCase(),
					);
					return key ? s.repos[key] : undefined;
				};
				const rateLimit = { cost: 1, remaining: 4999, resetAt: "2030-01-01T00:00:00Z" };
				if (homeList) {
					const r = homeRepo(f.owner, f.name);
					if (!r) {
						graphqlFail("repository", [
							{ type: "NOT_FOUND", message: `Could not resolve to a Repository with the name '${f.owner}/${f.name}'.` },
						]);
					}
					const size = s.homePageSize ?? 100;
					const skip = Object.entries(s.homeListSkip ?? {}).find(
						([k]) => k.toLowerCase() === `${f.owner}/${f.name}`.toLowerCase(),
					)?.[1] ?? [];
					const byUpdated = (states) =>
						r.prs
							.filter((p) => states.includes(p.state) && !skip.includes(p.number))
							.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number);
					const page = (all, cursor, fields) => {
						const start = cursor ? Number(cursor.replace("cursor:", "")) : 0;
						const end = start + size;
						const hasNextPage = end < all.length;
						return {
							pageInfo: { hasNextPage, endCursor: hasNextPage ? `cursor:${end}` : null },
							nodes: all.slice(start, end).map((p) => Object.fromEntries(fields.map((k) => [k, p[k]]))),
						};
					};
					const repository = {};
					if (f.withOpen === "true") {
						repository.open = page(byUpdated(["OPEN"]), f.openCursor, ["number", "updatedAt"]);
					}
					if (f.withClosed === "true") {
						repository.closed = page(byUpdated(["MERGED", "CLOSED"]), f.closedCursor, [
							"number",
							"updatedAt",
							"closedAt",
							"mergedAt",
						]);
					}
					print({ data: { rateLimit, repository } });
				}
				if (
					homeDetails &&
					[...f.query.matchAll(/\bp(\d+): pullRequest\(number: \d+\)/g)].some(([, n]) =>
						(s.homeDetailsFail ?? []).includes(Number(n)),
					)
				) {
					fail("gh: HTTP 502: Bad Gateway (https://api.github.com/graphql)");
				}
				// r<i>: repository(owner: "o", name: "n") { p<n>: pullRequest(number: <n>) { ...F } … }
				const data = { rateLimit };
				const errors = [];
				const heads = [...f.query.matchAll(/\b(r\d+): repository\(owner: ("[^"]*"), name: ("[^"]*")\)/g)];
				for (const [k, m] of heads.entries()) {
					const [, alias, owner, name] = m;
					// This repo's PR aliases: up to the next repo (or the fragment).
					const body = f.query.slice(m.index, heads[k + 1]?.index ?? f.query.indexOf("fragment F"));
					const r =
						homeRepo(JSON.parse(owner), JSON.parse(name)) ??
						reviewPrsAsHome(JSON.parse(owner), JSON.parse(name));
					if (!r) {
						data[alias] = null;
						errors.push({ type: "NOT_FOUND", path: [alias], message: `Could not resolve to a Repository with the name '${JSON.parse(owner)}/${JSON.parse(name)}'.` });
						continue;
					}
					data[alias] = {};
					const nulls = Object.entries(s.homeDetailsNull ?? {}).find(
						([k]) => k.toLowerCase() === `${JSON.parse(owner)}/${JSON.parse(name)}`.toLowerCase(),
					)?.[1] ?? [];
					for (const [, n] of body.matchAll(/p(\d+): pullRequest\(number: \d+\)/g)) {
						const pr = nulls.includes(Number(n)) ? undefined : r.prs.find((p) => p.number === Number(n));
						data[alias][`p${n}`] = pr ?? null;
						if (!pr) errors.push({ type: "NOT_FOUND", path: [alias, `p${n}`], message: `Could not resolve to a PullRequest with the number of ${n}.` });
					}
				}
				if (errors.length) {
					writeOut(`${JSON.stringify({ data, errors })}\n`);
					fail(`gh: ${errors[0].message}`);
				}
				print({ data });
			}
			// Resolving: mutation($id: ID!) { (un)resolveReviewThread(input: …) }.
			const mutation = /^mutation\(\$id: ID!\) \{ (resolveReviewThread|unresolveReviewThread)\(/.exec(
				f.query ?? "",
			)?.[1];
			if (mutation) {
				const gqlFail = (type, message) => graphqlFail(mutation, [{ type, message }]);
				const place = threadPlace(f.id);
				if (!place) {
					gqlFail("NOT_FOUND", `Could not resolve to a node with the global id of '${f.id}'`);
				}
				const resolve = mutation === "resolveReviewThread";
				const failing = failNextFor("resolve");
				const forbidden = `${s.user.login} does not have permission to ${resolve ? "resolve" : "unresolve"} this review thread.`;
				if (failing?.status === 403) gqlFail("FORBIDDEN", forbidden);
				if (failing && !failing.afterWrite) failAs(failing, mutation);
				const allowed = resolve
					? place.node.viewerCanResolve !== false || place.node.isResolved
					: place.node.viewerCanUnresolve !== false || !place.node.isResolved;
				if (!allowed) gqlFail("FORBIDDEN", forbidden);
				const t = s.prs[place.n].graphql.reviewThreads[place.i];
				t.isResolved = resolve;
				// GitHub's own: who can resolve can unresolve, and the other way.
				const can = t.viewerCanResolve !== false || t.viewerCanUnresolve !== false;
				if (can) {
					t.viewerCanResolve = !resolve;
					t.viewerCanUnresolve = resolve;
				}
				save();
				if (failing) failAs(failing, mutation);
				print({ data: { [mutation]: { thread: { id: f.id, isResolved: resolve } } } });
			}
			// One thread's summary by id, and its PR (a write's re-read).
			if (/node\(id: \$id\) \{\s*\.\.\. on PullRequestReviewThread \{/.test(f.query)) {
				await delay("thread", s.threadDelayMs);
				const place = threadPlace(f.id);
				if (!place) {
					writeOut(
						`${JSON.stringify({ data: { node: null }, errors: [{ type: "NOT_FOUND", path: ["node"], message: `Could not resolve to a node with the global id of '${f.id}'` }] })}\n`,
					);
					fail(`gh: Could not resolve to a node with the global id of '${f.id}'`);
				}
				print({
					data: {
						node: {
							...summarize(place.node),
							pullRequest: {
								number: Number(place.n),
								repository: { nameWithOwner: s.nameWithOwner ?? "acme/widget" },
							},
						},
					},
				});
			}
			// The rest of one review's comments (--head reviewed): node(id) {
			// ... on PullRequestReview { comments(first: 100, after: $endCursor) } },
			// from reviewComments (the whole list; the review node holds page 1).
			if (/node\(id: \$id\) \{\s*\.\.\. on PullRequestReview \{/.test(f.query)) {
				const all = s.reviewComments?.[f.id];
				if (!all) {
					print({
						data: { node: null },
						errors: [{ type: "NOT_FOUND", path: ["node"] }],
					});
				}
				const size = s.pageSize ?? 100;
				const start = f.endCursor ? Number(f.endCursor.replace("cursor:", "")) : 0;
				const end = start + size;
				const hasNextPage = end < all.length;
				print({
					data: {
						node: {
							comments: {
								pageInfo: {
									hasNextPage,
									endCursor: hasNextPage ? `cursor:${end}` : null,
								},
								nodes: all.slice(start, end),
							},
						},
					},
				});
			}
			// The rest of threads' comments, a page each by alias:
			// t<i>: node(id: "…") { … comments(first: 100, after: "cursor:<n>") }.
			const aliased = [
				...f.query.matchAll(
					/(t\d+): node\(id: "([^"]*)"\) \{ \.\.\. on PullRequestReviewThread \{ comments\(first: 100(?:, after: "([^"]*)")?\)/g,
				),
			];
			if (aliased.length) {
				await delay("comments", s.commentsDelayMs);
				const text = f.query.includes("bodyHTML");
				const data = {};
				const errors = [];
				for (const [, alias, id, after] of aliased) {
					const node = threadById(id);
					if (!node) {
						data[alias] = null;
						errors.push({
							type: "NOT_FOUND",
							path: [alias],
							message: `Could not resolve to a node with the global id of '${id}'`,
						});
						continue;
					}
					const all = commentTexts(node).map((c) => (text ? c : summaryOf(c)));
					const start = after ? Number(after.replace("cursor:", "")) : 0;
					data[alias] = { comments: commentPage(all, start) };
				}
				if (errors.length) {
					writeOut(`${JSON.stringify({ data, errors })}\n`);
					fail(`gh: ${errors[0].message}`);
				}
				print({ data });
			}
			// Threads' comments by node id (any PR's threads), their text
			// included: the first page of each (commentPageSize).
			const byIds = /nodes\(ids: \[([^\]]*)\]\)/.exec(f.query);
			if (byIds) {
				await delay("threadContent", s.threadContentDelayMs);
				await delay("comments", s.commentsDelayMs);
				const ids = [...byIds[1].matchAll(/"([^"]*)"/g)].map((m) => m[1]);
				const nodes = ids.map((id) => {
					const node = threadById(id);
					if (!node) return null;
					const all = commentTexts(node);
					return {
						id,
						comments: {
							totalCount: node.comments?.totalCount ?? all.length,
							...commentPage(all, 0),
						},
					};
				});
				const missing = ids.flatMap((id, i) => (nodes[i] ? [] : [[id, i]]));
				if (missing.length) {
					// Like GitHub: the data, an error per missing node, and gh exits 1.
					writeOut(
						`${JSON.stringify({
							data: { nodes },
							errors: missing.map(([id, i]) => ({
								type: "NOT_FOUND",
								path: ["nodes", i],
								locations: [{ line: 1, column: 9 }],
								message: `Could not resolve to a node with the global id of '${id}'`,
							})),
						})}\n`,
					);
					fail(
						`gh: Could not resolve to a node with the global id of '${missing[0][0]}'`,
					);
				}
				print({ data: { nodes } });
			}
			// The timeline, a page by position (`skip`).
			if (/timelineItems\(first: \d+, skip: \$skip/.test(f.query)) {
				if (!pr0()) notFound(f.number);
				await delay("timeline", s.timelineDelayMs);
				const all = pr0().graphql?.timelineItems ?? [];
				const size = Number(/timelineItems\(first: (\d+)/.exec(f.query)[1]);
				const skip = Number(f.skip ?? 0);
				// A test can make the list change between the pages' reads.
				// Counted but not listed (GitHub's caps, items the token can't see).
				const counted = all.length + (s.timelineUnlisted ?? 0);
				const count = s.timelineCountDrift ? counted + skip : counted;
				print({
					data: {
						repository: {
							pullRequest: {
								commits: {
									totalCount:
										pr0().graphql?.commitCount ??
										all.filter((n) => n.__typename === "PullRequestCommit").length,
								},
								timelineItems: {
									filteredCount: count,
									nodes: all.slice(skip, skip + size),
								},
							},
						},
					},
				});
			}
			const conn = /(\w+)\((?:first: \d+, after: \$endCursor|last: \d+)\)/.exec(
				f.query,
			)?.[1];
			// A connection's last page (`last: N`), not one after a cursor.
			const fromEnd = f.query.includes(`${conn}(last: `);
			const pr = s.prs[f.number];
			// One commit's checks: object(oid) { ... statusCheckRollup { contexts } }.
			if (conn === "contexts") {
				// Else the head of a PR: its statusCheckRollup (the verdict's pages).
				const headOf = Object.values(s.prs).find((p) => p.view?.headRefOid === f.oid);
				const commit =
					s.commits?.[f.oid] ?? (headOf ? { contexts: headOf.view.statusCheckRollup ?? [] } : undefined);
				if (commit === undefined) {
					print({ data: { repository: { object: null } } });
				}
				if (commit.contexts === null) {
					print({ data: { repository: { object: { statusCheckRollup: null } } } });
				}
				const all = checkContexts(commit.contexts ?? [], f.query.includes("isRequired"));
				const size = s.pageSize ?? 100;
				const start = f.endCursor ? Number(f.endCursor.replace("cursor:", "")) : 0;
				const end = start + size;
				const hasNextPage = end < all.length;
				print({
					data: {
						repository: {
							object: {
								statusCheckRollup: {
									contexts: {
										pageInfo: {
											hasNextPage,
											endCursor: hasNextPage ? `cursor:${end}` : null,
										},
										nodes: all.slice(start, end),
									},
								},
							},
						},
					},
				});
			}
			if (!["reviewThreads", "comments", "reviews", "commits"].includes(conn)) {
				unsupported();
			}
			if (!pr) notFound(f.number);
			let all = pr.graphql?.[conn] ?? [];
			if (conn === "reviews") all = all.map((r, i) => withUrl(f.number, r, i));
			if (conn === "reviewThreads") {
				await delay("threads", s.threadsDelayMs);
				const raw = all;
				all = threadNodes(f.number, raw).filter((_, k) => !allRemoved(raw[k]) && !hiddenThread(raw[k]));
				// Only the fields asked for: a summary has no comment text, and
				// lists a thread's first page of comments (commentPageSize);
				// with the text (a new thread's read, findNewThread), each
				// comment as a content read has it.
				if (!f.query.includes("bodyHTML")) all = all.map(summarize);
				else {
					all = all.map((t) => ({
						...summarize(t),
						comments: {
							totalCount: t.comments?.totalCount ?? commentTexts(t).length,
							...commentPage(commentTexts(t), 0),
						},
					}));
				}
			}
			const size = s.pageSize ?? 100;
			// Review threads' `last: N` as GitHub serves it: the newest N.
			const last =
				conn === "reviewThreads" && fromEnd
					? Number(String(f.query).match(/reviewThreads\(last: (\d+)\)/)?.[1] ?? size)
					: size;
			const start = fromEnd
				? Math.max(0, all.length - last)
				: f.endCursor
					? Number(f.endCursor.replace("cursor:", ""))
					: 0;
			const end = start + size;
			const hasNextPage = !fromEnd && end < all.length;
			print({
				data: {
					repository: {
						pullRequest: {
							[conn]: {
								totalCount: all.length,
								pageInfo: {
									hasNextPage,
									endCursor: hasNextPage ? `cursor:${end}` : null,
								},
								nodes: all.slice(start, end),
							},
						},
					},
				},
			});
			break;
		}
	}
}
