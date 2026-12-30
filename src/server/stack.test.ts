import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	fakeGhEnv,
	prView,
	type Scenario,
	writeScenario,
} from "../../test/fake-gh/scenario";
import { GIT_TEST_TIMEOUTS } from "../../test/git-fixture";
import { settleGh } from "../../test/settle-gh";
import { readStack } from "./stack";

vi.setConfig(GIT_TEST_TIMEOUTS);

const oid = (n: number) => String(n % 10).repeat(40);

describe("a PR's stack", () => {
	let dir: string;
	const saved = { ...process.env };
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "crb-stack-"));
	});
	afterEach(async () => {
		await settleGh();
		for (const k of ["PATH", "CRB_FAKE_GH", "CRB_FAKE_GH_SERVER"]) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
		rmSync(dir, { recursive: true, force: true });
	});

	type Pr = {
		on: string;
		from: string;
		state?: "OPEN" | "MERGED" | "CLOSED";
		draft?: boolean;
		fork?: boolean;
	};
	const stackOf = async (
		number: number,
		prs: Record<number, Pr>,
		over: Partial<Scenario> = {},
	) => {
		const path = writeScenario(dir, {
			repoPath: dir,
			user: { login: "me" },
			nameWithOwner: "acme/widget",
			prs: Object.fromEntries(
				Object.entries(prs).map(([n, p]) => [
					n,
					{
						view: {
							...prView({ headRefOid: oid(Number(n)), baseRefName: p.on }),
							number: Number(n),
							title: `PR ${n}`,
							headRefName: p.from,
							state: p.state ?? "OPEN",
							isDraft: p.draft === true,
							isCrossRepository: p.fork === true,
						},
					},
				]),
			),
			...over,
		});
		Object.assign(process.env, fakeGhEnv(), { CRB_FAKE_GH: path });
		const me = prs[number] as Pr;
		return readStack({
			owner: "acme",
			repo: "widget",
			number,
			baseBranch: me.on,
			headBranch: me.from,
			headRepo: me.fork ? "someone/widget" : "acme/widget",
		});
	};

	it("is nothing but the trunk for a PR on its own", async () => {
		expect(
			await stackOf(1, {
				1: { on: "main", from: "one" },
				9: { on: "main", from: "other" },
			}),
		).toEqual({ trunk: "main", below: [], above: [] });
	});

	it("lists the PRs below from the trunk up, and the open ones above", async () => {
		const stack = await stackOf(3, {
			1: { on: "main", from: "one" },
			2: { on: "one", from: "two", draft: true },
			3: { on: "two", from: "three" },
			4: { on: "three", from: "four" },
			5: { on: "four", from: "five" },
			6: { on: "three", from: "six", fork: true },
			7: { on: "three", from: "seven", state: "CLOSED" },
		});
		expect(stack.trunk).toBe("main");
		expect(stack.below).toEqual([
			{
				number: 1,
				title: "PR 1",
				head: { branch: "one", commit: oid(1) },
				base: "main",
				state: "open",
			},
			{
				number: 2,
				title: "PR 2",
				head: { branch: "two", commit: oid(2) },
				base: "one",
				state: "draft",
			},
		]);
		expect(stack.above.map((p) => [p.number, p.base, p.fork])).toEqual([
			[4, "three", undefined],
			[6, "three", true],
			[5, "four", undefined],
		]);
		expect(stack.stopped).toBeUndefined();
	});

	it("goes past a PR that landed while the one above still targets its branch", async () => {
		const stack = await stackOf(3, {
			1: { on: "main", from: "one", state: "MERGED" },
			3: { on: "one", from: "three" },
		});
		expect(stack.trunk).toBe("main");
		expect(stack.below.map((p) => [p.number, p.state])).toEqual([
			[1, "merged"],
		]);
	});

	it("takes a long-lived branch that landed before, and moved on, for a trunk", async () => {
		expect(
			await stackOf(
				3,
				{
					1: { on: "main", from: "develop", state: "MERGED" },
					3: { on: "develop", from: "three" },
				},
				{ branchTips: { develop: "f".repeat(40) } },
			),
		).toEqual({ trunk: "develop", below: [], above: [] });
	});

	it("never goes below the default branch, or above it", async () => {
		expect(
			await stackOf(3, {
				1: { on: "release", from: "main" },
				3: { on: "main", from: "three" },
			}),
		).toEqual({ trunk: "main", below: [], above: [] });
		expect(
			await stackOf(1, {
				1: { on: "release", from: "main" },
				3: { on: "main", from: "three" },
			}),
		).toEqual({ trunk: "release", below: [], above: [] });
	});

	it("says why the chain ends at a closed PR, or a branch of two open ones", async () => {
		expect(
			await stackOf(3, {
				1: { on: "main", from: "one", state: "CLOSED" },
				3: { on: "one", from: "three" },
			}),
		).toEqual({
			trunk: "one",
			below: [],
			above: [],
			stopped: "#1, from one, is closed",
		});
		const two = await stackOf(3, {
			1: { on: "main", from: "one" },
			2: { on: "release", from: "one" },
			3: { on: "one", from: "three" },
		});
		expect(two.below).toEqual([]);
		expect(two.stopped).toBe("#2 and #1 are both open from one");
	});

	it("ends on a circle of branches", async () => {
		const stack = await stackOf(1, {
			1: { on: "two", from: "one" },
			2: { on: "one", from: "two" },
		});
		expect(stack.below.map((p) => p.number)).toEqual([2]);
		expect(stack.above).toEqual([]);
	});

	it("fails, never an empty stack, when GitHub can't be read", async () => {
		await expect(
			stackOf(
				1,
				{ 1: { on: "main", from: "one" } },
				{ failGraphql: "PrStack" },
			),
		).rejects.toThrow(/Something went wrong/);
	});
});
