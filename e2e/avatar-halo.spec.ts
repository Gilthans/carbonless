import type { Page } from "@playwright/test";
import { DEMO_PR, demoThreads } from "../test/fake-gh/demo-threads";
import { timelineCommit } from "../test/fake-gh/scenario";
import { lineOf } from "../test/fake-gh/showcase";
import { expectNoPageOverflow } from "./files-ui";
import { expect, type Pr, type PrOptions, reviewPage, test } from "./fixtures";
import { expectHalos } from "./halo-ui";

/**
 * A filigree flourish in each corner of an avatar (CAR-407): in a thread's header and its
 * comments, and in the timeline; decoration that moves nothing.
 */
const TTL = lineOf("src/cache.ts", 3, "private ttlMs = 60_000");

async function setup(pr: (opts?: PrOptions) => Promise<Pr>, page: Page) {
	const p = await pr(DEMO_PR);
	p.editScenario((s) => {
		const graph = s.prs[p.number]?.graphql;
		if (!graph) return;
		graph.reviewThreads = demoThreads(p.repo);
		// A timeline actor with GitHub's avatar (the fake's have none).
		const commit = timelineCommit({
			login: "octo-author",
			at: "2026-10-01T00:00:00Z",
			oid: "a".repeat(40),
		}) as { commit: { author: { user: { avatarUrl: string } } } };
		commit.commit.author.user.avatarUrl =
			"https://avatars.githubusercontent.com/u/1";
		graph.timelineItems = [commit];
	});
	await page.route("https://avatars.githubusercontent.com/**", (route) =>
		route.fulfill({ contentType: "image/png", body: PNG }),
	);
	return p;
}

/** A 1x1 grey PNG. */
const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mN4+/btfwAJdAPyRIT0OQAAAABJRU5ErkJggg==",
	"base64",
);

test("avatars in threads and the timeline wear a halo that moves nothing", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await setup(pr, page);
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "details"));
	const ttl = page
		.getByRole("region", { name: "Human reviews" })
		.getByTestId("thread")
		.filter({
			has: page
				.getByTestId("thread-place")
				.getByText(`src/cache.ts:${TTL}`, { exact: true }),
		});
	// The header's 16px avatar: a flourish a corner, its curve and dot only.
	const head = ttl.getByTestId("thread-head");
	await expect(head.getByTestId("avatar")).toBeVisible();
	expect(await expectHalos(head)).toBe(1);
	const mark = head.getByTestId("avatar-halo");
	await expect(mark.locator("[data-mark=flourish]")).toHaveCount(4);
	await expect(mark.locator("[data-part=dot]")).toHaveCount(4);
	// The comments' 20px avatars: the same, with end curls.
	await ttl.getByTestId("thread-more").click();
	await expect(ttl.getByTestId("thread-comment")).toHaveCount(6);
	const comments = ttl.getByTestId("thread-comment");
	for (const c of await comments.all()) await expectHalos(c);
	const full = comments.first().getByTestId("avatar-halo");
	await expect(full.locator("[data-mark=flourish]")).toHaveCount(4);
	// The timeline's actors, in brand colours alone.
	const timeline = page.getByRole("region", { name: "Timeline" });
	await timeline.scrollIntoViewIfNeeded();
	expect(await expectHalos(timeline)).toBeGreaterThan(0);
	await expectNoPageOverflow(page);
});
