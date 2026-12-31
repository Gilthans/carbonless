import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prView, release } from "../../../test/fake-gh/scenario";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture";
import { OtherPrs, StillReadingError } from "./otherPrs";

vi.setConfig(GIT_TEST_TIMEOUTS);

describe("another PR, read for the agent", () => {
	let pr: PrFixture;
	const API = { owner: "acme", repo: "api", number: 87 };
	const scenario = (over = {}) =>
		pr.scenario({
			prs: {
				87: {
					view: prView({
						number: 87,
						url: "https://github.com/acme/api/pull/87",
						headRefOid: pr.head(),
						baseRefName: "main",
					}),
				},
			},
			...over,
		});
	beforeEach(() => {
		pr = createPrFixture();
		execFileSync("git", ["update-ref", "refs/pull/87/head", pr.head()], {
			cwd: pr.repo.path,
			env: testGitEnv(),
		});
		scenario();
	});
	afterEach(() => pr.cleanup());

	it("says it is still cloning when the wait is over; the clone goes on, and a later call has it", async () => {
		scenario({ hold: ["clone"] });
		const others = new OtherPrs(0);
		await expect(others.read(API)).rejects.toThrow(StillReadingError);
		expect(await others.headOf(API)).toBeUndefined();
		// Held until then: cloning, by name.
		await vi.waitFor(
			async () =>
				expect(others.read(API)).rejects.toThrow(
					/still cloning acme\/api: call again/,
				),
			{ timeout: 20_000 },
		);
		release(process.env.CRB_FAKE_GH as string, "clone");
		await vi.waitFor(
			async () => expect((await others.read(API)).head).toBe(pr.head()),
			{ timeout: 20_000 },
		);
		expect(await others.headOf(API)).toBe(pr.head());
		// One clone for them all.
		expect(pr.ghLog().match(/repo clone/g)).toHaveLength(1);
	});

	it("asks again after a read that failed", async () => {
		const others = new OtherPrs();
		scenario({ unavailable: { match: "87", times: "always" } });
		await expect(others.read(API)).rejects.toThrow(/unavailable/);
		scenario();
		expect((await others.read(API)).mergeBase).toBe(pr.mergeBase);
	});
});
