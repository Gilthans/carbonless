import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFileAtomic } from "../../../test/fake-gh/atomic.mjs";
import {
	prView,
	release,
	type Scenario,
} from "../../../test/fake-gh/scenario.js";
import { GIT_TEST_TIMEOUTS } from "../../../test/git-fixture.js";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture.js";
import { dimension, itemId } from "../../../test/triage.js";
import { asksBody } from "../../shared/asksBody.js";
import { DEFAULT_PREP_PROMPT, type PathInput } from "../../shared/triage.js";
import { keepsSettled, keepWaits } from "../attention/handoff.js";
import { clonePath } from "../clone.js";
import { GhError, WriteRefusedError } from "../errors.js";
import { markerFor } from "../marker.js";
import { newEvent, type TriageEvent } from "../review/events.js";
import { RefStore } from "../review/refStore.js";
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
			body: asksBody(input.asks ?? []),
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
			expect(body.startsWith(asksBody(asks))).toBe(true);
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
			expect((await triage.read()).path?.post).toEqual({ state: "posting" });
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

		it("another crb posting on the review: nothing posts beside it, then its review is the answer", async () => {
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
						error: expect.stringMatching(/^Not now|: Not now$/),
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
			expect(answer.view.path?.post?.state).toBe("posted");
			expect(posts()).toBe(1);
		});

		it("no answer, and it isn't there: listed three times, then failed with GitHub's error", async () => {
			const a = await ask("A");
			tweak((s) => {
				s.failNext = { op: "verdict", status: 502 };
			});
			const error = await failure(triage.choose(press("send-back", [a])));
			expect(error).toBeInstanceOf(GhError);
			expect(error).not.toBeInstanceOf(WriteRefusedError);
			expect(lists()).toBe(3);
			expect((await triage.read()).path?.post?.state).toBe("failed");
		});

		it("a failed one that landed after all is found by the next press, and not posted again", async () => {
			const a = await ask("A");
			const input = press("send-back", [a]);
			tweak((s) => {
				s.failNext = { op: "verdict", status: 502 };
			});
			await failure(triage.choose(input));
			await landed(input);
			await restart();
			const answer = await triage.choose(press("send-back", [a]));
			expect(answer.review?.url).toContain("#pullrequestreview-");
			expect(answer.view.path?.post?.state).toBe("posted");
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
			expect((await triage.read()).path?.post).toEqual({ state: "posting" });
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
			expect((await triage.read()).path?.post).toEqual({ state: "posting" });
			await vi.waitFor(() => expect(lists()).toBe(3), 20_000);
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
			expect((await triage.read()).path?.post).toEqual({ state: "posting" });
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
					body: asksBody(input.asks ?? []) + markerFor(input.clientId ?? ""),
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

		it("after Prepare's Comment, before the question: recorded, its steps finished, nothing asked until pressed again", async () => {
			const a = await ask("A");
			scenario({}, { reviewRequests: [user("Octo_Cat")] }, [
				{
					author: user("Octo_Cat"),
					state: "APPROVED",
					submittedAt: "2026-01-03T00:00:00Z",
					commit: { oid: pr.head() },
					body: "",
				},
			]);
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
			expect(stored().map((r) => r.state)).toEqual(["DISMISSED", "COMMENTED"]);
			expect(writes()).toMatchObject([
				{ method: "POST", reviewers: ["Octo_Cat"] },
			]);
			expect(await questions()).toEqual([]);
			expect(await triage.choose(press("prepare", [a]))).toMatchObject({
				asked: true,
			});
			expect(await questions()).toEqual([DEFAULT_PREP_PROMPT]);
			expect(posts()).toBe(1);
		});

		it("settled long after, a later verdict of the reviewer's stays, and so does the turn it handed on", async () => {
			const input = press("prepare", [await ask("A")]);
			await leftBehind(input);
			tweak((s) => {
				s.failNext = { op: "verdict", status: 502, afterWrite: true };
			});
			await landed(input).catch(() => {});
			await session.submitVerdict({
				clientId: "later",
				event: "APPROVE",
				commit: pr.head(),
				attemptedAt: new Date().toISOString(),
				retry: false,
			});
			await restart();
			await triage.read();
			await settles("posted");
			await keepsSettled();
			expect(stored().map((r) => r.state)).toEqual(["COMMENTED", "APPROVED"]);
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
				{
					author: user("Octo_Cat"),
					state: "APPROVED",
					submittedAt: "2026-01-03T00:00:00Z",
					commit: { oid: pr.head() },
					body: "",
				},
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

		it("the Approve that can't be read again: posted, and said to stand still", async () => {
			const a = await ask("A");
			tweak((s) => {
				s.unavailable = { match: "reviews --paginate", times: "always" };
			});
			const answer = await triage.choose(press("prepare", [a]));
			expect(answer.view.path?.post?.state).toBe("posted");
			expect(answer.stillStands).toEqual(expect.any(String));
			expect(answer.asked).toBe(true);
			expect(posts()).toBe(1);
		});

		it("a hand-off GitHub refuses costs only the hand-off", async () => {
			const a = await ask("A");
			tweak((s) => {
				s.failNext = { op: "pull", status: 403, message: "No access" };
			});
			const answer = await triage.choose(press("prepare", [a]));
			expect(answer.handoffFailed).toContain("No access");
			expect(answer.view.path?.post?.state).toBe("posted");
		});

		it("a question that can't be stored is never said to be asked; the Comment stays posted", async () => {
			const a = await ask("A");
			const { agent } = session;
			if (!agent) throw new Error("no agent");
			vi.spyOn(agent, "askReview").mockRejectedValueOnce(new Error("disk"));
			const answer = await triage.choose(press("prepare", [a]));
			expect(answer.asked).toBeUndefined();
			expect(answer.askFailed).toBe("The question couldn't be stored");
			expect(answer.view.path?.post?.state).toBe("posted");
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
