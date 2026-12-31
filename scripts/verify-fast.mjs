#!/usr/bin/env node
// Fast pre-check for a change: lint, typecheck, the unit tests related to the
// changed files (Vitest --changed) and only the e2e specs mapped to them.
// `pnpm verify` stays the gate before saying work is done.
//
//   pnpm verify:fast [base] [--dry-run] [--project=chromium|phone]
//
// base: a git ref to diff against; default $CRB_BASE, else the local branch
// this one forked from most recently (fewest commits since the merge-base).
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { defaultBase } from "./fork-point.mjs";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const passthrough = args.filter((a) => a.startsWith("--") && a !== "--dry-run");

const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
const lines = (s) => s.split("\n").filter(Boolean);

const base = defaultBase(args.find((a) => !a.startsWith("--")));

// Committed since base, staged, unstaged and untracked.
const changed = [
	...new Set([
		...lines(git("diff", "--name-only", base)),
		...lines(git("ls-files", "--others", "--exclude-standard")),
	]),
];

// crb's specs by their name under e2e/; the Chrome extension's (its
// Playwright project, CAR-370) by their path, `extension/e2e/<name>`.
const specsIn = (dir, prefix) =>
	readdirSync(dir)
		.filter((f) => f.endsWith(".spec.ts"))
		.map((f) => `${prefix}${f.replace(/\.spec\.ts$/, "")}`);
const specs = [
	...specsIn("e2e", ""),
	...specsIn("extension/e2e", "extension/e2e/"),
];
const specFile = (s) =>
	s.startsWith("extension/") ? `${s}.spec.ts` : `e2e/${s}.spec.ts`;
/** The extension project's specs: what its code and harness can break. */
const EXTENSION_SPECS = specs.filter((s) => s.startsWith("extension/"));

// Path patterns to the e2e specs (names under e2e/) that cover them. A source
// file matching none of these runs the whole e2e suite: unmapped means unknown,
// not untested; an entry with no specs, covered by unit tests alone. Files
// outside src/, e2e/ and test/ (docs, scripts) run none.
const E2E_MAP = [
	// The telemetry mailbox's push, collection and CLI (CAR-323): they run
	// only with the mailbox on, which no e2e does; unit tests cover them.
	// The rest of telemetry/ (ownLog, traceDir, schedule) starts with every
	// crb serve: unmapped, so all specs.
	[/^src\/server\/telemetry\/(mailbox|collect|cli)\.ts$/, []],
	// Review chapters (CAR-536): the store, the fold and the agent's tools.
	[
		/^src\/server\/chapters\/|^src\/server\/mcp\/chaptersTools\.ts$|^e2e\/chapters-agent\.spec\.ts$/,
		["chapters-agent"],
	],
	// Review chapters' page (CAR-537): its pieces and their helpers.
	[
		/^src\/web\/chapters\/|^e2e\/chapters(-ui|-push|-links|-overview|-find|-invariant)?\.(spec\.)?ts$/,
		[
			"chapters",
			"chapters-push",
			"chapters-links",
			"chapters-overview",
			"chapters-find",
			"chapters-invariant",
		],
	],
	// Agent code references (CAR-267): the link form, `ref` and the links.
	[
		/^src\/(shared\/codeRef(Links)?|server\/agent\/(otherPrs|codeLinks)|web\/agent\/(CodeLink|CodeLinkMount|linkMarks|codeLinks|useCodeLinkRouter)|web\/files\/(CodeGone|CommitNotice|landingGaps)|server\/prCommits|web\/OpeningPage)\.tsx?$|^e2e\/code-refs\.spec\.ts$/,
		["code-refs", "agent", "chapters", "glossary", "home"],
	],
	// The agent's `review` lists the PR's stack (CAR-267).
	[/^src\/(shared|server)\/stack\.ts$/, ["code-refs", "agent-reads"]],
	// The triage Overview (CAR-604): its page, the path chosen, the agent's
	// tools. The landing (Landing.tsx), which every /r/<id> goes through, stays
	// unmapped: all specs.
	// What it shares with Details runs both.
	[
		/^src\/server\/triage\/|^src\/server\/mcp\/triageTools\.ts$|^src\/web\/agent\/triageAsk\.ts$|^src\/web\/triage\/(?!Landing\.)|^src\/web\/overview\/(PrHeader|checks|OverviewStep|useOverview)\.tsx?$|^src\/shared\/(triage(Limits|Schema)?|asksBody|prSize)\.ts$|^e2e\/triage-(overview|agent|analysis|evidence|paths|push|after-push|home|home-ui|auto|invariant|ui)\.(spec\.)?ts$|^test\/triage\.ts$/,
		[
			"triage-overview",
			"triage-agent",
			"triage-analysis",
			"triage-evidence",
			"triage-paths",
			"triage-push",
			"triage-after-push",
			"triage-home",
			"triage-auto",
			"triage-invariant",
		],
	],
	// The changed lines as git and Files changed have them (principle 2).
	[/^e2e\/changed-rows\.ts$/, ["chapters-invariant", "triage-invariant"]],
	// A hidden tab's polling (CAR-421): its own spec. src/web/hiddenPoll.ts
	// is installed on every page (main.tsx): unmapped, so all specs.
	[/^e2e\/hidden-poll\.spec\.ts$/, ["hidden-poll"]],
	// The agent's own skills in every agent box (CAR-251): its own spec.
	[
		/^src\/web\/agent\/(SkillPicker|skills)\.tsx?$|^src\/server\/agent\/skills\.ts$|^e2e\/agent-skills\.spec\.ts$/,
		["agent-skills", "one-tap-questions"],
	],
	// The reviewer's one-tap questions (CAR-204): Settings, the chips in
	// every Ask agent box, the latest skill list.
	[
		/^src\/(shared|web\/agent)\/quickQuestions\.ts$|^src\/web\/agent\/(QuickQuestionChips\.tsx|questionsApi\.ts)$|^src\/server\/(questions|agent\/latestSkills)\.ts$|^src\/web\/settings\/OneTapQuestionsSection\.tsx$|^e2e\/one-tap-questions\.spec\.ts$|^test\/quickQuestions\.ts$/,
		["one-tap-questions", "review-conversation"],
	],
	// The triage Overview's prompts and switch (CAR-604): Settings' section, its
	// server file and the shared text field (also One-tap questions').
	[
		/^src\/server\/overviewSettings(\.test)?\.ts$|^src\/web\/settings\/(OverviewSection|AutoAnalysis|SkillTextarea)\.tsx$|^src\/web\/triage\/overviewSettingsApi\.ts$/,
		["settings", "one-tap-questions", "triage-auto"],
	],
	// The merge banner (CAR-454): its own spec. Where it mounts (App) and
	// the session, gh.ts and the fake gh stay unmapped: every page.
	[
		/^src\/(shared|server)\/merge(\.test)?\.ts$|^src\/web\/merge\/|^e2e\/merge\.spec\.ts$/,
		["merge"],
	],
	// Preset gallery cases (CAR-334): the command, its pure core, the cases,
	// and the e2e helper building them against the fake gh.
	[
		/^scripts\/gallery(\/|-case\.ts$)|^e2e\/preset-case\.(spec\.)?ts$/,
		["preset-case", "preset", "preset-banner"],
	],
	// PR presets (CAR-334): the marker, the file, the apply and the banner.
	[
		/^src\/(shared|server)\/preset\/|^src\/web\/overview\/PresetBanner\.tsx$|^src\/web\/files\/PresetStamp\.tsx$|^e2e\/preset(-banner)?\.spec\.ts$/,
		["preset", "preset-banner", "preset-case"],
	],
	// The Markdown renderer's Rendered view (CAR-167): its own spec.
	[/^src\/web\/files\/renderers\/markdown\//, ["markdown-renderer"]],
	// The tree route's path check (CAR-268): the Rendered view's images.
	[/^src\/server\/treePath\.ts$/, ["markdown-renderer"]],
	// The CSV renderer's Table view (CAR-437): its own spec.
	[/^src\/web\/files\/renderers\/table\//, ["table-renderer"]],
	// Selecting text in the Rendered view (CAR-356).
	[
		/^src\/web\/files\/renderers\/markdown\/(renderedSelection|MarkdownView)\.tsx?$|^src\/web\/files\/(renderedSpans|SelectionBar)\.tsx?$|^src\/web\/glossary\/glossaryAction\.ts$|^e2e\/rendered-selection\.spec\.ts$/,
		["rendered-selection"],
	],
	// A page of another build than its server's reloads (CAR-544).
	[
		/^src\/web\/stalePage\.ts$|^src\/shared\/pageBuild\.ts$/,
		["home", "update"],
	],
	// crb's self-update: the check, the toast, What's new, the Withdrawn
	// banner (CAR-212). Where the banner mounts (router, App, sticky)
	// stays unmapped: every page.
	[
		/^src\/server\/update\/|^src\/shared\/update\.ts$|^src\/web\/(UpdateToast|UpdateCommand|UpdateByHand|WhatsNew|WithdrawnBanner)\.tsx?$|^e2e\/update\.spec\.ts$/,
		["update"],
	],
	// A message's long press and its menu (CAR-280).
	[
		/^src\/web\/(longPress|messageCopy)\.tsx?$|^e2e\/long-press-copy\.spec\.ts$/,
		["long-press-copy"],
	],
	// Marks carried onto split pieces (CAR-156). The split and the counted
	// progress (src/shared/whitespace.ts, progress.ts) feed every page:
	// left unmapped, they run every spec.
	[
		/^src\/server\/review\/(splitCarry|fold|events|reviews)\.ts$|^src\/server\/home\/started\.ts$|^e2e\/ws-split\.spec\.ts$/,
		["ws-split", "whitespace"],
	],
	// Cluster layouts (CAR-240): the shared layout, its marks and the
	// display order; the split, merge and reset controls; their spec. The
	// review fold, events and store carry layout events (CAR-457).
	[
		/^src\/shared\/(layout[^/]*|displayOrder)\.ts$|^src\/server\/review\/(fold|events|reviews)\.ts$|^src\/web\/files\/(layoutRuns|hunkLayout|useLayoutEdit|ClusterDivider|LayoutToast)[^/]*$|^src\/web\/ScissorsIcon\.tsx$|^e2e\/cluster-layout\.spec\.ts$/,
		["cluster-layout", "markable", "mobile"],
	],
	// The page's spans, only while crb serve traces (CAR-288).
	[
		/^src\/web\/trace\/|^src\/server\/browserTrace\.ts$|^e2e\/browser-trace\.spec\.ts$/,
		["browser-trace"],
	],
	// Pure (hunks and texts in, placements out), but where threads sit on
	// the re-review and agent pages follows it (CAR-95).
	[/^src\/shared\/tracer\//, ["rereview", "agent"]],
	// The similarity pairing: the side-by-side view's pairs and the
	// tracer's (CAR-95).
	[
		/^src\/shared\/(linePairing|tokenize|hunkPairs)\.ts$/,
		["linePairing", "inlineDiff", "rereview", "agent"],
	],
	// The petal burst (CAR-404): its shapes and layer; where writes fire it
	// (threadWrites, the send buttons) stay unmapped: every page.
	[
		/^src\/web\/flair\/petalBurst|^src\/web\/flair\/PetalBursts|^e2e\/petal-burst\.spec\.ts$/,
		["petal-burst"],
	],
	// The glossary (CAR-335): its model and matcher, its store and its
	// routes; the underlines, card and panel are its own spec's.
	[
		/^src\/shared\/glossary\.ts$|^src\/server\/glossary\/|^e2e\/glossary\.spec\.ts$/,
		["glossary", "glossary-books"],
	],
	// Review artifacts (CAR-438): the store, the carry rule, the synthetic
	// snapshot and its marks, the shared types and the agent's tools; the
	// spec is its own. Artifacts are files of Files changed (a pseudo-folder
	// first in its tree, one progress bar): its page, tree, file, body,
	// chips, marks and selection bar, and the session's revision routes
	// that serve them, run the spec too.
	[
		/^src\/server\/artifacts\/|^src\/web\/artifacts\/|^src\/shared\/artifacts\.ts$|^src\/server\/mcp\/artifacts\.test\.ts$|^e2e\/artifacts\.spec\.ts$/,
		["artifacts", "artifacts-github", "artifacts-sync"],
	],
	// GitHub's PR artifacts, pulled into them (CAR-575): its own spec.
	[/^e2e\/artifacts-github\.spec\.ts$/, ["artifacts-github"]],
	// And pushed there, per artifact (CAR-613): its own spec.
	[/^e2e\/artifacts-sync\.spec\.ts$/, ["artifacts-sync"]],
	[
		/^src\/web\/files\/(FilesPage|FileTree|fileOrder|FileDiff|DiffBody|KindChip|source|useSetStates|stateSync|SelectionBar|selectionActions)\.tsx?$|^src\/server\/session\.ts$/,
		["artifacts", "artifacts-github", "artifacts-sync"],
	],
	// Glossary books (CAR-377): the panel's strip, pickers and entry books.
	[
		/^src\/web\/glossary\/(?!.*\.test\.tsx?$)|^e2e\/glossary-books\.spec\.ts$/,
		["glossary", "glossary-books"],
	],
	// Confirm on second click (Files changed's resets, the book menu's
	// Remove and Delete): the specs that press an armed item.
	[
		/^src\/web\/confirmArm\.ts$/,
		["files", "rereview", "bloom", "mobile", "glossary-books"],
	],
	// Used in (CAR-382): an entry's places, its section and the card's count.
	[
		/^src\/web\/glossary\/usedIn\/|^e2e\/glossary-used-in\.spec\.ts$/,
		["glossary-used-in", "glossary"],
	],
	// The pinned-right path scroller (CAR-382): the file headers' path and
	// Used in's file headers.
	[/^src\/web\/pinnedRight\.tsx?$/, ["files", "mobile", "glossary-used-in"]],
	// Clone maintenance (CAR-325): off under the test harness, so no spec
	// reaches it; its unit tests are the coverage.
	[/^src\/server\/maintenance\.ts$/, []],
	// The Chrome extension (CAR-370): its code, build, notes and e2e
	// harness run its Playwright project's specs (extension/e2e).
	[
		/^extension\/(?!e2e\/.+\.spec\.ts$)|^scripts\/e2e(-args)?\.mjs$/,
		EXTENSION_SPECS,
	],
	// Its crb side: Global settings' section, its bridge, the endpoint and
	// the shared messages; the section without the extension and on a
	// phone (extension-settings), and Global settings at large (update).
	[
		/^src\/shared\/extension\.ts$|^src\/server\/extension\.ts$|^src\/web\/settings\/(ExtensionSection|extensionBridge|browserKind|parts)\.tsx?$/,
		[...EXTENSION_SPECS, "extension-settings", "update"],
	],
	// Release notes' formats and text rule (CAR-192): pure, its unit tests
	// and the release scripts' are the coverage.
	[/^src\/shared\/releaseNotes\.ts$/, []],
	// The re-review engine (shape, interdiff, carry): the methodology
	// matrix drives it end to end, the Files page's graph and since view
	// read its answers.
	[/^src\/(server|shared)\/rereview\//, ["methodology", "rereview"]],
	// Thread placement in the page: the changed card, the unplaced list,
	// the trailing group; Files changed's threads at large.
	[
		/^src\/web\/files\/(ThreadFate|NotInComparison|threadPlacement|ThreadRow)\.tsx?$/,
		["rereview", "files-threads"],
	],
	// Thread moves (CAR-139): the handle, move mode and "Place here", the
	// `moved` chip and Undo, the routes, the fold in the agent threads ref.
	[
		/^src\/web\/files\/(threadMove|SelectionBar|ThreadFate|ThreadRow|NotInComparison|ThreadsPanel|threadRows|threadPlacement)\.tsx?$|^src\/web\/agent\/(AgentThreadCard|AgentUnplaced|placeable)\.tsx?$|^src\/web\/sticky\.ts$|^src\/shared\/rereview\/moves\.ts$|^src\/server\/rereview\/(threads|moveBody)\.ts$|^src\/server\/agent\/store\.ts$|^e2e\/thread-move(-agent)?\.spec\.ts$/,
		["thread-move", "thread-move-agent"],
	],
	// The tree's Threads tab: its rows, its state, the tree's tabs, and
	// who spoke last (the server's thread summaries).
	[
		/^src\/web\/files\/(ThreadsPanel|threadRows|sidebarState|FileTree|FilesPage|landing)\.tsx?$|^src\/server\/overview\.ts$|^e2e\/threads-tab\.spec\.ts$/,
		["threads-tab"],
	],
	// The patch set graph, the toast and the since view (the comparison).
	[
		/^src\/web\/files\/(PatchsetGraph|HeadToast|graphCards|comparison|FilesPage|FileDiff|DiffBody|FileTree|ProgressBar|PicadoMeter|meterWidths|useSetStates|landing)\.tsx?$|^src\/web\/(App|shortcuts)\.tsx$|^e2e\/pr-setup\.ts$/,
		["rereview"],
	],
	// The reviewer's agent: review buddy's span threads and the thread
	// agent (a conversation per GitHub thread), web and server.
	[
		/^src\/(web|server)\/agent\/|^test\/fake-acp\//,
		[
			"agent",
			"agent-setup",
			"thread-agent",
			"agent-join",
			"agent-open",
			"agent-reads",
			"review-conversation",
			"agent-comment",
			"agent-comment-github",
		],
	],
	// The review conversation's drawer: mounted and pushing the page in App,
	// the comparison it sends published by Files changed.
	[
		/^src\/web\/(App|shortcuts)\.tsx$|^src\/web\/files\/(FilesPage|SyncNotices)\.tsx$|^src\/server\/mcp\/|^e2e\/agent-ui\.ts$/,
		["review-conversation"],
	],
	// The join bar sits above the header (App), the setup line's key (app.ts).
	[/^src\/web\/App\.tsx$|^src\/server\/app\.ts$/, ["agent-join"]],
	// What the thread agent lives in: the thread cards (Overview, Files
	// changed, unplaced and not in comparison), their reply box and
	// Resolve, Resolve's close in Files changed, and the routes.
	[
		/^src\/web\/threads\/|^src\/web\/files\/(ThreadRow|ThreadFate|NotInComparison)\.tsx$|^src\/web\/files\/resolveCollapse\.ts$|^src\/web\/overview\/OverviewPage\.tsx$|^src\/server\/app\.ts$/,
		["thread-agent"],
	],
	[
		/^src\/web\/(overview|threads)\/|^src\/server\/(overview|overviewRead|threadCode|timeline)\.ts$|^src\/web\/(GithubHtml|githubHtml|sanitizeGithubHtml)/,
		["overview", "timeline", "mobile"],
	],
	// Avatar halos (CAR-407): the halo itself, and where it sits.
	[
		/^src\/web\/brand\/AvatarHalo\.tsx$|^e2e\/(avatar-halo\.spec|halo-ui)\.ts$/,
		["avatar-halo", "home"],
	],
	[
		/^src\/web\/threads\/people\.tsx$|^src\/web\/overview\/Timeline\.tsx$/,
		["avatar-halo"],
	],
	[
		/^src\/web\/threads\//,
		["files-threads", "thread-people", "agent-comment", "agent-comment-github"],
	],
	[
		/^src\/web\/files\/(ThreadRow|FilesPage)\.tsx$|^src\/web\/overview\/OverviewPage\.tsx$|^test\/fake-gh\/(demo-threads|showcase)\.ts$|^src\/web\/index\.css$/,
		["thread-people"],
	],
	[
		/^src\/web\/threads\/|^src\/web\/overview\/(OverviewPage|WriteWarnings)\.tsx$|^src\/web\/files\/(SyncNotices|ThreadRow)\.tsx$|^src\/server\/(threadWrites|app)\.ts$/,
		["thread-writes", "comment-edits"],
	],
	[
		/^src\/web\/files\/|^src\/server\/diff\//,
		[
			"files",
			"hunk-context",
			"files-threads",
			"sticky",
			"invisibles",
			"whitespace",
			"ws-split",
			"sideBySide",
			"mobile",
			"saves",
			"tree-resize",
			"find",
			"gutter-pin",
			"diff-scrollbar",
			"keepalive",
		],
	],
	[
		/^src\/web\/files\/find\/|^src\/web\/code\/Invisibles\.tsx$|^src\/web\/App\.tsx$|^src\/server\/diff\/snapshot\.ts$/,
		["find", "chapters-find"],
	],
	// The app header's row (tabs, compact title, Find in PR, Refresh).
	[
		/^src\/web\/App\.tsx$|^src\/web\/files\/find\/FindButton\.tsx$/,
		["keepalive", "sticky"],
	],
	[
		/^src\/web\/(viewSettings|useMedia)\.ts$|^src\/web\/Tooltip\.tsx$/,
		["tree-resize"],
	],
	[
		/^src\/web\/files\/(codeSpan|linePicks|selectionActions|SelectionBar|DiffBody|FileDiff|SyncNotices)\.tsx?$|^src\/web\/threads\/(NewThread|newThreads|drafts|threadWrites|spanMarks)\.tsx?$|^src\/web\/code\/Invisibles\.tsx$|^src\/server\/(newThreads|marker)\.ts$/,
		["new-threads"],
	],
	[
		/^src\/web\/threads\/(threadWrites|refusals|drafts)\.ts$|^src\/web\/files\/(SyncNotices|RefusedWrites|useSetStates|FileDiff|DiffBody)\.tsx?$/,
		["refused-writes"],
	],
	[
		/^src\/web\/verdict\/|^src\/server\/verdict\.ts$|^src\/web\/(App|pages|router)\.tsx?$|^src\/web\/files\/(FilesPage|RefusedWrites|PatchsetGraph)\.tsx$|^src\/web\/threads\/(threadWrites|refusals)\.ts$/,
		["verdict"],
	],
	// The verdict and the since view follow Ignore whitespace (CAR-184).
	[
		/^src\/web\/verdict\/VerdictCard\.tsx$|^src\/shared\/pieces\.ts$/,
		["ws-split"],
	],
	// The markable invariant: whatever renders units, keys their lines or
	// saves their states (docs/product-rules.md).
	[
		/^src\/web\/files\/(DiffBody|FileDiff|FilesPage|whitespace|sideBySide|since|useSince|useSetStates|stateSync)\.tsx?$|^src\/server\/(rereview\/engine|diff\/hunks)\.ts$|^test\/markable(-harness)?\.tsx?$|^src\/shared\/pieces\.ts$/,
		["markable"],
	],
	// Custom renderers (CAR-38): the seam, the "Show as" chip, the image
	// type table; FileDiff and DiffBody hold the seam.
	[
		/^src\/web\/files\/renderers\/|^src\/shared\/imageTypes|^src\/web\/files\/(FileDiff|DiffBody)\.tsx$/,
		["image-renderer"],
	],
	// The Mermaid renderer (CAR-436): its view, the blob route's text, the
	// fences it draws in a Markdown file.
	[
		/^src\/web\/files\/renderers\/(mermaid\/|index\.ts$|ViewSwitch\.tsx$|markdown\/MdContent\.tsx$)|^src\/shared\/mermaidPath\.ts$|^src\/web\/files\/FileDiff\.tsx$/,
		["mermaid-renderer"],
	],
	// The view switch's bar pinned mid-file, a switch keeping the place (CAR-317).
	[/^src\/web\/files\/(renderers\/|FileDiff\.tsx$)/, ["view-bar"]],
	[/^src\/server\/review\//, ["files", "persistence"]],
	// score-carry.test.ts's example corpus.
	[/^test\/fixtures\/score-carry\//, []],
	// score-diff.test.ts's seed corpus (CAR-450).
	[/^test\/fixtures\/score-diff\//, []],
	// HunkRows' runs and pairs, pure (DiffBody's, CAR-450).
	[
		/^src\/web\/files\/hunkLayout\.ts$/,
		["markable", "inlineDiff", "linePairing", "split-lines"],
	],
	// Unit-test data (wordBlocks.fixture.test.ts); inlineDiff.spec.ts reads
	// a few of its cases.
	[/^test\/fixtures\/inline-diff\//, ["inlineDiff"]],
	[
		/^src\/web\/files\/(wordDiff|wordBlocks|wordWork|wordWorker|whitespace)\.ts$|^src\/web\/code\/Invisibles\.tsx$|^src\/web\/files\/DiffBody\.tsx$/,
		["inlineDiff"],
	],
	// Inline diff step 2: similarity pairs read together (CAR-30).
	[
		/^src\/web\/files\/(linePairing|pairOrder|wordBlocks|whitespace|sideBySide|hiddenLines|DiffBody)\.tsx?$/,
		["linePairing"],
	],
	// A line split or joined: its group, bracket and marks (CAR-130).
	[
		/^src\/web\/files\/(GroupBracket|groupSpans|pairOrder|sideBySide|whitespace|wordDiff|wordWork|wordWorker|hiddenLines|ThreadRow|DiffBody)\.tsx?$|^src\/shared\/hunkPairs\.ts$|^e2e\/split-lines\.spec\.ts$/,
		["split-lines"],
	],
	[
		/^src\/server\/home\/|^src\/shared\/home(Sections)?\.ts$/,
		["home-api", "home"],
	],
	[/^src\/web\/home\/|^src\/web\/router\.tsx$/, ["home"]],
	// Home's triage slots (CAR-604): their read, Analyze and the row's place
	// for them. The queue behind them is triage/'s, above.
	[
		/^src\/server\/home\/(triageSlots|routes|started)\.ts$|^src\/web\/home\/(TriageSlot|PrRow|HomePage|homeApi)\.tsx?$/,
		["triage-home"],
	],
	// What the triage Overview's buttons share with Home and the verdict:
	// Snooze's choices and writes, and what a review would replace.
	[
		/^src\/web\/home\/(RowActions|homeApi|snooze)\.tsx?$|^src\/web\/verdict\/standing\.ts$/,
		["triage-paths"],
	],
	[/^src\/web\/code\//, ["invisibles", "whitespace", "files"]],
	[/^src\/web\/shortcuts\.tsx$/, ["shortcuts", "settings", "home"]],
	[
		/^src\/web\/(Settings\.tsx|viewSettings\.ts)$/,
		["settings", "invisibles", "whitespace", "sideBySide", "shortcuts"],
	],
	// crb's self-update: the toast, What's new, Global settings, the gear's
	// row to it, the release notes they read.
	[
		/^src\/(server|shared)\/update|^src\/shared\/(whatsNew|releaseNotes)\.ts$|^src\/web\/(UpdateToast|UpdateCommand|UpdateByHand|WhatsNew|Settings)\.tsx$|^src\/web\/settings\/|^src\/web\/home\/HomePage\.tsx$/,
		["update"],
	],
	[/^src\/web\/sticky\.ts$/, ["sticky", "files"]],
	[
		/^src\/server\/asOf\.ts$|^src\/web\/RelativeTime\.tsx$/,
		["asof", "overview", "pinned-head"],
	],
	[/^src\/server\/pinnedHead\.ts$/, ["pinned-head"]],
	[/^src\/server\/agent\/|^test\/fake-acp\//, ["agent", "agent-join"]],
	// crb's MCP (joined sessions, and the spawned agent's tools and bridge).
	[/^src\/server\/mcp\//, ["agent", "agent-join", "agent-reads"]],
	[
		/^src\/web\/(brand\/|Tooltip\.tsx$|theme)|^src\/web\/index\.css$/,
		["design", "mobile", "canvas"],
	],
	// The marigold bloom (CAR-401): where it hooks in (a file's status, the
	// meter, the own-mark note) and its own spec.
	[
		/^src\/web\/brand\/(Bloom|bloomRules)\.tsx?$|^src\/web\/index\.css$|^src\/web\/files\/(FileDiff|ProgressBar|useSetStates)\.tsx?$|^e2e\/bloom\.spec\.ts$/,
		["bloom"],
	],
	// The move on's smooth scroll (CAR-401): the bloom spec checks it; the
	// move on itself is the files spec's.
	[/^src\/web\/files\/smoothScroll\.ts$/, ["bloom", "files"]],
	// Syntax colors: the hidden-characters spec reads them on its lines.
	[/^src\/web\/files\/highlight\.ts$/, ["invisibles"]],
	// A landing's and a chapter page's scroll wait for a press (CAR-628).
	[/^src\/web\/files\/press\.ts$/, ["address", "chapters-links"]],
	[/^src\/web\/pageActive\.ts$/, ["keepalive"]],
	[/^src\/server\/access\.ts$|^src\/web\/accessKey\.ts$/, ["cli", "keepalive"]],
	// The server log's failure line (CAR-271): placements failing.
	[/^src\/server\/errorLog\.ts$/, ["thread-placement"]],
	[/^test\/methodology-fixture\.ts$/, ["methodology"]],
	// Only src/cli.test.ts preloads it.
	[/^test\/module-log\.mjs$/, []],
	// The CPU-ratio helpers: unit tests' alone.
	[/^test\/cpu\.ts$/, []],
	[/^e2e\/files-ui\.ts$/, ["files", "sticky", "mobile", "gutter-pin"]],
	[
		/^e2e\/agent-ui\.ts$/,
		["agent", "agent-setup", "agent-join", "thread-agent"],
	],
	[
		/^src\/(cli|main|client)\.ts$|^src\/server\/(serve|registry|serverState|config|paths|version|app)\.ts$|^src\/web\/(router\.tsx|reviewId\.ts|api\.ts|App\.tsx|pages\.tsx)$|^scripts\/build-info\.mjs$/,
		["serve", "cli"],
	],
];
// Shared plumbing: anything here can break any spec.
const ALL =
	/^(e2e\/(fixtures|pr-setup|crb-process|global-setup)\.ts|test\/(fake-gh|git-fixture)|playwright\.config|vite\.config|package\.json|pnpm-lock|tsconfig)/;

const e2e = new Set();
let allE2e = false;
const reasons = [];
for (const file of changed) {
	// Unit-test-only files.
	if (
		/\.test\.tsx?$|^test\/(setup|diff-fixture|pr-fixture|methodology-matrix|rereview-fixture)\.ts$|^vitest\.config/.test(
			file,
		)
	) {
		continue;
	}
	const spec =
		file.match(/^e2e\/(.+)\.spec\.ts$/) ??
		file.match(/^(extension\/e2e\/.+)\.spec\.ts$/);
	if (spec?.[1]) {
		e2e.add(spec[1]);
		continue;
	}
	if (ALL.test(file)) {
		allE2e = true;
		reasons.push(`${file} -> all`);
		continue;
	}
	const matched = E2E_MAP.filter(([re]) => re.test(file));
	if (matched.length) {
		for (const s of matched.flatMap(([, s]) => s)) e2e.add(s);
	} else if (/^(src|e2e|test)\//.test(file)) {
		allE2e = true;
		reasons.push(`${file} -> all (unmapped)`);
	}
}
for (const s of e2e) if (!specs.includes(s)) e2e.delete(s);

console.log(`verify:fast against ${base}: ${changed.length} changed file(s)`);
for (const r of reasons) console.log(`  ${r}`);
console.log(
	`  e2e: ${allE2e ? "all specs" : e2e.size ? [...e2e].join(", ") : "none"}${
		(allE2e || e2e.size) && process.env.CRB_NO_PHONE === "1"
			? " (no phone)"
			: ""
	}`,
);

// Changes that make Vitest --changed rerun every unit file (its config and
// what the config loads), or that every file runs through: the unit steps
// tell the queue they are a full run (CRB_QUEUE_FULL), though no file list
// says so.
const RERUN_ALL =
	/^(vitest\.config|vite\.config)\.|^package\.json$|^pnpm-lock\.yaml$|^tsconfig[^/]*\.json$|^test\/(setup|real-gh-trap|trace-setup|trace-run)\.ts$|^scripts\/(queue-guard|queue-config|queue-line|flake-check-args)\.mjs$|^scripts\/test-profile\//;
const unitAll = changed.filter((f) => RERUN_ALL.test(f));
if (unitAll.length) console.log(`  unit: all (${unitAll[0]} changed)`);
const fullEnv = { ...process.env, CRB_QUEUE_FULL: "1" };

/** A test step, run in its turn on the machine (scripts/queue.mjs). */
const queued = (...cmd) => ["node", ["scripts/queue.mjs", ...cmd]];

const steps = [
	["pnpm", ["lint"]],
	["pnpm", ["typecheck"]],
	[
		...queued(
			"pnpm",
			"exec",
			"vitest",
			"run",
			"--changed",
			base,
			"--passWithNoTests",
		),
		unitAll.length ? fullEnv : undefined,
	],
];
// src/cli.test.ts only spawns the CLI, so --changed never finds it through
// imports: it runs whenever the CLI's module graph may have changed.
const cliGraph = changed.filter((f) =>
	/^src\/(cli|main|client)\.ts$|^src\/server\/|^test\/module-log\.mjs$/.test(f),
);
if (cliGraph.length && !changed.includes("src/cli.test.ts")) {
	console.log(`  unit: src/cli.test.ts (${cliGraph[0]} changed)`);
	steps.push(queued("pnpm", "exec", "vitest", "run", "src/cli.test.ts"));
}
if (allE2e || e2e.size) {
	// Builds, then runs in its turn on a dist no other build in this tree
	// changes while it runs (scripts/e2e.mjs).
	const files = allE2e ? [] : [...e2e].map(specFile);
	steps.push([
		"node",
		["scripts/e2e.mjs", ...files, ...passthrough],
		allE2e ? fullEnv : undefined,
	]);
}

for (const [cmd, a, env] of steps) {
	console.log(`\n$ ${env ? "CRB_QUEUE_FULL=1 " : ""}${cmd} ${a.join(" ")}`);
	if (dryRun) continue;
	const { status } = spawnSync(cmd, a, { stdio: "inherit", env });
	if (status !== 0) process.exit(status ?? 1);
}
