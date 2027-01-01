import { execFileSync } from "node:child_process";
import type { Locator, Page } from "@playwright/test";
import {
	type CaseDef,
	type Files,
	fillBody,
	pushPlan,
} from "../scripts/gallery/case";
import {
	presetFile,
	presetMarker,
	withMarker,
} from "../scripts/gallery/preset";
import type { PresetFile } from "../src/shared/preset/file";
import { type FixtureCommit, testGitEnv } from "../test/git-fixture";
import { expandFile, expect, type Pr, type PrOptions } from "./fixtures";
import type { SharedServer } from "./shared-server";

/*
 * A preset case (scripts/gallery/case.ts, CAR-334) built against the fake
 * gh, as `pnpm gallery-case` builds it on GitHub: the same description,
 * the same commits, the preset branch and the marker.
 */

/** A commit of the fixture: `files`' texts written, its nulls deleted. */
function fixtureCommit(message: string, files: Files): FixtureCommit {
	const write: Record<string, string> = {};
	const del: string[] = [];
	for (const [path, content] of Object.entries(files)) {
		if (content === null) del.push(path);
		else write[path] = content;
	}
	return { message, files: write, ...(del.length > 0 ? { delete: del } : {}) };
}

// ---- presets (CAR-334) -----------------------------------------------------

const presetGit = (cwd: string, args: string[], input?: string) =>
	execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: testGitEnv(),
		...(input === undefined ? {} : { input }),
	}).trim();

/**
 * Writes preset branch `crb-preset/<name>` in the fake GitHub repo: one
 * commit holding `content` as crb-preset.json, its parents `pinned` (each
 * once). Returns the commit.
 */
export function writePresetBranch(
	p: Pr,
	name: string,
	content: string,
	pinned: readonly string[],
): string {
	const dir = p.repo.path;
	const blob = presetGit(dir, ["hash-object", "-w", "--stdin"], content);
	const tree = presetGit(
		dir,
		["mktree"],
		`100644 blob ${blob}\tcrb-preset.json\n`,
	);
	const commit = presetGit(dir, [
		"-c",
		"user.name=preset",
		"-c",
		"user.email=preset@example.com",
		"commit-tree",
		tree,
		...[...new Set(pinned)].flatMap((o) => ["-p", o]),
		"-m",
		`preset ${name}`,
	]);
	presetGit(dir, ["update-ref", `refs/heads/crb-preset/${name}`, commit]);
	return commit;
}

export interface BuiltPreset {
	p: Pr;
	/** Each patch set's head, in order. */
	heads: string[];
	presetCommit: string;
}

/**
 * Builds `def` as a preset PR on the fake GitHub, as `pnpm gallery-case`
 * builds it: the pushes' commits (final branch states), the preset branch
 * pinning every head and base, and the marker in the PR's body. Nothing of
 * crb runs: the first open applies it. `marker` replaces the body's
 * marker; `file` rewrites the preset file (a broken one). `pr`: the PR's
 * other facts (its title is the fixture's without one).
 */
export async function buildPresetCase(
	def: CaseDef,
	fixtures: { pr: (o: PrOptions) => Promise<Pr> },
	opts: {
		upto?: number;
		marker?: string;
		file?: (f: PresetFile) => unknown;
		/** The heads the preset commit pins (default: all of them). */
		pin?: (heads: string[], base: string) => string[];
		pr?: Pick<PrOptions, "overview" | "bodyHTML">;
	} = {},
): Promise<BuiltPreset> {
	const plan = pushPlan(def, opts.upto);
	const [first, ...rest] = plan;
	if (!first) throw new Error("a case has a patch set");
	const base: Record<string, string> = {};
	for (const [path, content] of Object.entries(def.base.files)) {
		if (content !== null) base[path] = content;
	}
	const body = (heads: readonly string[]) =>
		withMarker(fillBody(def.body, heads), opts.marker ?? presetMarker(def));
	const p = await fixtures.pr({
		...opts.pr,
		base,
		files: first.head.map((c) => fixtureCommit(c.message, c.files)),
		overview: { ...opts.pr?.overview, body: body([]) },
	});
	const heads = [p.head()];
	for (const push of rest) {
		if (push.baseMoved) {
			throw new Error(
				"a rebase onto a moved base needs GitHub: the fixture's base is fixed",
			);
		}
		const last = push.head.at(-1);
		if (!last) throw new Error(`PS${push.patchset} has no commit`);
		if (push.rewrite) {
			const files: Files = {};
			for (const c of push.head) Object.assign(files, c.files);
			p.forceHead(fixtureCommit(last.message, files));
		} else {
			p.moveHead(fixtureCommit(last.message, last.files));
		}
		heads.push(p.head());
	}
	p.editScenario((s) => {
		const view = s.prs[p.number]?.view;
		if (view) view.body = body(heads);
	});
	const file = presetFile(
		def,
		heads.map((head) => ({ head, base: p.mergeBase })),
		opts.upto,
	);
	const content = JSON.stringify(opts.file ? opts.file(file) : file);
	const pinned = opts.pin
		? opts.pin(heads, p.mergeBase)
		: [...heads, p.mergeBase];
	const presetCommit = writePresetBranch(p, def.name, content, pinned);
	return { p, heads, presetCommit };
}

/** The test's repos as ones a preset marker counts on (the server's test hook). */
export const allowPresets = (shared: SharedServer, repos: string[]) =>
	shared.preset({ repos });

/** Holds (true) or releases (false) every preset load of the server. */
export const holdPreset = (shared: SharedServer, hold: boolean) =>
	shared.preset({ hold });

/** The page's "N / M <unit> reviewed" summary beside the meter. */
export const reviewedSummary = (page: Page) =>
	page.getByText(/\d+ \/ \d+ (lines?|clusters?|files?) reviewed/).first();

/**
 * The first cluster's box of the Files page, its file expanded first when
 * the page shows it collapsed (a file the preset finished).
 */
export async function firstClusterBox(page: Page): Promise<Locator> {
	const box = page
		.getByRole("checkbox", { name: "Mark cluster reviewed" })
		.first();
	const expand = page.getByRole("button", { name: "Expand file" }).first();
	await expect(box.or(expand)).toBeVisible({ timeout: 30_000 });
	// One file, chosen in one look at the page: the one with the first box,
	// else the first open one (its box on the way), else the first collapsed
	// one. Only that file is opened (expandFile: the page may open it itself
	// meanwhile, CAR-567), never another. An open file counts: the Expand
	// seen above may have become Collapse, its diff still loading, by this
	// look (a reload's landing, CAR-570).
	const path = await page.evaluate(() => {
		const section = (el: Element | null) =>
			el?.closest("section[aria-label]")?.getAttribute("aria-label") ?? null;
		return (
			section(
				document.querySelector('input[aria-label="Mark cluster reviewed"]'),
			) ??
			section(document.querySelector('button[aria-label="Collapse file"]')) ??
			section(document.querySelector('button[aria-label="Expand file"]'))
		);
	});
	if (!path) throw new Error("no file with a cluster box or a file toggle");
	const file = page.getByRole("region", { name: path, exact: true });
	await expandFile(file);
	const own = file
		.getByRole("checkbox", { name: "Mark cluster reviewed" })
		.first();
	await expect(own).toBeVisible();
	return own;
}
