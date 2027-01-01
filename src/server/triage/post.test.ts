import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFileAtomic } from "../../../test/fake-gh/atomic.mjs";
import {
	letThrough,
	prView,
	release,
	type Scenario,
} from "../../../test/fake-gh/scenario.js";
import { GIT_TEST_TIMEOUTS } from "../../../test/git-fixture.js";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture.js";
import { dimension, itemId } from "../../../test/triage.js";
import { asksBody } from "../../shared/asksBody.js";
import { DEFAULT_PREP_PROMPT, type PathInput } from "../../shared/triage.js";
import { keepRequest, keepsSettled, keepWaits } from "../attention/handoff.js";
import { clonePath } from "../clone.js";
import { WriteRefusedError } from "../errors.js";
import { markerFor } from "../marker.js";
import { newEvent, type TriageEvent } from "../review/events.js";
import { RefStore } from "../review/refStore.js";
import { ReviewService } from "../review/reviews.js";
import { Session } from "../session.js";
import { slugify } from "../slug.js";
import { writeWaits } from "../threadWrites.js";
import { postTiming, TriagePostError } from "./post.js";
import {
	type ReviewTriage,
	TriageHeadError,
	TriagePinnedError,
	TriageRefusedError,
} from "./review.js";
import { TriageStore } from "./store.js";

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const AGENT = { name: "claude", version: "1.0.0" };
const VIEWER = slugify("Octo_Cat");
const user = (login: string) => ({ login, __typename: "User" });

describe("a path's post, through the session and the fake gh", () => {
	let pr: PrFixture;
	let session: Session;
	let triage: ReviewTriage;
	let now: number;
	let ids = 0;
	const real = { ...postTiming };
	const sleeps = { write: writeWaits.sleep, keep: keepWaits.sleep };

	const scenario = (
		over: Partial<Scenario> = {},
		view: Record<string, unknown> = {},
		reviews: unknown[] = [],
	) =>
		pr.scenario({
			prs: {
				12: {
					view: prView({
						headRefOid: pr.head(),
						baseRefName: "main",
						...view,
					}),
					graphql: { reviewThreads: [], reviews, comments: [] },
				},
			},
			...over,
		});
	const file = () => process.env.CRB_FAKE_GH ?? "";
	const read = () => JSON.parse(readFileSync(file(), "utf8")) as Scenario;
	/** Sets scenario fields, keeping what the fake gh stored (its writes). */
	const tweak = (edit: (s: Scenario) => void) => {
		const s = read();
		edit(s);
		writeFileAtomic(file(), JSON.stringify(s, null, "\t"));
	};
	const stored = () =>
		(read().prs[12]?.graphql?.reviews ?? []) as {
			state: string;
			body: string;
			commit: { oid: string };
		}[];
	const logged = (line: RegExp) =>
		pr
			.ghLog()
			.split("\n")
			.filter((l) => line.test(l)).length;
	const posts = () =>
		logged(/^api -X POST repos\/acme\/widget\/pulls\/12\/reviews /);
	const lists = () =>
		logged(/^api repos\/acme\/widget\/pulls\/12\/reviews --paginate/);
	const writes = () => read().requestWrites ?? [];
	/** The hand-offs' requests sent, and the reads of who is asked. */
	const requests = () => logged(/requested_reviewers/);
	const pulls = () => logged(/^api repos\/acme\/widget\/pulls\/12$/);

	const of = (s: Session): ReviewTriage => {
		if (!s.triage) throw new Error("no triage");
		return s.triage;
	};
	const open = async () => {
		session = await Session.open(pr.arg, process.cwd());
		triage = of(session);
	};
	const store = () =>
		new TriageStore(
			new RefStore(clonePath("acme", "widget")),
			session.id,
			VIEWER,
		);
	const events = async (type?: TriageEvent["type"]) =>
		((await store().events()) as TriageEvent[]).filter(
			(e) => !type || e.type === type,
		);
	const clientId = () => `tri.${itemId(500 + ids++)}`;
	/** Adds an ask of the reviewer's; its id and text, as the page sends it. */
	const ask = async (text: string) => {
		const view = await triage.edit({
			head: pr.head(),
			analysis: null,
			target: { kind: "ask" },
			added: true,
			value: text,
		});
		const { id, text: shown } = view.asks.at(-1) ?? { id: "", text: null };
		return { id, text: shown?.value ?? "" };
	};
	const press = (
		path: PathInput["path"],
		asks: PathInput["asks"],
		more: Partial<PathInput> = {},
	): PathInput => ({
		head: pr.head(),
		path,
		...(asks ? { asks, clientId: clientId() } : {}),
		...more,
	});
	const failure = (p: Promise<unknown>) =>
		p.then(
			(value) => {
				throw new Error(`not refused: ${JSON.stringify(value)}`);
			},
			(e: unknown) => e as Error & { code?: string },
		);
	/** The path stored by a crb that stopped right after, `ageMs` ago. */
	const leftBehind = async (input: PathInput, ageMs = 0) => {
		const { head, path, asks = [], clientId = "" } = input;
		await store().append(() => ({
			summary: "crb: triage path",
			events: [
				newEvent("triage-path", VIEWER, {
					head,
					path,
					post: {
						clientId,
						asks,
						next: path === "send-back" ? "author" : "kept",
					},
				}),
			],
		}));
		now += ageMs;
	};
	/** The review such a crb posted before it stopped, as GitHub has it. */
	const landed = (input: PathInput) =>
		session.submitVerdict({
			clientId: input.clientId ?? "",
			event: input.path === "send-back" ? "REQUEST_CHANGES" : "COMMENT",
			body: asksBody(input.asks ?? [], null),
			commit: input.head,
			attemptedAt: new Date().toISOString(),
			retry: false,
		});
	/** A crb that starts again: it knows only what is in the refs and on GitHub. */
	const restart = async () => {
		await session.close();
		await open();
	};
	/** Reads until the post settled. */
	const settles = (state: string) =>
		vi.waitFor(async () => {
			const { path } = await triage.read();
			expect(path?.post?.state).toBe(state);
		}, 20_000);
	/** The reviewer's Approve from before, as GitHub lists it. */
	const approved = () => ({
		author: user("Octo_Cat"),
		state: "APPROVED",
		submittedAt: "2026-01-03T00:00:00Z",
		commit: { oid: pr.head() },
		body: "",
	});
	const states = () => stored().map((r) => r.state);
	type Listed = Record<string, unknown>;
	/** Changes the reviews GitHub lists. */
	const relist = (edit: (reviews: Listed[]) => Listed[]) =>
		tweak((s) => {
			const graphql = s.prs[12]?.graphql;
			if (!graphql) throw new Error("no graphql");
			graphql.reviews = edit((graphql.reviews ?? []) as Listed[]);
		});
	/** A Prepare whose turn-keeping waits, until `wake`, for GitHub to drop the request. */
	const keeping = async () => {
		const wakes: (() => void)[] = [];
		keepWaits.sleep = () => new Promise((done) => wakes.push(done));
		scenario(
			{ dropRequestOnComment: 3 },
			{ reviewRequests: [user("Octo_Cat")] },
		);
		const a = await ask("A");
		await triage.choose(press("prepare", [a]));
		await vi.waitFor(() => expect(wakes).toHaveLength(1), 20_000);
		return {
			a,
			wake: () => {
				keepWaits.sleep = async () => {};
				for (const done of wakes) done();
			},
		};
	};
	/** The reviewer approves on the head, from the verdict card. */
	const approve = () =>
		session.submitVerdict({
			clientId: `later-${++ids}`,
			event: "APPROVE",
			commit: pr.head(),
			attemptedAt: new Date().toISOString(),
			retry: false,
		});
	/** The page's poll until the post settled, the wait between looks over each time. */
	const polls = (state: string) =>
		vi.waitFor(async () => {
			now += real.againMaxMs;
			await triage.revision();
			expect((await triage.read()).path?.post?.state).toBe(state);
		}, 20_000);
	const questions = async () =>
		((await session.agent?.threads()) ?? [])
			.filter((t) => t.anchor.subject === "review")
			.flatMap((t) => t.messages.map((m) => m.text));

	beforeEach(async () => {
		writeWaits.sleep = async () => {};
		keepWaits.sleep = async () => {};
		now = Date.now();
		postTiming.now = () => now;
		vi.spyOn(console, "warn").mockImplementation(() => {});
		pr = createPrFixture();
		scenario();
		await open();
	});
	afterEach(async () => {
		await keepsSettled();
		writeWaits.sleep = sleeps.write;
		keepWaits.sleep = sleeps.keep;
		Object.assign(postTiming, real);
		vi.restoreAllMocks();
		await pr.cleanup();
	});

	describe("Send Back", () => {
		it("posts the asks as one Request changes on the head, escaped, and records the path, then the review", async () => {
			const asks = [
				await ask("Return List<String>, @octo-author"),
				await ask("<script>x</script> <!-- hidden"),
			];
			const answer = await triage.choose(press("send-back", asks));
			expect(stored()).toHaveLength(1);
			expect(stored()[0]).toMatchObject({
				state: "CHANGES_REQUESTED",
				commit: { oid: pr.head() },
			});
			const body = stored()[0]?.body ?? "";
			expect(body).toMatch(
				/^1\. Return List\\<String>, @octo-author\n2\. <script>x<\/script> \\<!-- hidden\n\n<!-- crb:v1 id=tri\.\w{26} -->$/,
			);
			const url = expect.stringContaining("#pullrequestreview-");
			expect(answer).toMatchObject({
				review: { url },
				view: {
					landing: "overview",
					path: { path: "send-back", post: { state: "posted", url } },
				},
			});
			expect(answer.asked).toBeUndefined();
			const [path, posted] = (await events()).slice(-2);
			expect(path).toMatchObject({
				type: "triage-path",
				by: "human",
				post: { asks, next: "author" },
			});
			expect(posted).toMatchObject({
				type: "triage-posted",
				review: "PRR_12_0",
			});
		});

		it("an ask's link to path:line posts as GitHub's permanent link on that head, as the page's Preview has it", async () => {
			const head = pr.moveHead({ "new file.ts": "a\n", "a.txt": null });
			scenario();
			await session.close();
			await open();
			const asks = [
				await ask("Test [the start](<new file.ts:1>)"),
				await ask("Keep [this](a.txt:1), as `[this](a.txt:1)`"),
			];
			const there = await triage.files();
			expect(there.head).toBe(head);
			expect(there.files).toContain("new file.ts");
			expect(there.files).not.toContain("a.txt");
			await triage.choose(press("send-back", asks));
			const body = stored()[0]?.body ?? "";
			const { owner, repo, number } = session.prMeta();
			const files = new Set(there.files);
			expect(
				body.startsWith(
					asksBody(asks, { owner, repo, number, commit: head, files }),
				),
			).toBe(true);
			expect(body).toContain(
				`1. Test [the start](https://github.com/acme/widget/blob/${head}/new%20file.ts#L1)\n`,
			);
			expect(body).toContain("2. Keep this (a.txt:1), as `[this](a.txt:1)`");
			// The ref keeps the reviewer's own words.
			const posts = (await events()).filter((e) => e.type === "triage-path");
			expect(posts.at(-1)).toMatchObject({ post: { asks } });
		});

		it("posts what the page showed, cleaned, over the text the ref has", async () => {
			const { id } = await ask("Old words");
			await triage.choose(
				press("send-back", [{ id, text: " New\u202e words\n" }]),
			);
			expect(stored()[0]?.body).toMatch(/^1\. New words\n\n<!--/);
			expect((await events("triage-path"))[0]).toMatchObject({
				post: { asks: [{ id, text: "New words" }] },
			});
		});

		it("refuses what isn't the page's to post, and writes nothing", async () => {
			const head = pr.head();
			const check = await triage.set(
				{
					head,
					base: pr.mergeBase,
					summary: "Adds a thing.",
					dimensions: [dimension("blast-radius", 4)],
					value: [{ title: "Fast", details: "", sources: [] }],
					safety: [],
					asks: [{ text: "Theirs" }],
					recommendation: { path: "prepare", reason: "Large" },
				},
				AGENT,
			);
			expect(check.stored).toBe(true);
			const { analysis, asks } = await triage.read();
			const theirs = { id: asks[0]?.id ?? "", text: "Theirs" };
			const mine = await ask("Mine");
			const removed = await ask("Removed");
			for (const target of [removed, theirs]) {
				await triage.edit({
					head,
					analysis: analysis?.id ?? null,
					target: { kind: "ask", id: target.id },
					removed: true,
				});
			}
			const tip = await triage.revision();
			for (const bad of [
				[],
				[removed],
				[theirs],
				[{ id: itemId(1), text: "Nobody's" }],
				[{ id: analysis?.value[0]?.id ?? "", text: "Evidence" }],
				[mine, mine],
				[{ ...mine, text: " " }],
				[{ ...mine, text: "x".repeat(501) }],
			]) {
				const error = await failure(triage.choose(press("send-back", bad)));
				expect(error, JSON.stringify(bad)).toBeInstanceOf(TriageRefusedError);
			}
			const { clientId: _, ...bare } = press("send-back", [mine]);
			expect(await failure(triage.choose(bare))).toBeInstanceOf(
				TriageRefusedError,
			);
			expect(await triage.revision()).toBe(tip);
			expect(posts()).toBe(0);
			// Brought back, it is the page's again.
			await triage.edit({
				head,
				analysis: analysis?.id ?? null,
				target: { kind: "ask", id: theirs.id },
				restored: true,
			});
			await triage.choose(press("send-back", [theirs, mine]));
			expect(posts()).toBe(1);
		});

		it("an ask the agent only suggests back is not posted", async () => {
			const head = pr.head();
			const input = {
				base: pr.mergeBase,
				head,
				summary: "Adds a thing.",
				dimensions: [dimension("blast-radius", 4)],
				value: [],
				safety: [],
				asks: [{ text: "Add a test" }],
				recommendation: { path: "prepare" as const, reason: "Large" },
			};
			const first = await triage.set(input, AGENT);
			const id = (await triage.read()).asks[0]?.id ?? "";
			const target = { kind: "ask" as const, id };
			await triage.edit({
				head,
				analysis: first.analysis ?? null,
				target,
				removed: true,
			});
			const again = await triage.set(
				{
					...input,
					summary: "Adds another.",
					asks: [{ id, text: "Add a test" }],
					suggestions: [{ target, field: "presence", why: "Still missing" }],
				},
				AGENT,
			);
			expect(again.stored, JSON.stringify(again)).toBe(true);
			expect((await triage.read()).asks[0]?.addBack).toBeDefined();
			const error = await failure(
				triage.choose(press("send-back", [{ id, text: "Add a test" }])),
			);
			expect(error).toBeInstanceOf(TriageRefusedError);
			expect(posts()).toBe(0);
		});

		it("on another head, or a pinned, as-of, viewer's or finished review, posts nothing", async () => {
			const mine = await ask("Mine");
			const tip = await triage.revision();
			expect(
				await failure(
					triage.choose(press("send-back", [mine], { head: "1".repeat(40) })),
				),
			).toBeInstanceOf(TriageHeadError);
			// `--head` finds the head among the PR's commits.
			const oid = pr.head();
			tweak((s) => {
				const graphql = s.prs[12]?.graphql;
				if (!graphql) throw new Error("no graphql");
				graphql.commits = [
					{ commit: { oid, committedDate: "2026-01-01T00:00:00Z" } },
				];
			});
			const pinned = await Session.open(pr.arg, process.cwd(), undefined, {
				head: { kind: "sha", prefix: pr.head() },
			});
			expect(
				await failure(of(pinned).choose(press("send-back", [mine]))),
			).toBeInstanceOf(TriagePinnedError);
			const other = await Session.open(pr.arg, process.cwd(), undefined, {
				viewer: "someone-else",
			});
			expect(other.triage).toBeNull();
			for (const state of ["MERGED", "CLOSED"]) {
				scenario({}, { state });
				await restart();
				for (const path of ["send-back", "prepare"] as const) {
					expect(
						await failure(triage.choose(press(path, [mine]))),
					).toMatchObject({ name: "TriagePostError", code: "pr-over" });
				}
			}
			expect(await triage.revision()).toBe(tip);
			expect(posts()).toBe(0);
		});

		it("hands the turn on as the verdict card's line does: nobody else asked or withdrawn", async () => {
			scenario({}, { reviewRequests: [user("Octo_Cat"), user("rev2")] });
			const answer = await triage.choose(press("send-back", [await ask("A")]));
			await keepsSettled();
			expect(answer.handoffFailed).toBeUndefined();
			expect(writes()).toEqual([]);
			// The review alone hands it on: nothing is read for it.
			expect(logged(/^api repos\/acme\/widget\/pulls\/12$/)).toBe(0);
		});

		it("over a Prepare still keeping the reviewer's turn: it keeps it no more", async () => {
			const a = await ask("A");
			let wake = () => {};
			keepWaits.sleep = () =>
				new Promise((done) => {
					wake = done;
				});
			// GitHub drops the request some reads after the comment.
			scenario(
				{ dropRequestOnComment: 3 },
				{ reviewRequests: [user("Octo_Cat")] },
			);
			await triage.choose(press("prepare", [a]));
			await triage.choose(press("send-back", [a]));
			wake();
			await keepsSettled();
			expect(states()).toEqual(["COMMENTED", "CHANGES_REQUESTED"]);
			expect(writes()).toEqual([]);
		});
	});

	describe("Send Back over a Prepare still keeping the reviewer's turn", () => {
		it("its answer lost, but landed: the turn is kept no more", async () => {
			const { a, wake } = await keeping();
			tweak((s) => {
				s.failNext = { op: "verdict", status: 502, afterWrite: true };
			});
			await triage.choose(press("send-back", [a]));
			wake();
			await keepsSettled();
			expect(states()).toEqual(["COMMENTED", "CHANGES_REQUESTED"]);
			expect(writes()).toEqual([]);
		});

		it("refused: it goes on being kept", async () => {
			const { a, wake } = await keeping();
			tweak((s) => {
				s.failNext = { op: "verdict", status: 422 };
			});
			await failure(triage.choose(press("send-back", [a])));
			wake();
			await keepsSettled();
			expect(writes()).toMatchObject([
				{ method: "POST", reviewers: ["Octo_Cat"] },
			]);
		});

		it("refused, the PR merged meanwhile: what goes on reads anew, and asks for nobody", async () => {
			const { a, wake } = await keeping();
			tweak((s) => {
				s.hold = ["verdict"];
				// GitHub refuses it: a review of theirs is pending.
				s.prs[12]?.graphql?.reviews?.push({
					author: user("Octo_Cat"),
					state: "PENDING",
					body: "",
				});
			});
			const sending = failure(triage.choose(press("send-back", [a])));
			await vi.waitFor(() => expect(posts()).toBe(2), 20_000);
			// The keep's last read finds the request dropped, and it waits from
			// there on. Each read before it saves the scenario too: one still out
			// would put the PR back to open under the edit below.
			expect(read().requestDrops).toHaveLength(1);
			wake();
			await vi.waitFor(
				() => expect(read().requestDrops).toHaveLength(0),
				20_000,
			);
			await triage.read();
			tweak((s) => {
				const view = s.prs[12]?.view as Record<string, unknown>;
				view.state = "MERGED";
			});
			release(file(), "verdict");
			expect(await sending).toMatchObject({ code: "pending-review" });
			await keepsSettled();
			expect(requests()).toBe(0);
		});

		it("in doubt, then never landed: no read asks for them again; the next Prepare does", async () => {
			const { a, wake } = await keeping();
			tweak((s) => {
				s.failNext = { op: "verdict", status: 502 };
			});
			expect(
				await failure(triage.choose(press("send-back", [a]))),
			).toMatchObject({ code: "triage-in-doubt" });
			wake();
			await keepsSettled();
			await polls("failed");
			await restart();
			const { path, unfinished } = await triage.read();
			await keepsSettled();
			expect(requests()).toBe(0);
			// Its turn is said to be left undone, beside the Send Back that
			// failed since, and pressing again keeps it.
			expect(path).toMatchObject({ path: "send-back" });
			expect(path?.post?.state).toBe("failed");
			expect(unfinished).toBe(true);
			expect(await triage.forAgent()).not.toHaveProperty("unfinished");
			const answer = await triage.choose({ head: pr.head(), path: "prepare" });
			expect(answer.view?.unfinished).toBeUndefined();
			await keepsSettled();
			expect(answer.handoffFailed).toBeUndefined();
			expect(writes()).toMatchObject([
				{ method: "POST", reviewers: ["Octo_Cat"] },
			]);
			await triage.choose({ head: pr.head(), path: "prepare" });
			await keepsSettled();
			expect(requests()).toBe(1);
		});

		it("in doubt with no turn being kept: no Prepare is left undone", async () => {
			const a = await ask("A");
			await triage.choose(press("prepare", [a]));
			await keepsSettled();
			tweak((s) => {
				s.failNext = { op: "verdict", status: 502 };
			});
			await failure(triage.choose(press("send-back", [a])));
			const [prepared] = await events("triage-posted");
			expect(prepared).toBeDefined();
			expect(await events("triage-posted")).toHaveLength(1);
		});

		it("a keep that starts while it is out (a reply's) stops with it", async () => {
			const a = await ask("A");
			tweak((s) => {
				s.hold = ["verdict"];
			});
			const sending = triage.choose(press("send-back", [a]));
			await vi.waitFor(() => expect(posts()).toBe(1), 20_000);
			const before = pulls();
			const ref = { owner: "acme", repo: "widget", number: 12 };
			void keepRequest(ref, "Octo_Cat");
			await vi.waitFor(() => expect(pulls()).toBe(before + 1), 20_000);
			await triage.read();
			release(file(), "verdict");
			await sending;
			await keepsSettled();
			expect(requests()).toBe(0);
		});

		it.each([
			["the review goes after it, and takes them out again", 0],
			["too slow, the review isn't sent, and they stay asked", 25_000],
		])("the keep's request already on its way: %s", async (_, age) => {
			const a = await ask("A");
			tweak((s) => {
				s.hold = ["requested_reviewers"];
			});
			await triage.choose(press("prepare", [a]));
			await vi.waitFor(() => expect(requests()).toBe(1), 20_000);
			const sending = triage.choose(press("send-back", [a])).then(
				() => "posted",
				(e: { code?: string }) => e.code,
			);
			await vi.waitFor(
				async () => expect(await events("triage-path")).toHaveLength(2),
				20_000,
			);
			for (let i = 0; i < 3; i++) await triage.read();
			// Only the Prepare's: the review waits for the request.
			expect(posts()).toBe(1);
			now += age;
			release(file(), "requested_reviewers");
			expect(await sending).toBe(age ? "triage-not-sent" : "posted");
			await keepsSettled();
			expect(requests()).toBe(1);
			expect(states()).toEqual(
				age ? ["COMMENTED"] : ["COMMENTED", "CHANGES_REQUESTED"],
			);
			const asked = JSON.stringify(read().prs[12]?.view?.reviewRequests);
			expect(asked.includes("Octo_Cat")).toBe(age > 0);
		});
	});

	describe("once", () => {
		it("a double press and a resend while the first is out post once, and get its answer", async () => {
			const input = press("send-back", [await ask("A")]);
			tweak((s) => {
				s.hold = ["verdict"];
			});
			const first = triage.choose(input);
			await vi.waitFor(() => expect(posts()).toBe(1), 20_000);
			const second = triage.choose(input);
			// A read meanwhile: posting, and never looked for.
			expect((await triage.read()).path?.post).toEqual({
				state: "posting",
				clientId: input.clientId,
			});
			release(file(), "verdict");
			expect(await second).toEqual(await first);
			expect(await triage.choose(input)).toMatchObject({
				review: (await first).review,
			});
			expect(posts()).toBe(1);
			expect(lists()).toBe(0);
			expect(stored()).toHaveLength(1);
			expect(await events("triage-path")).toHaveLength(1);
			expect(await events("triage-posted")).toHaveLength(1);
		});

		it("two tabs pressing at once: the same asks post once, others post their own", async () => {
			const [a, b] = [await ask("A"), await ask("B")];
			const [one, two] = await Promise.all([
				triage.choose(press("send-back", [a])),
				triage.choose(press("send-back", [a])),
			]);
			expect(two?.review).toEqual(one?.review);
			expect(posts()).toBe(1);
			await triage.choose(press("send-back", [a, b]));
			expect(posts()).toBe(2);
		});

		it("the same asks again, another path chosen since: nothing posts, the path is this one again", async () => {
			const a = await ask("A");
			const first = await triage.choose(press("send-back", [a]));
			await triage.choose({ head: pr.head(), path: "quick" });
			expect((await triage.read()).landing).toBe("files");
			const again = await triage.choose(press("send-back", [a]));
			expect(again.review).toEqual(first.review);
			expect(again.view).toMatchObject({
				landing: "overview",
				path: { path: "send-back", post: { state: "posted" } },
			});
			expect(posts()).toBe(1);
			const tip = await triage.revision();
			await triage.choose(press("send-back", [a]));
			expect(await triage.revision()).toBe(tip);
		});

		it.each(["send-back", "prepare"] as const)(
			"the same %s after an Approve on the same head posts anew: the old review no longer stands",
			async (path) => {
				const a = await ask("A");
				const input = press(path, [a]);
				const first = await triage.choose(input);
				await approve();
				const again = await triage.choose(press(path, [a]));
				expect(again.review?.url).toEqual(expect.any(String));
				expect(again.review).not.toEqual(first.review);
				expect(states()).toEqual(
					path === "send-back"
						? ["CHANGES_REQUESTED", "APPROVED", "CHANGES_REQUESTED"]
						: ["COMMENTED", "DISMISSED", "COMMENTED"],
				);
				// The first press's own resend is still answered with its review.
				expect((await triage.choose(input)).review).toEqual(first.review);
				expect(stored()).toHaveLength(3);
			},
		);

		it("the same Send Back after it was dismissed, by a Prepare here or on GitHub, posts anew", async () => {
			const a = await ask("A");
			await triage.choose(press("send-back", [a]));
			await triage.choose(press("prepare", [a]));
			await triage.choose(press("send-back", [a]));
			expect(states()).toEqual(["DISMISSED", "COMMENTED", "CHANGES_REQUESTED"]);
		});

		it("whether the old review stands can't be read: nothing posts", async () => {
			const a = await ask("A");
			await triage.choose(press("send-back", [a]));
			tweak((s) => {
				s.unavailable = { match: "reviews --paginate", times: "always" };
			});
			expect(
				await failure(triage.choose(press("send-back", [a]))),
			).toMatchObject({ code: "triage-posting" });
			expect(posts()).toBe(1);
		});

		it.each(["send-back", "prepare"] as const)(
			"a %s that posted, missing from GitHub's list (it lags): a second tab is answered from the ref",
			async (path) => {
				const a = await ask("A");
				relist(() => [approved()]);
				const first = await triage.choose(press(path, [a]));
				relist(() => [approved()]);
				const second = await triage.choose(press(path, [a]));
				expect(second.review).toEqual(first.review);
				expect(posts()).toBe(1);
			},
		);

		it("one missing from the list that shows a later Approve of the reviewer's: it posts anew", async () => {
			const a = await ask("A");
			await triage.choose(press("send-back", [a]));
			relist(() => [
				{
					...approved(),
					// The fake names one by its place in the list.
					id: "PRR_later",
					submittedAt: new Date(now + 60_000).toISOString(),
				},
			]);
			await triage.choose(press("send-back", [a]));
			expect(posts()).toBe(2);
		});

		it("its marker edited out on GitHub: still the review that is there, while it stands", async () => {
			const a = await ask("A");
			const first = await triage.choose(press("send-back", [a]));
			relist((r) => r.map((x) => ({ ...x, body: "1. A, please" })));
			expect((await triage.choose(press("send-back", [a]))).review).toEqual(
				first.review,
			);
			expect(posts()).toBe(1);
			await approve();
			await triage.choose(press("send-back", [a]));
			expect(states()).toEqual([
				"CHANGES_REQUESTED",
				"APPROVED",
				"CHANGES_REQUESTED",
			]);
		});

		describe("a crb of its own on the same clone", () => {
			/** One that shares nothing with this one but the clone and GitHub: its modules are its own. */
			const another = async () => {
				vi.resetModules();
				const at = await import("../session.js");
				const timing = await import("./post.js");
				const waits = await import("../threadWrites.js");
				timing.postTiming.now = () => now;
				waits.writeWaits.sleep = async () => {};
				const two = await at.Session.open(pr.arg, process.cwd());
				if (!two.triage) throw new Error("no triage");
				return { two, theirs: two.triage };
			};

			it("one whose gh is out: nothing posts beside it, then its review is the answer", async () => {
				const a = await ask("A");
				const { two, theirs } = await another();
				tweak((s) => {
					s.hold = ["verdict"];
				});
				const first = triage.choose(press("send-back", [a]));
				await vi.waitFor(() => expect(posts()).toBe(1), 20_000);
				for (const age of [0, 60_000]) {
					now += age;
					expect(
						await failure(theirs.choose(press("send-back", [a]))),
					).toMatchObject({ code: "triage-posting" });
				}
				release(file(), "verdict");
				const { review } = await first;
				expect((await theirs.choose(press("send-back", [a]))).review).toEqual(
					review,
				);
				expect(posts()).toBe(1);
				await two.close();
			});

			it.each(["the other crb", "this one"])(
				"a resend under the id of a try that failed is timed anew by %s",
				async (who) => {
					// The refs' times and the posts' are one clock here.
					vi.spyOn(Date, "now").mockImplementation(() => now);
					const a = await ask("A");
					const { two, theirs } = await another();
					const input = press("send-back", [a]);
					const [sender, watcher] =
						who === "this one" ? [theirs, triage] : [triage, theirs];
					// The watcher saw the first try end: its own, or one left behind.
					if (who === "this one") {
						tweak((s) => {
							s.failNext = { op: "verdict", status: 502 };
						});
						await failure(triage.choose(input));
					} else await leftBehind(input);
					await vi.waitFor(async () => {
						now += real.againMaxMs;
						expect((await watcher.read()).path?.post?.state).toBe("failed");
					}, 20_000);
					const before = posts();
					tweak((s) => {
						s.hold = ["verdict"];
					});
					const first = sender.choose(input);
					await vi.waitFor(() => expect(posts()).toBe(before + 1), 20_000);
					letThrough(file(), "verdict");
					expect(
						await failure(watcher.choose(press("send-back", [a]))),
					).toMatchObject({ code: "triage-posting" });
					release(file(), "verdict");
					await first;
					expect(posts()).toBe(before + 1);
					await two.close();
				},
			);

			it("one that posts between this press's look and its write: nothing posts beside it", async () => {
				const a = await ask("A");
				const theirs = press("send-back", [a]);
				const { append } = TriageStore.prototype;
				vi.spyOn(TriageStore.prototype, "append").mockImplementationOnce(
					async function (this: TriageStore, build) {
						await leftBehind(theirs);
						return append.call(this, build);
					},
				);
				expect(
					await failure(triage.choose(press("send-back", [a]))),
				).toMatchObject({ code: "triage-posting" });
				expect(posts()).toBe(0);
				expect(await events("triage-path")).toHaveLength(1);
			});

			it.each([
				["too long after its path, with nobody giving up on it", 25_000, false],
				["at once, but given up on", 0, true],
			])("a press that could send %s doesn't", async (_, age, givenUp) => {
				const input = press("send-back", [await ask("A")]);
				tweak((s) => {
					s.hold = ["verdict"];
				});
				const verdict = approve();
				await vi.waitFor(() => expect(posts()).toBe(1), 20_000);
				const first = failure(triage.choose(input));
				await vi.waitFor(
					async () => expect(await events("triage-path")).toHaveLength(1),
					20_000,
				);
				now += age;
				if (givenUp) {
					await store().append(() => ({
						summary: "crb: triage posted",
						events: [
							newEvent("triage-posted", VIEWER, {
								clientId: input.clientId ?? "",
								failed: "It never reached GitHub",
							}),
						],
					}));
				}
				release(file(), "verdict");
				await verdict;
				expect(await first).toMatchObject({ code: "triage-not-sent" });
				expect(posts()).toBe(1);
				expect((await triage.read()).path?.post?.state).toBe("failed");
				// The same press again sends it.
				await triage.choose(input);
				expect(states()).toEqual(["APPROVED", "CHANGES_REQUESTED"]);
			});

			it("one that waited too long to start its gh, given up on meanwhile: it never starts", async () => {
				const a = await ask("A");
				const { two, theirs } = await another();
				// The reviewer's verdict is out: this press waits for it, its path stored.
				tweak((s) => {
					s.hold = ["verdict"];
				});
				const verdict = approve();
				await vi.waitFor(() => expect(posts()).toBe(1), 20_000);
				const first = failure(triage.choose(press("send-back", [a])));
				await vi.waitFor(
					async () => expect(await events("triage-path")).toHaveLength(1),
					20_000,
				);
				now += real.orphanMs + 1000;
				letThrough(file(), "verdict");
				await theirs.choose(press("send-back", [a]));
				expect(posts()).toBe(2);
				release(file(), "verdict");
				await verdict;
				expect(await first).toMatchObject({ code: "triage-not-sent" });
				expect(posts()).toBe(2);
				expect((await triage.read()).path?.post?.state).toBe("posted");
				await two.close();
			});
		});

		it("another session of this crb posting on the review, however long: nothing posts beside it", async () => {
			const a = await ask("A");
			const elsewhere = of(await Session.open(pr.arg, process.cwd()));
			tweak((s) => {
				s.hold = ["verdict"];
			});
			const first = elsewhere.choose(press("send-back", [a]));
			await vi.waitFor(() => expect(posts()).toBe(1), 20_000);
			for (const age of [0, 2 * real.orphanMs]) {
				now += age;
				expect(
					await failure(triage.choose(press("send-back", [a]))),
				).toMatchObject({ code: "triage-posting" });
			}
			release(file(), "verdict");
			const { review } = await first;
			expect((await triage.choose(press("send-back", [a]))).review).toEqual(
				review,
			);
			expect(posts()).toBe(1);
			expect(await events("triage-posted")).toHaveLength(1);
		});

		it("a press's id sent with other asks is refused", async () => {
			const [a, b] = [await ask("A"), await ask("B")];
			const input = press("send-back", [a]);
			await triage.choose(input);
			expect(
				await failure(triage.choose({ ...input, asks: [b] })),
			).toBeInstanceOf(TriageRefusedError);
			expect(posts()).toBe(1);
		});
	});

	describe("what failed", () => {
		it("a refusal is recorded in one line, the landing as before, and the path can be chosen again", async () => {
			const a = await ask("A");
			await triage.choose({ head: pr.head(), path: "quick" });
			tweak((s) => {
				s.failNext = { op: "verdict", status: 422, message: "Not\n now" };
			});
			const error = await failure(triage.choose(press("send-back", [a])));
			expect(error).toBeInstanceOf(WriteRefusedError);
			expect(await triage.read()).toMatchObject({
				landing: "files",
				path: {
					path: "send-back",
					post: {
						state: "failed",
						error: expect.stringMatching(/^(?:.+: )?Not now$/),
					},
				},
			});
			expect(stored()).toHaveLength(0);
			await triage.choose(press("send-back", [a]));
			expect(stored()).toHaveLength(1);
			expect((await triage.read()).landing).toBe("overview");
		});

		it("a path without asks, too, after a failed post", async () => {
			const a = await ask("A");
			tweak((s) => {
				s.failNext = { op: "verdict", status: 422 };
			});
			await failure(triage.choose(press("prepare", [a])));
			expect(await questions()).toEqual([]);
			await triage.recordPath(pr.head(), "prepare");
			expect(await triage.read()).toMatchObject({
				landing: "files",
				path: { path: "prepare" },
			});
			expect((await triage.read()).path?.post).toBeUndefined();
		});

		it("a pending review and one's own PR: GitHub's refusal, with its code", async () => {
			const a = await ask("A");
			scenario({}, {}, [
				{ author: user("Octo_Cat"), state: "PENDING", body: "" },
			]);
			expect(
				await failure(triage.choose(press("send-back", [a]))),
			).toMatchObject({ code: "pending-review", url: expect.any(String) });
			scenario({}, { author: user("Octo_Cat") });
			expect(
				await failure(triage.choose(press("send-back", [a]))),
			).toMatchObject({ code: "forbidden" });
			expect((await triage.read()).path?.post?.state).toBe("failed");
			expect(stored()).toHaveLength(0);
			// A comment on one's own PR goes; nobody's turn is written.
			await triage.choose(press("prepare", [a]));
			await keepsSettled();
			expect(stored()[0]?.state).toBe("COMMENTED");
			expect(writes()).toEqual([]);
		});

		it("no answer, but it landed: found by its marker, and the press succeeds", async () => {
			const a = await ask("A");
			tweak((s) => {
				s.failNext = { op: "verdict", status: 502, afterWrite: true };
			});
			const answer = await triage.choose(press("send-back", [a]));
			expect(answer.review?.url).toContain("#pullrequestreview-");
			expect(answer.view?.path?.post?.state).toBe("posted");
			expect(posts()).toBe(1);
		});

		it("no answer, and it isn't there yet: in doubt until it can't land any more, then failed", async () => {
			const [a, b] = [await ask("A"), await ask("B")];
			tweak((s) => {
				s.failNext = { op: "verdict", status: 502 };
			});
			expect(
				await failure(triage.choose(press("send-back", [a]))),
			).toMatchObject({ name: "TriagePostError", code: "triage-in-doubt" });
			expect(lists()).toBe(3);
			// Looked for all along; nothing posts beside it, other asks neither.
			now += real.againMs;
			expect((await triage.read()).path?.post).toEqual({
				state: "posting",
				clientId: expect.stringMatching(/^tri\./),
			});
			await vi.waitFor(() => expect(lists()).toBe(4), 20_000);
			expect(
				await failure(triage.choose(press("send-back", [a, b]))),
			).toMatchObject({ code: "triage-posting" });
			expect(await events("triage-posted")).toHaveLength(0);
			await polls("failed");
			expect(posts()).toBe(1);
			await triage.choose(press("send-back", [a, b]));
			expect(states()).toEqual(["CHANGES_REQUESTED"]);
		});

		it("one that lands after its answer was lost and the first looks found none: posted, not failed", async () => {
			const [a, b] = [await ask("A"), await ask("B")];
			const input = press("send-back", [a]);
			tweak((s) => {
				s.failNext = { op: "verdict", status: 502 };
			});
			await failure(triage.choose(input));
			await landed(input);
			await restart();
			await triage.choose(press("send-back", [a, b]));
			const posted = await events("triage-posted");
			expect(posted.map((e) => "review" in e && e.review)).toEqual([
				"PRR_12_0",
				"PRR_12_1",
			]);
		});

		it("an error from before anything was sent is a failure at once", async () => {
			const a = await ask("A");
			vi.spyOn(ReviewService.prototype, "ensurePatchset").mockRejectedValueOnce(
				new Error("disk full"),
			);
			const error = await failure(triage.choose(press("send-back", [a])));
			expect(error.message).toBe("disk full");
			expect(posts()).toBe(0);
			expect((await triage.read()).path?.post).toEqual({
				state: "failed",
				clientId: expect.stringMatching(/^tri\./),
				error: "disk full",
			});
		});

		it("the wait between looks starts short again for the next one in doubt, a press having settled the last", async () => {
			const [a, b] = [await ask("A"), await ask("B")];
			const lose = async () => {
				tweak((s) => {
					s.failNext = { op: "verdict", status: 502 };
				});
				await failure(triage.choose(press("send-back", [a])));
			};
			const looks = async () => {
				const before = lists();
				now += real.againMs;
				await triage.read();
				await vi.waitFor(() => expect(lists()).toBe(before + 1), 20_000);
			};
			await lose();
			// Not there, but it may still land: the next wait is longer.
			await looks();
			now += real.orphanMs;
			await triage.choose(press("send-back", [b]));
			await lose();
			await looks();
		});

		it("a failed one that landed after all is found by the next press, and not posted again", async () => {
			const a = await ask("A");
			const input = press("send-back", [a]);
			tweak((s) => {
				s.failNext = { op: "verdict", status: 502 };
			});
			await failure(triage.choose(input));
			await polls("failed");
			await landed(input);
			await restart();
			const answer = await triage.choose(press("send-back", [a]));
			expect(answer.review?.url).toContain("#pullrequestreview-");
			expect(answer.view?.path?.post?.state).toBe("posted");
			expect(stored()).toHaveLength(1);
		});

		it("GitHub gone: in doubt, looked for once at a time with a growing wait, nothing else posted meanwhile", async () => {
			const [a, b] = [await ask("A"), await ask("B")];
			tweak((s) => {
				s.failNext = { op: "verdict", status: 502, afterWrite: true };
				s.unavailable = { match: "reviews --paginate", times: "always" };
			});
			const error = await failure(triage.choose(press("send-back", [a])));
			expect(error).toBeInstanceOf(TriagePostError);
			expect(error.code).toBe("triage-in-doubt");
			expect((await triage.read()).path?.post).toEqual({
				state: "posting",
				clientId: expect.stringMatching(/^tri\./),
			});
			// Send Back again, the same or not: never beside one in doubt.
			const refused = async (...asks: { id: string; text: string }[]) =>
				expect(
					await failure(triage.choose(press("send-back", asks))),
				).toMatchObject({ code: "triage-posting" });
			await refused(a);
			let before = lists();
			await refused(a, b);
			const aPress = lists() - before;
			expect(posts()).toBe(1);
			// Every read and poll until the wait is over: not one call. A press
			// goes after any look they would have started.
			before = lists();
			for (let i = 0; i < 5; i++) await triage.read();
			await triage.revision();
			await refused(a);
			expect(lists() - before).toBe(aPress);
			before = lists();
			now += real.againMs;
			await Promise.all([triage.read(), triage.read(), triage.revision()]);
			await vi.waitFor(() => expect(lists()).toBeGreaterThan(before), 20_000);
			// GitHub back: the page's poll alone settles it, once the longer wait is over.
			tweak((s) => {
				s.unavailable = undefined;
			});
			await vi.waitFor(async () => {
				now += real.againMaxMs;
				await triage.revision();
				expect(await events("triage-posted")).toHaveLength(1);
			}, 20_000);
			expect((await triage.read()).path?.post?.state).toBe("posted");
			expect(posts()).toBe(1);
		});
	});

	describe("crb stopped", () => {
		it("after the path, nothing sent: in doubt while its gh may still run, then failed", async () => {
			const a = await ask("A");
			const input = press("send-back", [a]);
			await leftBehind(input);
			await restart();
			expect((await triage.read()).path?.post).toEqual({
				state: "posting",
				clientId: input.clientId,
			});
			await vi.waitFor(() => expect(lists()).toBe(1), 20_000);
			// Too young to say: a press waits too, whoever sends it.
			for (const again of [input, press("send-back", [a])]) {
				expect(await failure(triage.choose(again))).toMatchObject({
					code: "triage-posting",
				});
			}
			expect(await events("triage-posted")).toHaveLength(0);
			now += real.orphanMs + real.againMaxMs;
			await settles("failed");
			expect(posts()).toBe(0);
			// The resend then posts it, under its own id.
			await triage.choose(input);
			expect(posts()).toBe(1);
			expect((await triage.read()).path?.post?.state).toBe("posted");
		});

		it("after GitHub took it: a read settles it to posted without waiting, and nothing posts again", async () => {
			const a = await ask("A");
			const input = press("send-back", [a]);
			await leftBehind(input);
			await landed(input);
			await restart();
			expect((await triage.read()).path?.post).toEqual({
				state: "posting",
				clientId: input.clientId,
			});
			await settles("posted");
			expect((await triage.choose(input)).review?.url).toContain("#pull");
			expect(
				(await triage.choose(press("send-back", [a]))).review,
			).toBeDefined();
			expect(posts()).toBe(1);
		});

		it("after GitHub took it, dismissed since: posted all the same", async () => {
			const input = press("send-back", [await ask("A")]);
			await leftBehind(input);
			await landed(input);
			tweak((s) => {
				const [review] = (s.prs[12]?.graphql?.reviews ?? []) as {
					state: string;
				}[];
				if (review) review.state = "DISMISSED";
			});
			await restart();
			await triage.read();
			await settles("posted");
			// Its resend is answered; pressed anew, it asks for changes anew.
			await triage.choose(input);
			expect(states()).toEqual(["DISMISSED"]);
			await triage.choose(press("send-back", input.asks));
			expect(states()).toEqual(["DISMISSED", "CHANGES_REQUESTED"]);
		});

		it("after GitHub took it, the PR pushed since: settled on the head it was sent for", async () => {
			const input = press("send-back", [await ask("A")]);
			await leftBehind(input);
			// No patch set was started: the review follows the PR to its new head.
			pr.moveHead({ "new.txt": "newer\n" });
			scenario({}, {}, [
				{
					author: user("Octo_Cat"),
					state: "CHANGES_REQUESTED",
					submittedAt: "2026-01-03T00:00:00Z",
					commit: { oid: input.head },
					body:
						asksBody(input.asks ?? [], null) + markerFor(input.clientId ?? ""),
				},
			]);
			await restart();
			await triage.read();
			await settles("posted");
			expect(await triage.read()).toMatchObject({
				landing: "overview",
				sentBack: { head: input.head, asks: [{ text: "A" }] },
			});
			// Its resend is answered; a new press is of the new head, and posts.
			expect((await triage.choose(input)).review).toBeDefined();
			expect(posts()).toBe(0);
			await triage.choose(press("send-back", [...(input.asks ?? [])]));
			expect(posts()).toBe(1);
		});

		it("after it was recorded: nothing is looked for", async () => {
			const input = press("send-back", [await ask("A")]);
			await triage.choose(input);
			await restart();
			expect((await triage.read()).path?.post?.state).toBe("posted");
			await triage.choose(input);
			expect(posts()).toBe(1);
			expect(lists()).toBe(0);
		});

		it("with a post in doubt, other asks: it is settled first, then they post", async () => {
			const [a, b] = [await ask("A"), await ask("B")];
			const input = press("send-back", [a]);
			await leftBehind(input);
			await landed(input);
			await restart();
			await triage.choose(press("send-back", [a, b]));
			expect(stored().map((r) => r.body.split("\n\n")[0])).toEqual([
				"1. A",
				"1. A\n2. B",
			]);
			const posted = await events("triage-posted");
			expect(posted.map((e) => "review" in e && e.review)).toEqual([
				"PRR_12_0",
				"PRR_12_1",
			]);
		});

		it("after Prepare's Comment, before its steps: a read records it and writes nothing to GitHub; pressing again finishes them, and asks", async () => {
			const a = await ask("A");
			scenario({}, { reviewRequests: [user("Octo_Cat")] }, [approved()]);
			tweak((s) => {
				// The comment lands; the crb that sent it stops there.
				s.failNext = { op: "verdict", status: 502, afterWrite: true };
			});
			const input = press("prepare", [a]);
			await leftBehind(input);
			await landed(input).catch(() => {});
			await restart();
			await triage.read();
			await settles("posted");
			await keepsSettled();
			expect((await triage.read()).path?.post).toEqual({
				state: "posted",
				clientId: input.clientId,
				url: expect.any(String),
				unfinished: true,
			});
			expect(states()).toEqual(["APPROVED", "COMMENTED"]);
			expect(writes()).toEqual([]);
			expect(await questions()).toEqual([]);
			const answer = await triage.choose(press("prepare", [a]));
			await keepsSettled();
			expect(answer).toMatchObject({ asked: true });
			expect(answer.stillStands).toBeUndefined();
			expect(answer.view?.path?.post).toEqual({
				state: "posted",
				clientId: input.clientId,
				url: expect.any(String),
			});
			expect(states()).toEqual(["DISMISSED", "COMMENTED"]);
			expect(writes()).toMatchObject([
				{ method: "POST", reviewers: ["Octo_Cat"] },
			]);
			expect(await questions()).toEqual([DEFAULT_PREP_PROMPT]);
			expect(posts()).toBe(1);
		});

		it("the PR merged since: nothing is written to GitHub, by a read or a resend", async () => {
			const input = press("prepare", [await ask("A")]);
			await leftBehind(input);
			scenario({}, { state: "MERGED", reviewRequests: [user("Octo_Cat")] }, [
				approved(),
				{
					author: user("Octo_Cat"),
					state: "COMMENTED",
					submittedAt: "2026-01-04T00:00:00Z",
					commit: { oid: pr.head() },
					body:
						asksBody(input.asks ?? [], null) + markerFor(input.clientId ?? ""),
				},
			]);
			await restart();
			await triage.read();
			await settles("posted");
			const answer = await triage.choose(input);
			await keepsSettled();
			expect(answer.review?.url).toEqual(expect.any(String));
			expect(answer.stillStands).toEqual(expect.any(String));
			expect(states()).toEqual(["APPROVED", "COMMENTED"]);
			expect(writes()).toEqual([]);
			expect(posts()).toBe(0);
		});

		it("settled long after, a later verdict of the reviewer's stays, and so does the turn it handed on, resent too", async () => {
			const input = press("prepare", [await ask("A")]);
			await leftBehind(input);
			tweak((s) => {
				s.failNext = { op: "verdict", status: 502, afterWrite: true };
			});
			await landed(input).catch(() => {});
			await approve();
			await restart();
			await triage.read();
			await settles("posted");
			const answer = await triage.choose(input);
			await keepsSettled();
			expect(answer.view?.path?.post?.unfinished).toBeUndefined();
			expect(states()).toEqual(["COMMENTED", "APPROVED"]);
			expect(writes()).toEqual([]);
		});
	});

	describe("Prepare For Review", () => {
		it("with no asks posts nothing and asks the agent, on the patch set of the head", async () => {
			const answer = await triage.choose({ head: pr.head(), path: "prepare" });
			expect(answer).toMatchObject({
				asked: true,
				view: { landing: "files", path: { path: "prepare" } },
			});
			expect(answer.review).toBeUndefined();
			expect(posts()).toBe(0);
			// No agent is connected: the question waits.
			expect(await questions()).toEqual([DEFAULT_PREP_PROMPT]);
			expect((await session.agent?.threads())?.[0]?.waiting).toBe(true);
			expect(session.info().patchset).toBe(1);
		});

		it("with asks posts a Comment over the reviewer's Approve, which it dismisses, keeps their turn, then asks once a press", async () => {
			const a = await ask("A");
			scenario({}, { reviewRequests: [user("Octo_Cat"), user("rev2")] }, [
				approved(),
			]);
			const input = press("prepare", [a]);
			const answer = await triage.choose(input);
			expect(answer).toMatchObject({
				asked: true,
				review: { url: expect.any(String) },
				view: { landing: "files" },
			});
			expect(answer.stillStands).toBeUndefined();
			await keepsSettled();
			expect(stored().map((r) => r.state)).toEqual(["DISMISSED", "COMMENTED"]);
			// As GitHub spells the login, never the review's slug of it.
			expect(writes()).toMatchObject([
				{ method: "POST", reviewers: ["Octo_Cat"] },
			]);
			// A resend after a lost answer, after a restart too, asks nothing more.
			await triage.choose(input);
			await restart();
			expect((await triage.choose(input)).asked).toBe(true);
			expect(await questions()).toHaveLength(1);
			// Pressed again: the same review, a new question.
			await triage.choose(press("prepare", [a]));
			expect(await questions()).toHaveLength(2);
			expect(posts()).toBe(1);
		});

		it("the Approve that can't be read again: posted, and said to stand until a resend finishes it", async () => {
			const a = await ask("A");
			scenario({}, { reviewRequests: [user("Octo_Cat")] }, [approved()]);
			const down = (unavailable: Scenario["unavailable"]) =>
				tweak((s) => {
					s.unavailable = unavailable;
				});
			down({ match: "reviews --paginate", times: "always" });
			const input = press("prepare", [a]);
			const unfinished = {
				stillStands: expect.any(String),
				handoffFailed: expect.any(String),
				asked: true,
				view: { path: { post: { state: "posted", unfinished: true } } },
			};
			expect(await triage.choose(input)).toMatchObject(unfinished);
			// Still down, after a restart too: still said.
			await restart();
			expect(await triage.choose(input)).toMatchObject(unfinished);
			down(undefined);
			const done = await triage.choose(input);
			await keepsSettled();
			expect(done.stillStands).toBeUndefined();
			expect(done.handoffFailed).toBeUndefined();
			expect(done.view?.path?.post?.unfinished).toBeUndefined();
			expect(states()).toEqual(["DISMISSED", "COMMENTED"]);
			expect(writes()).toMatchObject([
				{ method: "POST", reviewers: ["Octo_Cat"] },
			]);
			expect(posts()).toBe(1);
			// Finished: a resend reads and writes nothing more.
			const before = lists();
			await triage.choose(input);
			expect(lists()).toBe(before);
		});

		it.each(["no asks", "other asks", "asks that posted before it"])(
			"a Prepare left unfinished is finished by one with %s",
			async (which) => {
				const [a, b] = [await ask("A"), await ask("B")];
				if (which === "asks that posted before it") {
					await triage.choose(press("prepare", [b]));
					await keepsSettled();
				}
				relist((r) => [...r, approved()]);
				const left = press("prepare", [a]);
				await leftBehind(left);
				relist((r) => [
					...r,
					{
						author: user("Octo_Cat"),
						state: "COMMENTED",
						submittedAt: new Date().toISOString(),
						commit: { oid: pr.head() },
						body: asksBody([a], null) + markerFor(left.clientId ?? ""),
					},
				]);
				await restart();
				await triage.read();
				await settles("posted");
				expect((await triage.read()).path?.post?.unfinished).toBe(true);
				const asked = writes().length;
				const answer = await triage.choose(
					press("prepare", which === "no asks" ? undefined : [b]),
				);
				await keepsSettled();
				expect(answer.asked).toBe(true);
				expect(answer.stillStands).toBeUndefined();
				expect(answer.view?.path?.post?.unfinished).toBeUndefined();
				expect(states()).toContain("DISMISSED");
				expect(states()).not.toContain("APPROVED");
				expect(writes().length).toBeGreaterThan(asked);
				// Each of them is done: the first one's resend finds nothing left.
				const before = lists();
				expect((await triage.choose(left)).stillStands).toBeUndefined();
				expect(lists()).toBe(before);
			},
		);

		it("one with no asks says what is still undone", async () => {
			const a = await ask("A");
			scenario({}, {}, [approved()]);
			tweak((s) => {
				s.failNext = { op: "dismiss", status: 403, times: 2 };
			});
			await triage.choose(press("prepare", [a]));
			const answer = await triage.choose(press("prepare", undefined));
			expect(answer.stillStands).toContain("not accessible");
			expect(answer.view?.path?.post?.unfinished).toBe(true);
			const { head } = press("prepare", undefined);
			await triage.choose({ head, path: "prepare" });
			expect(states()).toEqual(["DISMISSED", "COMMENTED"]);
		});

		it("a dismissal GitHub refuses is said on every press while it is refused", async () => {
			const a = await ask("A");
			scenario({}, {}, [approved()]);
			for (const _ of [1, 2]) {
				tweak((s) => {
					s.failNext = { op: "dismiss", status: 403 };
				});
				const answer = await triage.choose(press("prepare", [a]));
				expect(answer.stillStands).toContain("not accessible");
				expect(answer.view?.path?.post?.unfinished).toBe(true);
			}
			expect(states()).toEqual(["APPROVED", "COMMENTED"]);
			// Nothing new to record the second time.
			expect(await events("triage-posted")).toHaveLength(1);
			expect(
				(await triage.choose(press("prepare", [a]))).stillStands,
			).toBeUndefined();
			expect(states()).toEqual(["DISMISSED", "COMMENTED"]);
		});

		it("a hand-off GitHub refuses costs only the hand-off, which the next press makes", async () => {
			const a = await ask("A");
			tweak((s) => {
				s.failNext = { op: "pull", status: 403, message: "No access" };
			});
			const answer = await triage.choose(press("prepare", [a]));
			expect(answer.handoffFailed).toContain("No access");
			expect(answer.view?.path?.post).toMatchObject({
				state: "posted",
				unfinished: true,
			});
			const again = await triage.choose(press("prepare", [a]));
			await keepsSettled();
			expect(again.handoffFailed).toBeUndefined();
			expect(writes()).toMatchObject([
				{ method: "POST", reviewers: ["Octo_Cat"] },
			]);
			expect(posts()).toBe(1);
		});

		it.each(["send-back", "prepare"] as const)(
			"%s: posted, then the triage can't be read: the answer is the review, never an error",
			async (path) => {
				const a = await ask("A");
				vi.spyOn(triage, "read").mockRejectedValueOnce(new Error("git"));
				const answer = await triage.choose(press(path, [a]));
				expect(answer.review?.url).toContain("pullrequestreview");
				expect(answer).not.toHaveProperty("view");
				expect(posts()).toBe(1);
			},
		);

		it("a question that can't be stored is never said to be asked; the Comment stays posted", async () => {
			const a = await ask("A");
			const { agent } = session;
			if (!agent) throw new Error("no agent");
			vi.spyOn(agent, "askReview").mockRejectedValueOnce(new Error("disk"));
			const answer = await triage.choose(press("prepare", [a]));
			expect(answer.asked).toBeUndefined();
			expect(answer.askFailed).toBe("The question couldn't be stored");
			expect(answer.view?.path?.post?.state).toBe("posted");
			vi.spyOn(agent, "askReview").mockResolvedValueOnce({
				thread: itemId(1),
				message: itemId(2),
			});
			expect(
				(await triage.choose({ head: pr.head(), path: "prepare" })).asked,
			).toBeUndefined();
		});
	});
});
