// The Chrome extension's releases (CAR-370; docs/releasing.md, "Extension
// releases"). The extension (extension/) has its own version, notes and
// tags, apart from crb's:
//
//   pnpm release extension <patch|minor|major>
//                         ON THE OWNER'S WORD: a PR "extension: A.B.C" on
//                         branch extension/A.B.C that bumps
//                         extension/package.json and writes
//                         extension/release-notes/A.B.C.json and
//                         extension/CHANGELOG.md from the extension notes of
//                         the PRs that changed the extension and no notes
//                         file lists yet
//
// Once it merges, .github/workflows/extension-release.yml (on CI's success
// on master) sees the untagged version (ci:extension-plan), builds the
// store zip and checks its manifest (ci:extension-zip), uploads and submits
// it to the Chrome Web Store (scripts/cws-upload.mjs, no dependencies),
// then tags extension-vA.B.C and makes its GitHub release
// (ci:extension-notes). Everything goes through the injected Io, as
// release-lib.ts.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	compareReleaseVersions,
	type ReleaseNotesFile,
} from "../src/shared/releaseNotes.js";
import {
	bump,
	compareVersions,
	formatVersion,
	type Io,
	type Kind,
	must,
	parseVersion,
	tagNames,
	type Version,
} from "./release-lib.js";
import {
	collectNotes,
	EXTENSION_DIR,
	formatNotesFile,
	isReleasePr,
	type Linear,
	notesFilesAt,
	notesNeeded,
	type RangePr,
	type ReleaseRange,
	readNotesFile,
	renderNotesBody,
	subjectPr,
	withChangelogSection,
} from "./release-notes.js";

const EXTENSION_PACKAGE = `${EXTENSION_DIR}package.json`;
export const EXTENSION_NOTES_DIR = `${EXTENSION_DIR}release-notes`;
const EXTENSION_CHANGELOG = `${EXTENSION_DIR}CHANGELOG.md`;
export const EXTENSION_CHANGELOG_TITLE =
	"# Changelog: carbonless Chrome extension";
/** Where crb and the extension share the extension's ID (Task 1 of CAR-370). */
const EXTENSION_ID_FILE = "src/shared/extension.ts";
/** The manifest's permissions, exactly, sorted (docs/superpowers/specs/2026-11-30-chrome-extension-design.md; `alarms`: CAR-413). */
export const EXTENSION_PERMISSIONS = [
	"activeTab",
	"alarms",
	"contextMenus",
	"declarativeContent",
	"storage",
] as const;

const TAG_PREFIX = "extension-v";
const extensionTag = (version: string) => `${TAG_PREFIX}${version}`;
const extensionNotesPath = (version: string) =>
	`${EXTENSION_NOTES_DIR}/${version}.json`;

/** A release version `X.Y.Z` (no RC), else null. */
function releaseVersion(text: string): Version | null {
	const v = parseVersion(text);
	return v && v.rc === undefined ? v : null;
}

/** The extension's tags: origin's (people) or the checkout's (the workflow), as Io.tags says. */
async function extensionTags(io: Io, cwd?: string): Promise<string[]> {
	const out =
		io.tags === "local"
			? await must(io, "git", ["tag", "-l", `${TAG_PREFIX}*`], { cwd })
			: await must(io, "git", [
					"ls-remote",
					"--tags",
					"--refs",
					"origin",
					`${TAG_PREFIX}*`,
				]);
	return tagNames(out);
}

/** The newest extension-vX.Y.Z tag (before `before`, when given), else null. */
export function newestExtensionTag(
	tags: readonly string[],
	before?: Version,
): { tag: string; version: Version } | null {
	let best: { tag: string; version: Version } | null = null;
	for (const tag of tags) {
		if (!tag.startsWith(TAG_PREFIX)) continue;
		const version = releaseVersion(tag.slice(TAG_PREFIX.length));
		if (!version) continue;
		if (before && compareVersions(version, before) >= 0) continue;
		if (!best || compareVersions(version, best.version) > 0) {
			best = { tag: extensionTag(formatVersion(version)), version };
		}
	}
	return best;
}

/**
 * The PRs of an extension release: master's first-parent commits after
 * `from` (a revision: where the previous version's notes were written, or
 * its tag; null: since the extension began) up to `to`
 * that changed the extension so its PR needed the extension's decision
 * (notesNeeded, as the merge gate judges). An `extension: A.B.C` PR is kept,
 * exempt. Git only (the workflow runs it with no token).
 */
export async function extensionRange(
	io: Io,
	from: string | null,
	to: string,
	cwd?: string,
): Promise<ReleaseRange> {
	const log = await must(
		io,
		"git",
		[
			"log",
			"--first-parent",
			"--reverse",
			"--format=%H %s",
			from ? `${from}..${to}` : to,
			"--",
			EXTENSION_DIR,
		],
		{ cwd },
	);
	const prs: RangePr[] = [];
	const other: string[] = [];
	for (const line of log.split("\n")) {
		if (line.trim() === "") continue;
		const sha = line.slice(0, line.indexOf(" "));
		const subject = line.slice(sha.length + 1);
		const pr = subjectPr(subject);
		if (!pr) {
			other.push(subject);
			continue;
		}
		const files = (
			await must(io, "git", ["diff", "--name-only", `${sha}^1`, sha, "--"], {
				cwd,
			})
		)
			.split("\n")
			.filter((f) => f !== "");
		pr.exempt = isReleasePr(pr.title, files);
		if (pr.exempt || notesNeeded(files).includes("extension")) prs.push(pr);
	}
	return { from, prs, other };
}

/** extension/package.json's version at `ref` (git only). */
async function extensionVersionAt(
	io: Io,
	ref: string,
	cwd?: string,
): Promise<string> {
	const r = await io.run("git", ["show", `${ref}:${EXTENSION_PACKAGE}`], {
		cwd,
	});
	if (r.code !== 0) throw new Error(`no ${EXTENSION_PACKAGE} at ${ref}`);
	const version = (JSON.parse(r.stdout) as { version?: unknown }).version;
	const v = typeof version === "string" ? releaseVersion(version.trim()) : null;
	if (!v) {
		throw new Error(
			`${EXTENSION_PACKAGE} at ${ref} has no X.Y.Z version: ${JSON.stringify(version)}`,
		);
	}
	// Formatted from its numbers: nothing else reaches tags or paths.
	return formatVersion(v);
}

/**
 * The first-parent commit up to `ref` that added `version`'s notes file
 * (its "extension: A.B.C" PR), else null.
 */
async function notesAddedAt(
	io: Io,
	version: string,
	ref: string,
	cwd?: string,
): Promise<string | null> {
	const sha = (
		await must(
			io,
			"git",
			[
				"log",
				"--first-parent",
				"--diff-filter=A",
				"--format=%H",
				"-1",
				ref,
				"--",
				extensionNotesPath(version),
			],
			{ cwd },
		)
	).trim();
	return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/** extension/package.json's text with its top-level `version` replaced, its formatting kept. */
export function withExtensionVersion(text: string, version: string): string {
	// The top level: one indent (tabs as biome writes it, or spaces).
	const re = /^([ \t]+"version":\s*)"[^"]*"/m;
	if (!re.test(text)) {
		throw new Error(`${EXTENSION_PACKAGE} has no "version" line`);
	}
	return text.replace(re, `$1"${version}"`);
}

/**
 * `pnpm release extension <kind>`: the PR `extension: A.B.C` (branch
 * extension/A.B.C from origin/master) that bumps extension/package.json
 * and writes its notes file and changelog section, from the extension
 * notes of the PRs that changed the extension and no notes file lists yet.
 * Refuses while master's extension version has no tag (the workflow
 * hasn't released it yet), with no such changes, or while any of them
 * lacks a decision. Reads Linear only.
 */
export async function releaseExtension(
	io: Io,
	linear: Linear,
	kind: Kind,
	worktree: string,
): Promise<string> {
	await must(io, "git", ["fetch", "origin", "master", "--tags"]);
	const current = await extensionVersionAt(io, "origin/master");
	const tags = await extensionTags(io);
	const newest = newestExtensionTag(tags);
	if (!tags.includes(extensionTag(current))) {
		throw new Error(
			`the extension's ${current} on master isn't released yet (no tag ${extensionTag(current)}): extension-release.yml tags it once CI passes and the store takes it; release the next one after`,
		);
	}
	const target = bump(releaseVersion(current) as Version, kind);
	const version = formatVersion(target);
	if (tags.includes(extensionTag(version))) {
		throw new Error(`${extensionTag(version)} exists already`);
	}
	// Every PR that needed the extension's decision since the extension's
	// first notes file was added (0.1.0's, with the extension itself), less
	// those an existing notes file lists. Not since the newest tag or file:
	// a PR merged while an "extension: A.B.C" PR waited (after its notes
	// were collected), or between its merge and its CI run (released from
	// the later commit, which the tag lands on), ships in A.B.C with its
	// note in no file yet; it goes in this one. With no notes file yet,
	// since the newest tag (else the start).
	const files = await notesFilesAt(
		io,
		"origin/master",
		undefined,
		EXTENSION_NOTES_DIR,
	);
	const oldest = [...files.keys()].sort(compareReleaseVersions)[0];
	const added = oldest ? await notesAddedAt(io, oldest, "origin/master") : null;
	const since = added ?? (newest ? `refs/tags/${newest.tag}` : null);
	const listed = new Set(
		[...files.values()].flatMap((f) =>
			[...f.notes, ...f.none].flatMap((e) => e.prs),
		),
	);
	const all = await extensionRange(io, since, "origin/master");
	const range = { ...all, prs: all.prs.filter((p) => !listed.has(p.number)) };
	const sinceName = added
		? `${oldest}'s notes (${added.slice(0, 7)}) not in a notes file`
		: (newest?.tag ?? "the start");
	const changes = range.prs.filter((p) => !p.exempt);
	if (changes.length === 0) {
		throw new Error(
			`no extension changes since ${sinceName}: nothing to release`,
		);
	}
	const collected = await collectNotes(
		io,
		linear,
		version,
		range,
		files,
		"extension",
	);
	for (const e of collected.file.notes) io.log(`${e.id} ${e.kind}: ${e.text}`);
	for (const e of collected.file.none) io.log(`${e.id} none: ${e.why}`);
	for (const s of collected.shippedBefore) io.log(`${s} (no newer note)`);
	for (const w of collected.warnings) io.log(`warning: ${w}`);
	if (collected.missing.length > 0) {
		for (const m of collected.missing) io.log(`missing: ${m}`);
		throw new Error(
			`${collected.missing.length} extension change(s) without a decision: give each one (above), then run this again`,
		);
	}
	const branch = `extension/${version}`;
	await must(io, "git", [
		"worktree",
		"add",
		"-b",
		branch,
		worktree,
		"origin/master",
	]);
	try {
		const pkg = join(worktree, EXTENSION_PACKAGE);
		writeFileSync(
			pkg,
			withExtensionVersion(readFileSync(pkg, "utf8"), version),
		);
		const notesFile = extensionNotesPath(version);
		writeFileSync(join(worktree, notesFile), formatNotesFile(collected.file));
		const changelog = join(worktree, EXTENSION_CHANGELOG);
		let existing: string | null = null;
		try {
			existing = readFileSync(changelog, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		writeFileSync(
			changelog,
			withChangelogSection(
				existing,
				version,
				`## ${version}\n\n${renderNotesBody(collected.file, range)}`,
				EXTENSION_CHANGELOG_TITLE,
			),
		);
		const paths = [EXTENSION_PACKAGE, notesFile, EXTENSION_CHANGELOG];
		await must(io, "git", ["add", "--", ...paths], { cwd: worktree });
		await must(
			io,
			"git",
			[
				"commit",
				"--only",
				"-m",
				`extension: ${version}`,
				"-m",
				`The extension's ${version} (was ${current}), with its release notes. Once this merges, extension-release.yml uploads it to the Chrome Web Store and tags ${extensionTag(version)}.`,
				"--",
				...paths,
			],
			{ cwd: worktree },
		);
		await must(io, "git", ["push", "-u", "origin", branch], { cwd: worktree });
		const url = (
			await must(
				io,
				"gh",
				[
					"pr",
					"create",
					"--repo",
					io.repo,
					"--base",
					"master",
					"--head",
					branch,
					"--title",
					`extension: ${version}`,
					"--body",
					`The Chrome extension's ${version} (was ${current}): ${changes.length} PR(s) since ${sinceName}, ${collected.file.notes.length} note(s). Merging it approves the notes' wording; then extension-release.yml uploads ${version} to the Chrome Web Store, tags ${extensionTag(version)} and makes its GitHub release.`,
				],
				{ cwd: worktree },
			)
		).trim();
		io.log(url);
		return url;
	} finally {
		await io.run("git", ["worktree", "remove", "--force", worktree]);
		// Pushed (or failed): a local branch left behind would only block a retry.
		await io.run("git", ["branch", "-D", branch]);
	}
}

export type ExtensionPlan =
	| { action: "skip"; version: string; tag: string }
	| { action: "release"; version: string; tag: string; item: string };

/**
 * `ci:extension-plan` (the workflow, git only, the checkout's tags): what
 * a master commit means for the store. Its extension version tagged:
 * skip. Untagged: release it, which needs its notes file (well formed, for
 * that version), a version after every tag (versions are never reused),
 * and the extension's ID (the store item) in src/shared/extension.ts. No
 * extension/package.json at that commit (before the extension): skip.
 */
export async function extensionPlan(
	io: Io,
	ref = "HEAD",
	cwd?: string,
): Promise<ExtensionPlan> {
	const exists = await io.run(
		"git",
		["cat-file", "-e", `${ref}:${EXTENSION_PACKAGE}`],
		{ cwd },
	);
	if (exists.code !== 0) return { action: "skip", version: "", tag: "" };
	const version = await extensionVersionAt(io, ref, cwd);
	const tag = extensionTag(version);
	const tags = await extensionTags(io, cwd);
	if (tags.includes(tag)) return { action: "skip", version, tag };
	const newest = newestExtensionTag(tags);
	const v = releaseVersion(version) as Version;
	if (newest && compareVersions(v, newest.version) <= 0) {
		throw new Error(
			`the extension's version ${version} isn't after ${newest.tag}: versions are never reused (bump it with pnpm release extension)`,
		);
	}
	const path = extensionNotesPath(version);
	const notes = await io.run("git", ["show", `${ref}:${path}`], { cwd });
	if (notes.code !== 0) {
		throw new Error(
			`no ${path} for the extension's ${version}: a version reaches the store through pnpm release extension's PR, which writes it`,
		);
	}
	const file = readNotesFile(notes.stdout, path);
	if (file.version !== version) {
		throw new Error(`${path} is for version ${file.version}`);
	}
	const shared = await io.run("git", ["show", `${ref}:${EXTENSION_ID_FILE}`], {
		cwd,
	});
	const item =
		shared.code === 0
			? /export const EXTENSION_ID\b[^=]*=\s*["']([a-p]{32})["']/.exec(
					shared.stdout,
				)?.[1]
			: undefined;
	if (!item) {
		throw new Error(
			`no EXTENSION_ID (32 letters a-p) in ${EXTENSION_ID_FILE}: the store item is unknown`,
		);
	}
	return { action: "release", version, tag, item };
}

/** KEY=value lines for $GITHUB_OUTPUT. */
export function planOutput(plan: ExtensionPlan): string {
	return [
		`action=${plan.action}`,
		`version=${plan.version}`,
		`tag=${plan.tag}`,
		...(plan.action === "release" ? [`item=${plan.item}`] : []),
	].join("\n");
}

/**
 * `ci:extension-zip`: what's wrong with the store zip's manifest (none:
 * []): Manifest V3, this version, exactly the extension's permissions, no
 * host permissions, and no `key` (the store refuses one; dev and test
 * builds keep it for the fixed ID).
 */
export function extensionManifestProblems(
	text: string,
	version: string,
): string[] {
	let m: Record<string, unknown>;
	try {
		const parsed = JSON.parse(text) as unknown;
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
			throw new Error("not an object");
		m = parsed as Record<string, unknown>;
	} catch (error) {
		return [`manifest.json isn't JSON: ${(error as Error).message}`];
	}
	const problems: string[] = [];
	if (m.manifest_version !== 3) problems.push("manifest_version isn't 3");
	if (m.version !== version) {
		problems.push(`version is ${String(m.version)}, not ${version}`);
	}
	if ("key" in m) problems.push("it has a key (the store refuses one)");
	const permissions = Array.isArray(m.permissions)
		? [...(m.permissions as unknown[])].map(String).sort()
		: null;
	if (
		JSON.stringify(permissions) !== JSON.stringify([...EXTENSION_PERMISSIONS])
	) {
		problems.push(
			`permissions are ${JSON.stringify(permissions)}, not exactly ${EXTENSION_PERMISSIONS.join(", ")}`,
		);
	}
	for (const field of ["host_permissions", "optional_host_permissions"]) {
		if (field in m) problems.push(`it has ${field}`);
	}
	return problems;
}

/** `ci:extension-zip <zip> <version>`: fails unless the zip's manifest passes. */
export async function checkExtensionZip(
	io: Io,
	zip: string,
	version: string,
): Promise<void> {
	const manifest = await must(io, "unzip", ["-p", zip, "manifest.json"]);
	const problems = extensionManifestProblems(manifest, version);
	if (problems.length > 0) {
		throw new Error(`${zip}: ${problems.join("; ")}`);
	}
	io.log(`ok: ${zip} is the extension's ${version}`);
}

/**
 * `ci:extension-notes <A.B.C> <sha>`: the GitHub release's text for
 * extension-vA.B.C, from its notes file at `sha` and the PRs since the
 * extension tag before it (git only).
 */
export async function extensionReleaseBody(
	io: Io,
	version: string,
	sha: string,
	cwd?: string,
): Promise<string> {
	const v = releaseVersion(version);
	if (!v) throw new Error(`not a version X.Y.Z: ${version}`);
	const files = await notesFilesAt(io, sha, cwd, EXTENSION_NOTES_DIR);
	const file: ReleaseNotesFile | undefined = files.get(version);
	if (!file) throw new Error(`no ${extensionNotesPath(version)} at ${sha}`);
	const before = newestExtensionTag(await extensionTags(io, cwd), v);
	const range = await extensionRange(
		io,
		before ? `refs/tags/${before.tag}` : null,
		sha,
		cwd,
	);
	return renderNotesBody(file, range);
}
