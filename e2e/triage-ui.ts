import { join } from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import { newEvent } from "../src/server/review/events";
import { RefStore } from "../src/server/review/refStore";
import { TriageStore } from "../src/server/triage/store";
import type { Analysis, TriageView } from "../src/shared/triage";
import type { ReviewView, SessionInfo } from "../src/shared/types";
import { analysis } from "../test/triage";
import type { Pr } from "./fixtures";

/** Drives the triage Overview (CAR-604) as the reviewer does. */

export const overviewPage = (page: Page) =>
	page.getByRole("region", { name: "Overview", exact: true });
export const notTriaged = (page: Page) =>
	overviewPage(page).getByRole("heading", { name: "PR not yet triaged" });
export const quickReview = (page: Page) =>
	overviewPage(page).getByRole("link", { name: /^Quick Review/ });
/** Send Back, Prepare For Review or Snooze (Quick Review is a link). */
export const pathButton = (page: Page, name: string) =>
	overviewPage(page).getByRole("button", { name: new RegExp(`^${name}`) });
/** What Send Back and Prepare For Review post. */
export const askBox = (page: Page) =>
	overviewPage(page).getByRole("region", { name: "Ask the author" });
export const analysisLine = (page: Page) =>
	overviewPage(page).getByRole("group", { name: "Analysis", exact: true });
export const summary = (page: Page) =>
	overviewPage(page).getByRole("region", { name: "Summary" });
/** A dimension's tile: the button over it. */
export const tile = (page: Page, name: string) =>
	overviewPage(page).getByRole("button", { name: new RegExp(`^${name}: `) });
export const tiles = (page: Page) =>
	overviewPage(page).getByTestId("dimension-tile");
export const details = (page: Page, name: string) =>
	overviewPage(page).getByRole("region", { name: `${name}: details` });
export const score = (page: Page, name: string, n: number): Locator =>
	details(page, name).getByRole("radio", { name: String(n), exact: true });

/** The review's triage, as the page reads it. */
export async function triageOf(url: string): Promise<TriageView> {
	const u = new URL(url);
	const res = await fetch(`${u.origin}/api${u.pathname}/triage${u.search}`);
	expect(res.status).toBe(200);
	return (await res.json()) as TriageView;
}

/** The review's session, as the page reads it: its patch sets and head. */
export async function sessionOf(url: string): Promise<SessionInfo> {
	const u = new URL(url);
	const res = await fetch(`${u.origin}/api${u.pathname}/session${u.search}`);
	return (await res.json()) as SessionInfo;
}

/** Marks the review's first cluster as the page does: patch set 1 starts. */
export async function startPatchset(url: string): Promise<void> {
	const u = new URL(url);
	const api = (path: string) =>
		`${u.origin}/api${u.pathname}${path}${u.search}`;
	const view = (await (await fetch(api("/review"))).json()) as ReviewView;
	const key = view.files[0]?.clusters[0]?.key;
	const marked = await fetch(api("/review/states"), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			revision: view.revision,
			changes: [{ key, state: "reviewed" }],
		}),
	});
	expect(marked.status).toBe(200);
}

/** Pushes onto the PR, what was posted on it kept. The new head. */
export function push(
	p: Pr,
	files: Record<string, string>,
	message = "Test the cutoff",
): string {
	let reviews: unknown[] | undefined;
	p.editScenario((s) => {
		reviews = s.prs[p.number]?.graphql?.reviews as unknown[] | undefined;
	});
	const head = p.moveHead({ message, files });
	p.editScenario((s) => {
		const { graphql } = s.prs[p.number] ?? {};
		if (graphql && reviews) graphql.reviews = reviews as never;
	});
	return head;
}

/** What became of the asks last sent back (step 5). */
export const sinceSentBack = (page: Page) =>
	overviewPage(page).getByRole("region", { name: "Since you sent it back" });

/** The review's triage ref, to write events in as crb does. `env`: the serve's. */
const triageStore = (p: Pr, url: string, env: NodeJS.ProcessEnv) => {
	const [owner = "", repo = ""] = p.ownerRepo.toLowerCase().split("/");
	return new TriageStore(
		new RefStore(
			join(
				env.XDG_CACHE_HOME as string,
				"carbonless",
				"repos",
				owner,
				`${repo}.git`,
			),
		),
		new URL(url).pathname.split("/")[2] ?? "",
		"octo-cat",
	);
};

/**
 * Stores an analysis in the review's triage ref, as the agent's tool does:
 * of the PR's head, or of `extra.head`. `env`: the serve's.
 */
export async function storeAnalysis(
	p: Pr,
	url: string,
	env: NodeJS.ProcessEnv,
	extra: Partial<Analysis> = {},
): Promise<void> {
	const [base = ""] = p.repo.shas;
	const payload = {
		...analysis(p.repo.shas.at(-1) ?? "", { base, ...extra }),
		agent: { name: "claude-agent-acp", version: "1.0.0" },
	};
	await triageStore(p, url, env).append(() => ({
		summary: "crb: triage analysis",
		events: [newEvent("triage-set", "octo-cat", payload, "ai")],
	}));
}

/** Stores that the PR's head was sent back, posting nothing, as a preset does. */
export async function storeSentBack(
	p: Pr,
	url: string,
	env: NodeJS.ProcessEnv,
): Promise<void> {
	const payload = { head: p.head(), path: "send-back" } as const;
	await triageStore(p, url, env).append(() => ({
		summary: "crb: triage path",
		events: [newEvent("triage-path", "octo-cat", payload)],
	}));
}

/** One side of the evidence: Valuable or Safe. */
export const evidenceSide = (page: Page, name: "Valuable" | "Safe") =>
	overviewPage(page).getByRole("region", { name, exact: true });
/** An evidence item of a side, by its title's text. */
export const evidenceItem = (
	page: Page,
	side: "Valuable" | "Safe",
	title: string,
) => evidenceSide(page, side).getByRole("listitem", { name: title });

/** Attaches a file as a review artifact the way the upload dialog does. */
export async function attach(url: string, path: string, content: Uint8Array) {
	const u = new URL(url);
	const id = /^\/r\/([^/]+)/.exec(u.pathname)?.[1];
	const key = u.searchParams.get("key");
	const form = new FormData();
	form.set("side", "head");
	form.set("path", path);
	form.set("file", new Blob([content as BlobPart]), path.split("/").at(-1));
	const res = await fetch(
		`${u.origin}/api/r/${id}/artifacts${key ? `?${new URLSearchParams({ key })}` : ""}`,
		{ method: "POST", body: form },
	);
	if (!res.ok) throw new Error(`attach answered ${res.status}`);
}
