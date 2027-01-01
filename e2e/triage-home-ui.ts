import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join as joinPath } from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { AcpScenario } from "../test/fake-acp/scenario";
import { homePr } from "../test/fake-gh/scenario";
import { testGitEnv } from "../test/git-fixture";
import { dimension } from "../test/triage";
import type { AgentCrb, AgentOptions } from "./agent-ui";
import { OWNER_REPO, PR_NUMBER, type Pr, type PrOptions } from "./fixtures";

/**
 * Two PRs on the reviewer's Home with the fake agent configured, for the
 * specs of Home's Analyze and of the automatic analysis (CAR-604).
 */

/**
 * The limit of a test that waits for analyses an agent really runs, one
 * after another. Home sees each end at its 5 s poll, ~14 s for two on a free
 * machine; on a loaded one each wait alone may take its 30 s.
 */
export const RUNS_TIMEOUT_MS = 120_000;

export const TITLE = "Retry failed webhook deliveries with backoff";
export const SECOND = "Pin the base image digest";
const PR = {
	files: [
		{
			message: "Retry deliveries",
			files: { "src/webhooks/delivery.ts": "export const tries = 6;\n" },
		},
	],
	overview: { title: TITLE, author: { login: "maya-k" } },
};

export const rowOf = (page: Page, title: string) =>
	page.getByTestId("home-row").filter({ hasText: title });
export const slotOf = (row: Locator) => row.locator('[data-col="triage"]');
export const analyze = (row: Locator) =>
	slotOf(row).getByRole("button", { name: "Analyze", exact: true });
export const analyzing = (row: Locator) =>
	slotOf(row).getByRole("status", { name: "Analyzing" });

export interface ListedPr {
	number: number;
	title: string;
	author: string;
	minutes: number;
	checks?: "SUCCESS" | "FAILURE" | "PENDING";
}

export const FIRST_PR: ListedPr = {
	number: PR_NUMBER,
	title: TITLE,
	author: "maya-k",
	minutes: 1,
};
export const SECOND_PR: ListedPr = {
	number: 8,
	title: SECOND,
	author: "dan-n",
	minutes: 2,
};

/** What GitHub lists: these PRs, the reviewer asked on each. */
export function listOnHome(p: Pr, listed: ListedPr[], head: string) {
	p.editScenario((s) => {
		s.repos = {
			[OWNER_REPO]: {
				prs: listed.map((l) =>
					homePr({
						repo: OWNER_REPO,
						number: l.number,
						title: l.title,
						author: l.author,
						requested: [s.user.login],
						head,
						checks: l.checks ?? "SUCCESS",
						updatedAt: new Date(Date.now() - l.minutes * 60_000).toISOString(),
					}),
				),
			},
		};
	});
}

/**
 * PR #7 served with a fake agent configured (never started), and `listed`
 * on the reviewer's Home, their turn on each. #8 is a real PR too: the same
 * commits under another number.
 */
export async function setup(
	{
		pr,
		agentCrb,
		workdir,
	}: {
		pr: (opts?: object) => Promise<Pr>;
		agentCrb: (opts?: AgentOptions) => Promise<AgentCrb>;
		workdir: string;
	},
	{
		listed = [FIRST_PR, SECOND_PR],
		scenario = {},
		agent = true,
		env = {},
		change = {},
	}: {
		listed?: ListedPr[];
		scenario?: Partial<AcpScenario>;
		agent?: boolean;
		env?: NodeJS.ProcessEnv;
		/** What the PRs change, for one file of one line. */
		change?: Pick<PrOptions, "base" | "files">;
	} = {},
) {
	const p = await pr({ ...PR, ...change });
	const head = p.repo.shas.at(-1) ?? "";
	execFileSync("git", ["update-ref", "refs/pull/8/head", head], {
		cwd: p.repo.path,
		env: testGitEnv(),
	});
	p.editScenario((s) => {
		const first = s.prs[PR_NUMBER];
		if (first) {
			s.prs[8] = {
				...first,
				view: { ...first.view, number: 8, title: SECOND } as never,
			};
		}
	});
	listOnHome(p, listed, head);
	const crb = await agentCrb({
		scenario: {
			agent: { name: "Fake Agent", version: "9.9.9" },
			answers: [
				{
					text: "Stored.",
					tools: [{ name: "set_triage", args: stored(head, p.mergeBase) }],
				},
			],
			...scenario,
		},
		spawn: false,
		configured: agent,
		env,
	});
	const config = joinPath(workdir, "config", "carbonless");
	mkdirSync(config, { recursive: true });
	writeFileSync(
		joinPath(config, "config.json"),
		JSON.stringify({
			views: [{ name: "My PRs", repos: [OWNER_REPO] }],
			...(agent
				? {
						agent: {
							command: "claude-agent-acp",
							args: [],
							env: {},
							leash: "open",
						},
					}
				: {}),
		}),
	);
	return { p, head, crb, home: new URL("/", crb.url).href };
}

/** What the fake agent stores. */
export const stored = (head: string, base: string) => ({
	head,
	base,
	summary: "Deliveries that fail are retried.",
	dimensions: [dimension("blast-radius", 2)],
	value: [],
	safety: [],
	asks: [],
	recommendation: { path: "quick", reason: "One constant" },
});
