import { describe, expect, it } from "vitest";
import { sourceKey } from "../../shared/triage";
import { type LinkFacts, type Read, resolveLinks } from "./links";

const ready = <T>(value: T): Read<T> => ({ state: "ready", value });
const PENDING: Read<never> = { state: "pending" };
const failed = (reason: string): Read<never> => ({ state: "failed", reason });

const BODY_HTML = [
	'<p><img src="https://camo.githubusercontent.com/abc123/68747470" data-canonical-src="https://example.com/dash.png?a=1&amp;b=2" alt="chart"></p>',
	'<p><a href="https://github.com/user-attachments/assets/0a1b" rel="nofollow"><img src="https://private-user-images.githubusercontent.com/1/2?jwt=ey&amp;x=y" alt="shot"></a></p>',
	'<p><img src="http://insecure.example/x.png" data-canonical-src="http://insecure.example/x.png"></p>',
].join("\n");

const facts = (over: Partial<LinkFacts> = {}): LinkFacts => ({
	overview: ready({
		checks: [
			{
				name: "e2e / webhooks",
				status: "passing",
				url: "https://ci.example/7",
			},
			{ name: "build\u202e", status: "failing" },
		],
		bodyHtml: BODY_HTML,
	}),
	timeline: ready([
		{ id: "IC_issue1" },
		{ id: "PRR_review1" },
		{ id: "PRRC_comment1", threadId: "PRRT_thread1" },
	]),
	threads: ready(["PRRT_thread1", "PRRT_thread2"]),
	...over,
});
const one = (source: Parameters<typeof sourceKey>[0], f = facts()) =>
	resolveLinks([source], f)[sourceKey(source)];

describe("resolveLinks: a check", () => {
	it("by its name, or the cleaned name crb lists it by", () => {
		expect(one({ check: "e2e / webhooks" })).toEqual({
			state: "found",
			check: { status: "passing", url: "https://ci.example/7" },
		});
		// The Unicode override is gone from what crb shows an agent.
		expect(one({ check: "build" })).toMatchObject({
			state: "found",
			check: { status: "failing" },
		});
	});
	it("none of that name is missing, once the read is in", () => {
		expect(one({ check: "nope" })).toEqual({ state: "missing" });
	});
	it("a read not in is pending, one that failed says why", () => {
		expect(one({ check: "x" }, facts({ overview: PENDING }))).toEqual({
			state: "pending",
		});
		expect(
			one({ check: "x" }, facts({ overview: failed("gh is down") })),
		).toEqual({
			state: "failed",
			reason: "gh is down",
		});
	});
});

describe("resolveLinks: a comment", () => {
	it("a review thread's id gives the thread", () => {
		expect(one({ comment: "PRRT_thread2" })).toEqual({
			state: "found",
			thread: "PRRT_thread2",
		});
	});
	it("a comment of a thread gives its thread; a conversation comment or a review is found with none", () => {
		expect(one({ comment: "PRRC_comment1" })).toEqual({
			state: "found",
			thread: "PRRT_thread1",
		});
		expect(one({ comment: "IC_issue1" })).toEqual({ state: "found" });
		expect(one({ comment: "PRR_review1" })).toEqual({ state: "found" });
	});
	it("an id nobody has is missing only when every read is in; a read out keeps it pending", () => {
		expect(one({ comment: "IC_gone" })).toEqual({ state: "missing" });
		expect(one({ comment: "IC_gone" }, facts({ timeline: PENDING }))).toEqual({
			state: "pending",
		});
		// Found in what is in, whatever is still out.
		expect(
			one({ comment: "PRRT_thread1" }, facts({ timeline: PENDING })),
		).toMatchObject({ state: "found", thread: "PRRT_thread1" });
		expect(
			one(
				{ comment: "IC_gone" },
				facts({ timeline: failed("boom"), threads: ready([]) }),
			),
		).toEqual({ state: "failed", reason: "boom" });
	});
});

describe("resolveLinks: a link's image", () => {
	it("an external image gives GitHub's camo address, found by its canonical source", () => {
		expect(one({ link: "https://example.com/dash.png?a=1&b=2" })).toEqual({
			state: "found",
			image: "https://camo.githubusercontent.com/abc123/68747470",
		});
	});
	it("a GitHub attachment gives the signed address of the image inside its link", () => {
		expect(
			one({ link: "https://github.com/user-attachments/assets/0a1b" }),
		).toEqual({
			state: "found",
			image: "https://private-user-images.githubusercontent.com/1/2?jwt=ey&x=y",
		});
	});
	it("an attachment whose own link is the signed address is matched by its uuid, on that exact host only", () => {
		const uuid = "0a1b2c3d-1111-4222-8333-444455556666";
		const signed = `https://private-user-images.githubusercontent.com/1/2-${uuid}.png?jwt=ey&amp;x=y`;
		const html = `<p><a href="${signed}"><img src="${signed}" alt="shot"></a></p>`;
		const cited = {
			link: `https://github.com/user-attachments/assets/${uuid}`,
		};
		expect(
			one(cited, facts({ overview: ready({ checks: [], bodyHtml: html }) })),
		).toEqual({
			state: "found",
			image: `https://private-user-images.githubusercontent.com/1/2-${uuid}.png?jwt=ey&x=y`,
		});
		// Another host with the uuid in its path is no match; nor is a cited address that is no uuid.
		const evil = `<img src="https://evil.example/1/2-${uuid}.png">`;
		expect(
			one(cited, facts({ overview: ready({ checks: [], bodyHtml: evil }) })),
		).toEqual({
			state: "found",
		});
		const notUuid = {
			link: "https://github.com/user-attachments/assets/not-a-uuid",
		};
		expect(
			one(
				notUuid,
				facts({
					overview: ready({
						checks: [],
						bodyHtml: html.replaceAll(uuid, "not-a-uuid"),
					}),
				}),
			),
		).toEqual({ state: "found" });
	});

	it("a link that is no image in the description is found with no image; an http image address is never given", () => {
		expect(one({ link: "https://example.com/page" })).toEqual({
			state: "found",
		});
		expect(one({ link: "http://insecure.example/x.png" })).toEqual({
			state: "found",
		});
	});
	it("pending until the description is read", () => {
		expect(
			one({ link: "https://example.com/a.png" }, facts({ overview: PENDING })),
		).toEqual({
			state: "pending",
		});
	});
});

it("what a part taken from an older read finds is marked stale, so the page asks again; a part of the newest read is not", () => {
	const stale = facts({
		threads: { state: "ready", value: ["PRRT_thread1"], stale: true },
	});
	expect(one({ comment: "PRRT_thread1" }, stale)).toEqual({
		state: "found",
		thread: "PRRT_thread1",
		stale: true,
	});
	expect(one({ comment: "PRRT_thread1" })).toEqual({
		state: "found",
		thread: "PRRT_thread1",
	});
	const old = facts({
		overview: {
			state: "ready",
			stale: true,
			value: { checks: [{ name: "build", status: "passing" }], bodyHtml: "" },
		},
	});
	expect(one({ check: "build" }, old)).toEqual({
		state: "found",
		check: { status: "passing" },
		stale: true,
	});
});

it("an id that isn't in what an older read held isn't missing yet: pending, asked again; with the newest read's parts it is missing", () => {
	const stale = facts({
		threads: { state: "ready", value: [], stale: true },
		timeline: { state: "ready", value: [], stale: true },
	});
	expect(one({ comment: "IC_just_posted" }, stale)).toEqual({
		state: "pending",
	});
	expect(one({ comment: "IC_just_posted" })).toEqual({ state: "missing" });
	const oldOverview = facts({
		overview: {
			state: "ready",
			stale: true,
			value: { checks: [], bodyHtml: "" },
		},
	});
	expect(one({ check: "new-check" }, oldOverview)).toEqual({
		state: "pending",
	});
});

it("keys by the source's JSON, and leaves out the sources the page resolves itself", () => {
	const out = resolveLinks(
		[
			{ file: "a.ts" },
			{ artifact: "x.png" },
			{ description: "q" },
			{ check: "e2e / webhooks" },
		],
		facts(),
	);
	expect(Object.keys(out)).toEqual([sourceKey({ check: "e2e / webhooks" })]);
});
