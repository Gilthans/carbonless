import { DEFAULT_DIMENSIONS } from "../../../src/server/triage/defaults";
import type { Dimension, Score } from "../../../src/shared/triage";
import { defineCase, text } from "../case";

/**
 * The triage Overview (CAR-604), finished: an analysis of two pushes with the
 * reviewer's edits, sent back once. Hushlane, its library and its numbers are
 * invented. The two images are on the base branch, so the PR's diff is the
 * code alone; the description names them at that branch of the gallery.
 */
const NAME = "triage-overview";
const image = (name: string) => `docs/images/${name}.svg`;
const imageUrl = (name: string) =>
	`https://raw.githubusercontent.com/Gilthans/carbonless-gallery/refs/heads/base/${NAME}/${image(name)}`;
const BEFORE = imageUrl("my-holds-before");
const AFTER = imageUrl("my-holds-after");
const TRIAL = "https://example.com/hushlane/holds-trial";

/** "My holds", two books on the shelf; `chips`: what the first one's row says beside it. */
const myHolds = (...chips: [string, string][]) =>
	text(
		'<svg xmlns="http://www.w3.org/2000/svg" width="480" height="240" viewBox="0 0 480 240" font-family="sans-serif">',
		'  <rect width="480" height="240" fill="#f7f4ee"/>',
		'  <text x="24" y="42" font-size="20" font-weight="700" fill="#2b2a27">My holds</text>',
		'  <rect x="24" y="62" width="432" height="72" rx="8" fill="#ffffff" stroke="#d9d2c4"/>',
		'  <text x="40" y="92" font-size="16" font-weight="700" fill="#2b2a27">The Salt Orchard</text>',
		'  <text x="40" y="116" font-size="13" fill="#6b665c">Waiting at Mill Street</text>',
		...chips.flatMap(([label, colour], i) => [
			`  <rect x="286" y="${72 + i * 28}" width="154" height="24" rx="12" fill="${colour}"/>`,
			`  <text x="363" y="${89 + i * 28}" font-size="12" font-weight="700" text-anchor="middle" fill="#ffffff">${label}</text>`,
		]),
		'  <rect x="24" y="146" width="432" height="72" rx="8" fill="#ffffff" stroke="#d9d2c4"/>',
		'  <text x="40" y="176" font-size="16" font-weight="700" fill="#2b2a27">Nine Quiet Rooms</text>',
		'  <text x="40" y="200" font-size="13" fill="#6b665c">Waiting at Mill Street</text>',
		"</svg>",
	);

const REMIND = "src/holds/remind.ts";
const HOLDS = "src/holds/holds.ts";
const NIGHTLY = "src/jobs/nightly.ts";
const SEND = "src/mail/send.ts";
const ROW = "src/web/HoldRow.tsx";
const TEST = "test/remind.test.ts";
const UP = "migrations/0042_holds_reminded_at.sql";
const DOWN = "migrations/0042_holds_reminded_at.down.sql";

const send = text(
	'import { queue } from "./queue";',
	"",
	"/** Queues a mail. A bounce is the mail worker's to log: it never throws here. */",
	"export async function sendMail(",
	"\tto: string,",
	"\tsubject: string,",
	"\tbody: string,",
	"): Promise<void> {",
	"\tawait queue.push({ to, subject, body });",
	"}",
);
const nightly = (reminds: boolean) =>
	text(
		'import { today } from "../clock";',
		'import { expireHolds } from "../holds/expire";',
		...(reminds ? ['import { remindReaders } from "../holds/remind";'] : []),
		"",
		"/** Runs at 02:00, one branch after another. */",
		"export async function nightly(branch: string): Promise<void> {",
		"\tawait expireHolds(branch, today(branch));",
		...(reminds ? ["\tawait remindReaders(branch);"] : []),
		"}",
	);
const row = (chips: boolean) =>
	text(
		'import type { Hold } from "../holds/holds";',
		"",
		`export function HoldRow({ hold${chips ? ", tomorrow" : ""} }: { hold: Hold${chips ? "; tomorrow: string" : ""} }) {`,
		"\treturn (",
		'\t\t<li className="hold">',
		"\t\t\t<b>{hold.title}</b>",
		"\t\t\t<span>Waiting at {hold.branch}</span>",
		...(chips
			? [
					'\t\t\t{hold.lastDay === tomorrow && <em className="late">Last day tomorrow</em>}',
					'\t\t\t{hold.remindedAt && <em className="sent">Reminder sent</em>}',
				]
			: []),
		"\t\t</li>",
		"\t);",
		"}",
	);
const holds = (reminded: boolean) =>
	text(
		'import { db } from "../db";',
		"",
		"export interface Hold {",
		"\tid: number;",
		"\treader: string;",
		"\ttitle: string;",
		"\tbranch: string;",
		"\t/** The last day it waits on the shelf, YYYY-MM-DD at its branch. */",
		"\tlastDay: string;",
		...(reminded
			? [
					"\t/** When its reader was told that the day is near. */",
					"\tremindedAt: Date | null;",
				]
			: []),
		"}",
		"",
		"/** The holds of `branch` still on the shelf whose last day is `day`. */",
		"export const holdsLapsingOn = (branch: string, day: string) =>",
		"\tdb.all<Hold>(",
		'\t\t"select * from holds where branch = ? and last_day = ? and picked_up_at is null",',
		"\t\tbranch,",
		"\t\tday,",
		"\t);",
	);
const remind = (counts: boolean) =>
	text(
		'import { closedOn } from "../branches";',
		'import { addDays, today } from "../clock";',
		'import { db } from "../db";',
		'import { sendMail } from "../mail/send";',
		...(counts ? ['import { metrics } from "../metrics";'] : []),
		'import { type Hold, holdsLapsingOn } from "./holds";',
		"",
		'const subject = "Last day tomorrow: ";',
		"",
		"/** Mails the readers of `branch` whose holds lapse tomorrow, once a hold. */",
		"export async function remindReaders(branch: string): Promise<number> {",
		"\tconst tomorrow = addDays(today(branch), 1);",
		"\t// Its holds wait until it opens again.",
		"\tif (await closedOn(branch, tomorrow)) return 0;",
		"\tlet sent = 0;",
		"\tfor (const hold of await holdsLapsingOn(branch, tomorrow)) {",
		"\t\tif (!(await claim(hold))) continue;",
		"\t\tawait sendMail(hold.reader, subject + hold.title, letter(hold));",
		"\t\tsent++;",
		"\t}",
		...(counts ? ['\tmetrics.count("holds.reminded", sent, { branch });'] : []),
		"\treturn sent;",
		"}",
		"",
		"/** Marks `hold` as reminded; false when a run before this one did. */",
		"async function claim(hold: Hold): Promise<boolean> {",
		"\tconst { changes } = await db.run(",
		'\t\t"update holds set reminded_at = now() where id = ? and reminded_at is null",',
		"\t\thold.id,",
		"\t);",
		"\treturn changes === 1;",
		"}",
		"",
		"const letter = (hold: Hold) =>",
		'\t[hold.title, "waits for you until tomorrow evening at", hold.branch].join(" ");',
	);
const test = text(
	'import { expect, it } from "vitest";',
	'import { remindReaders } from "../src/holds/remind";',
	'import { outbox, seedHold } from "./helpers";',
	"",
	'it("mails the reader the night before the last day", async () => {',
	'\tawait seedHold({ title: "The Salt Orchard", lapsesIn: 1 });',
	'\tawait seedHold({ title: "Nine Quiet Rooms", lapsesIn: 2 });',
	'\texpect(await remindReaders("mill-street")).toBe(1);',
	'\texpect(outbox()[0]?.subject).toBe("Last day tomorrow: The Salt Orchard");',
	"});",
	"",
	'it("reminds once, however often the job runs", async () => {',
	"\tawait seedHold({ lapsesIn: 1 });",
	'\tawait remindReaders("mill-street");',
	'\texpect(await remindReaders("mill-street")).toBe(0);',
	"\texpect(outbox()).toHaveLength(1);",
	"});",
	"",
	'it("leaves out a hold that was picked up", async () => {',
	"\tawait seedHold({ lapsesIn: 1, pickedUp: true });",
	'\texpect(await remindReaders("mill-street")).toBe(0);',
	"});",
);

/** The lines of `content` from the one holding `first` to the next that is `last`. */
function range(content: string, first: string, last: string): [number, number] {
	const all = content.split("\n");
	const from = all.findIndex((l) => l.includes(first));
	const to = all.findIndex((l, i) => i > from && l === last);
	if (from < 0 || to < 0) throw new Error(`no lines from ${first} to ${last}`);
	return [from + 1, to + 1];
}

/** One of crb's five default dimensions, scored. */
function scored(
	id: string,
	score: Score,
	headline: string,
	details: string,
): Dimension {
	const known = DEFAULT_DIMENSIONS.find((d) => d.id === id);
	if (!known) throw new Error(`no dimension ${id}`);
	return { ...known, score, headline, details };
}

// What the description says, quoted by the evidence as it is there.
const FELL = "holds nobody picked up fell from 18% to 11%";
const CALLS = "the desk took about 40 calls a week about holds that had lapsed";
const CLOSED =
	"A branch that is closed tomorrow is left out: its holds wait until its next open day";

const PICTURES = {
	id: "pictures",
	title: "Readers see that a book is about to go back",
	details:
		"“My holds” says **Last day tomorrow** and **Reminder sent** on the row itself, so the mail isn't the only place to learn it.",
	sources: [{ link: BEFORE }, { link: AFTER }],
};
const TRIAL_ITEM = {
	id: "trial",
	title: "Fewer books go back unread",
	details:
		"Two weeks at one branch, against the two weeks before. One branch is a small sample.",
	sources: [{ description: FELL }, { link: TRIAL }],
};
const DESK = {
	id: "desk",
	title: "Fewer calls to the desk",
	details: "The calls before are counted; the ones after aren't.",
	sources: [{ description: CALLS }],
};
const once = (code: string) => ({
	id: "once",
	title: "A reader is reminded once, however often the job runs",
	details:
		"`claim` sets `reminded_at` in one `update … where reminded_at is null` before the mail is queued, so a second run finds nothing to send.",
	sources: [
		{ file: TEST, range: range(test, "reminds once", "});") },
		{ file: REMIND, range: range(code, "async function claim", "}") },
	],
});
const BOUNCE = {
	id: "bounce",
	title: "A bounced mail doesn't stop the run",
	details: "`sendMail` only queues; the mail worker logs a bounce.",
	sources: [{ file: SEND, range: range(send, "Queues a mail", "}") }],
};

export default defineCase({
	name: NAME,
	title: "triage-overview: is this PR ready for review? A finished triage",
	readme:
		"The **Overview** as an agent and the reviewer leave it (CAR-604): five scored dimensions, evidence tied to its sources, asks for the author and four big buttons. PS1 was sent back; PS2 shows what became of each ask, which scores moved, and what the agent now says over the reviewer's own edits.",
	base: {
		message: `${NAME}: the holds of a small library`,
		files: {
			[HOLDS]: holds(false),
			[NIGHTLY]: nightly(false),
			[SEND]: send,
			[ROW]: row(false),
			[image("my-holds-before")]: myHolds(),
			[image("my-holds-after")]: myHolds(
				["Last day tomorrow", "#b4532a"],
				["Reminder sent", "#3f7d58"],
			),
		},
	},
	patchsets: [
		{
			message: "Remind readers the day before a hold lapses",
			files: {
				[UP]: text(
					"-- When a hold's reader was told that its last day is near.",
					"alter table holds add column reminded_at timestamptz;",
					"create index holds_to_remind on holds (last_day) where reminded_at is null;",
				),
				[HOLDS]: holds(true),
				[REMIND]: remind(false),
				[NIGHTLY]: nightly(true),
				[ROW]: row(true),
				[TEST]: test,
			},
			triage: {
				agent: "Gallery agent",
				analysis: {
					summary:
						"Mails readers the night before a held book goes back to the shelves, and says so on “My holds”. The nightly job sends the mails, and a new column remembers who was told.",
					dimensions: [
						scored(
							"blast-radius",
							4,
							"Mails every reader with a hold, from the nightly job",
							"A mistake here reaches readers' inboxes, and a mail can't be called back. It runs in the same job as `expireHolds`, so a throw would stop what comes after it.",
						),
						scored(
							"verifiability",
							2,
							"The main path is tested, a closed branch isn't",
							"Sending, sending twice and a hold picked up each have a test. A closed branch and the time zone don't.",
						),
						scored(
							"monitoring",
							4,
							"Nothing says how many mails went out",
							"`remindReaders` returns the count and `nightly` drops it: a night with no mails looks like any other.",
						),
						scored(
							"fixability",
							4,
							"A new column and index, with no way down",
							`\`${UP}\` has no down migration, so a rollback needs one written that night.`,
						),
						scored(
							"comprehension-debt",
							1,
							"Some forty lines that read like `expireHolds`",
							"",
						),
					],
					value: [PICTURES, TRIAL_ITEM, DESK],
					safety: [once(remind(false)), BOUNCE],
					asks: [
						{
							id: "rollback",
							text: "Add a down migration for `reminded_at` and its index.",
							why: "A rollback at night shouldn't need new SQL",
							dimension: "fixability",
						},
						{
							id: "alert",
							text: "Count the reminders sent, and alert when a branch sends none for two nights.",
							why: "Nobody would notice a night that sent nothing",
							dimension: "monitoring",
						},
						{
							id: "closed",
							text: "Say in the description what happens to a hold when its branch is closed the next day.",
						},
					],
					recommendation: {
						path: "send-back",
						reason: "It mails every reader, with no rollback and no count",
					},
				},
				edits: [
					{
						target: { kind: "dimension", id: "blast-radius" },
						field: "score",
						value: 3,
					},
					{ target: { kind: "value", id: "desk" }, removed: true },
					{
						target: { kind: "ask", id: "clocks" },
						added: true,
						value:
							"What does “tomorrow” mean on the night the clocks change? A test of that night would settle it.",
					},
				],
				path: "send-back",
			},
		},
		{
			message: "Count the reminders, and a way down for the column",
			files: {
				[DOWN]: text(
					"drop index holds_to_remind;",
					"alter table holds drop column reminded_at;",
				),
				[REMIND]: remind(true),
			},
			triage: {
				agent: "Gallery agent",
				analysis: {
					summary:
						"Mails readers the night before a held book goes back to the shelves, and says so on “My holds”. This push counts the mails sent and adds a down migration.",
					dimensions: [
						scored(
							"blast-radius",
							4,
							"Mails every reader with a hold, from the nightly job",
							"A mistake here reaches readers' inboxes, and a mail can't be called back. There is still no way to turn it off without a release.",
						),
						scored(
							"verifiability",
							3,
							"The new count has no test",
							`\`${REMIND}\` now calls \`metrics.count\`, which no test looks at, and the night the clocks change is still untested.`,
						),
						scored(
							"monitoring",
							4,
							"The mails are counted, but nothing alerts",
							"`holds.reminded` is there to look at. Somebody has to look.",
						),
						scored(
							"fixability",
							2,
							"A revert and the down migration undo it",
							`\`${DOWN}\` drops the index and the column. What is lost is only who was reminded.`,
						),
						scored(
							"comprehension-debt",
							1,
							"Some forty lines that read like `expireHolds`",
							"",
						),
					],
					value: [PICTURES, TRIAL_ITEM, DESK],
					safety: [
						once(remind(true)),
						{
							id: "down",
							title: "The column can be taken out again",
							details: "",
							sources: [{ file: DOWN }],
						},
						BOUNCE,
						{
							id: "load",
							title: "The mail server copes with a night's reminders",
							details:
								"About 300 on a busy night, by the trial's numbers. Nothing in the PR shows a run of that size.",
							sources: [],
						},
					],
					asks: [
						{
							id: "alert",
							text: "Alert when `holds.reminded` stays at zero for two nights in a row.",
							why: "The count is there now; the alert isn't",
							dimension: "monitoring",
						},
					],
					suggestions: [
						{
							target: { kind: "dimension", id: "blast-radius" },
							field: "score",
							why: "Every reader with a hold gets this mail, and there is no switch to stop it",
						},
						{
							target: { kind: "value", id: "desk" },
							field: "presence",
							why: "The description now gives the number of calls",
						},
					],
					previousAsks: [
						{
							ask: "rollback",
							status: "answered",
							why: "It drops the index, then the column",
							sources: [{ file: DOWN, range: [1, 2] }],
						},
						{
							ask: "alert",
							status: "partly",
							why: "`holds.reminded` counts them; nothing alerts on it",
							sources: [
								{
									file: REMIND,
									range: range(remind(true), "metrics.count", "}"),
								},
							],
						},
						{
							ask: "closed",
							status: "answered",
							why: "In the description now",
							sources: [{ description: CLOSED }],
						},
						{
							ask: "clocks",
							status: "open",
							why: "No test of it, and no answer",
							sources: [],
						},
					],
					recommendation: {
						path: "prepare",
						reason: "The rollback is settled; the time zone needs a close read",
					},
				},
			},
		},
	],
	body: `**A finished triage: the Overview answers "is this ready for review?" before anyone reads the diff (CAR-604).**

The PR itself is made up. Hushlane is a library whose readers put books on hold.

> Readers often learn that a hold has lapsed when the book is gone. This mails them the night before, and says so on “My holds”.
>
> In a two-week trial at Mill Street, ${FELL} ([the numbers](${TRIAL})). Before it, ${CALLS}.
>
> ${CLOSED}, and are picked up the night before that one.

| Before | After |
| --- | --- |
| ![My holds, before](${BEFORE}) | ![My holds, after](${AFTER}) |

**What to look at.** The triage came with the PR (the banner says so): an agent's analysis of each push, with a reviewer's edits.

| Where on the Overview | What to see |
| --- | --- |
| Since you sent it back | PS1 (\`{ps1}\`) was sent back with four asks. PS2 (\`{ps2}\`) answers two, one in part, and leaves one open; each says why and links to what shows it. |
| Dimensions | **Verifiability** went up from 2 and **Fixability** down from 4. **Blast radius** has a person: the reviewer set it to 3. |
| Blast radius, opened | The agent still says 4 and why: **Accept** or **Dismiss**. The ? on each tile gives an example of a 1, a 3 and a 5. |
| Valuable | The before and after pictures from this description, a quote and a link. The reviewer had removed "Fewer calls to the desk": the agent asks to add it back. |
| Safe | A test's lines and the code they test open in Files changed, a file this PR doesn't touch opens on GitHub, and one claim has no source. |
| Ask the author | The agent's ask names the dimension it would lower. The one about the clocks is the reviewer's own. **Preview** shows the review as GitHub would. |
| The buttons | **Prepare For Review** is suggested, and on once your agent is connected. Send Back is off if this PR is your own. |

Change anything: it is yours until **Reset to preset**. Nothing on this page marks a line reviewed: Files changed has every line still to read.

Built with \`pnpm gallery-case ${NAME}\` (carbonless, \`scripts/gallery/cases/${NAME}.ts\`).

🤖 Generated with [Claude Code](https://claude.com/claude-code)
`,
});
