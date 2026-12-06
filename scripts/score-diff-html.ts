/**
 * The static page of a `pnpm score-diff --compare` run (`--html`): every
 * case whose rows changed, its before and after renderings side by side
 * (stacked on a phone), grouped by verdict (worse first). Self-contained:
 * no script, no external resource but none; the colors are tokens on
 * `:root` (dark: the app's diff tokens, src/web/index.css; light: their
 * day counterparts), and it works at 360px with each rendering scrolling
 * in its own box. Text from the corpus (code, ids, notes) is escaped.
 */
import type { Change, Stats, Verdict } from "./score-diff.js";

const esc = (s: string): string =>
	s
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");

const ORDER: readonly Verdict[] = [
	"worse",
	"improved",
	"unclear",
	"unlabelled",
];
const TITLES: Record<Verdict, string> = {
	worse: "Worse",
	improved: "Improved",
	unclear: "Unclear",
	unlabelled: "Unlabelled",
};

/** Word marks (⟦…⟧) as <mark>, the rest escaped. */
function marks(text: string): string {
	let out = "";
	let i = 0;
	for (;;) {
		const a = text.indexOf("⟦", i);
		if (a < 0) break;
		const b = text.indexOf("⟧", a);
		if (b < 0) break;
		out += `${esc(text.slice(i, a))}<mark>${esc(text.slice(a + 1, b))}</mark>`;
		i = b + 1;
	}
	return out + esc(text.slice(i));
}

/** A unified row's kind, from its gutter. */
function rowClass(line: string): string {
	if (line.startsWith("@@")) return "h";
	if (line.startsWith("──") || line.startsWith("===")) return "r";
	if (line.startsWith("~")) return "w";
	if (line.startsWith("-")) return "d";
	if (line.startsWith("+")) return "a";
	return "";
}

/** A side-by-side cell's kind, from the sign after its number. */
function cellClass(cell: string): string {
	const m = /^\s*\d*\s([-+~])/.exec(cell);
	if (!m) return "";
	return m[1] === "-" ? "d" : m[1] === "+" ? "a" : "w";
}

/** The lines of `b` not in a longest common subsequence with `a`. */
export function changedLines(a: string[], b: string[]): Set<number> {
	const out = new Set<number>();
	if (a.length * b.length > 4_000_000) {
		b.forEach((_, i) => {
			if (a[i] !== b[i]) out.add(i);
		});
		return out;
	}
	const n = a.length;
	const m = b.length;
	// dp[i][j]: the LCS of a[i..] and b[j..], flat.
	const dp = new Uint32Array((n + 1) * (m + 1));
	const at = (i: number, j: number) => dp[i * (m + 1) + j] ?? 0;
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			dp[i * (m + 1) + j] =
				a[i] === b[j]
					? at(i + 1, j + 1) + 1
					: Math.max(at(i + 1, j), at(i, j + 1));
		}
	}
	let i = 0;
	let j = 0;
	while (j < m) {
		if (i < n && a[i] === b[j]) {
			i++;
			j++;
		} else if (i < n && at(i + 1, j) >= at(i, j + 1)) {
			i++;
		} else {
			out.add(j);
			j++;
		}
	}
	return out;
}

/** Rows kept around a changed row; a longer stretch of unchanged rows folds to one line. */
const AROUND = 4;

function pre(text: string, other: string, sbs: boolean): string {
	const lines = text.split("\n");
	// A piece's or cluster's number shifts with the cut before it: not a change.
	const plain = (t: string) =>
		t.split("\n").map((l) => l.replace(/(piece|cluster) \d+/g, "$1"));
	const changed = changedLines(plain(other), plain(text));
	// Headings (hunks, runs, files) stay: they say where a row is.
	const near = (i: number) => {
		for (let k = i - AROUND; k <= i + AROUND; k++)
			if (changed.has(k)) return true;
		return /^(@@ |── |=== )/.test(lines[i] as string);
	};
	const shown: (string | number)[] = [];
	lines.forEach((_, i) => {
		if (near(i)) shown.push(i);
		else if (typeof shown[shown.length - 1] === "string") {
			const n = Number((shown.pop() as string).slice(1)) + 1;
			shown.push(`#${n}`);
		} else shown.push("#1");
	});
	const body = shown
		.map((at) => {
			if (typeof at === "string")
				return `<span class="row r">⋯ ${at.slice(1)} unchanged row(s)</span>`;
			const i = at;
			const line = lines[i] as string;
			const ch = changed.has(i) ? " c" : "";
			if (sbs && line.includes(" │ ")) {
				const at = line.indexOf(" │ ");
				const left = line.slice(0, at);
				const right = line.slice(at + 3);
				return `<span class="row${ch}"><span class="${cellClass(left)}">${marks(left)}</span><span class="sep"> │ </span><span class="${cellClass(right)}">${marks(right)}</span></span>`;
			}
			return `<span class="row ${rowClass(line)}${ch}">${marks(line)}</span>`;
		})
		.join("\n");
	return `<pre>${body}</pre>`;
}

const STAT_NAMES: [keyof Stats, string][] = [
	["pairs", "pairs"],
	["apart", "apart"],
	["tildeTwo", "~ two-sided"],
	["tildeOne", "~ one-sided"],
	["groups", "groups"],
	["marked", "marked lines"],
	["runs", "runs"],
	["lost", "lost lines"],
	["readMarked", "lines reading marked"],
];

function statDeltas(a: Stats, b: Stats): string {
	const bits = STAT_NAMES.filter(([k]) => a[k] !== b[k]).map(
		([k, name]) => `<span class="chip">${esc(name)} ${a[k]}→${b[k]}</span>`,
	);
	return bits.length ? `<div class="chips">${bits.join("")}</div>` : "";
}

/** A run's error, before and after, as the replay said it. */
function errors(ch: Change): string {
	const one = (when: string, e?: string) =>
		e === undefined
			? ""
			: `<p class="error"><b>Error ${when}:</b> <code>${esc(e)}</code></p>`;
	return one("before", ch.errorBefore) + one("after", ch.errorAfter);
}

/** A rendering's hunks: each from its `@@` line (a file's `===` line too). */
function hunksOf(text: string): string[] {
	const out: string[] = [];
	for (const line of text.split("\n")) {
		if (out.length === 0 || line.startsWith("@@ ") || line.startsWith("=== "))
			out.push(line);
		else out[out.length - 1] += `\n${line}`;
	}
	return out;
}

/**
 * Before and after with the hunks both have alike left out (a line says
 * how many), so a page of a large file shows only what changed. Hunks
 * pair by position when both have as many, else nothing is left out.
 */
export function changedHunks(
	before: string,
	after: string,
): [before: string, after: string] {
	const b = hunksOf(before);
	const a = hunksOf(after);
	if (b.length !== a.length) return [before, after];
	const keep: [string[], string[]] = [[], []];
	let same = 0;
	const flush = () => {
		if (same === 0) return;
		const note = `… ${same} unchanged hunk(s)`;
		keep[0].push(note);
		keep[1].push(note);
		same = 0;
	};
	b.forEach((h, i) => {
		const other = a[i] as string;
		// A file's heading stays: it says whose hunks follow.
		if (h === other && !h.startsWith("=== ")) {
			same++;
			return;
		}
		flush();
		keep[0].push(h);
		keep[1].push(other);
	});
	flush();
	return [keep[0].join("\n"), keep[1].join("\n")];
}

function caseHtml(ch: Change, open = true): string {
	const views = ch.views
		.map((v) => {
			const [before, after] = changedHunks(v.before, v.after);
			const sbs = v.view.endsWith("sbs");
			return `<section class="view">
<h4>${esc(v.view)}</h4>
<div class="pair">
<div><div class="side">Before</div>${pre(before, after, sbs)}</div>
<div><div class="side">After</div>${pre(after, before, sbs)}</div>
</div>
</section>`;
		})
		.join("\n");
	const tags = ch.tags.length
		? ` <span class="tags">${ch.tags.map(esc).join(" · ")}</span>`
		: "";
	return `<details class="case ${ch.verdict}"${open ? " open" : ""}>
<summary><span class="dot" aria-hidden="true"></span><code>${esc(ch.id)}</code>${tags}</summary>
${ch.why ? `<p class="why">${esc(ch.why)}</p>` : ""}${ch.note ? `<p class="note">${esc(ch.note)}</p>` : ""}${errors(ch)}${statDeltas(ch.statsBefore, ch.statsAfter)}
${views}
</details>`;
}

/** The page. `compared`: how many cases both runs had. */
export function htmlReport(
	changes: readonly Change[],
	options: {
		compared: number;
		title?: string;
		intro?: string;
		/**
		 * Cases shown first in their group and open; with any, the other
		 * improved cases start collapsed (worse, unclear and unlabelled
		 * ones stay open).
		 */
		featured?: ReadonlySet<string>;
		/** Extra counts for the header (e.g. lost lines). */
		counts?: [string, number][];
	},
): string {
	const title = options.title ?? "Diff corpus comparison";
	const count = (v: Verdict) => changes.filter((c) => c.verdict === v).length;
	const counts = [
		["compared", options.compared],
		["changed", changes.length],
		...ORDER.map((v) => [TITLES[v].toLowerCase(), count(v)] as const),
		...(options.counts ?? []),
	]
		.map(
			([k, n]) =>
				`<div class="count"><b>${n}</b><span>${esc(String(k))}</span></div>`,
		)
		.join("");
	const groups = ORDER.map((v) => {
		const featured = options.featured;
		const list = changes
			.filter((c) => c.verdict === v)
			.sort(
				(a, b) =>
					Number(featured?.has(b.id) ?? false) -
					Number(featured?.has(a.id) ?? false),
			);
		const body = list.length
			? list
					.map((c) =>
						caseHtml(c, !featured || v !== "improved" || featured.has(c.id)),
					)
					.join("\n")
			: `<p class="none">None found (${options.compared} compared).</p>`;
		if (!list.length && v !== "worse" && v !== "improved") return "";
		return `<h2 class="${v}"><span class="dot" aria-hidden="true"></span>${TITLES[v]} <small>${list.length}</small></h2>\n${body}`;
	}).join("\n");
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
:root {
	--canvas: #f7f7fb; --surface: #ffffff; --raised: #eef0f7; --line: #d9dce8;
	--ink: #1b1d2a; --muted: #555a78; --accent: #3d5bd9;
	--add: #e3f6ec; --add-ink: #11663f; --add-word: #a8e4c4;
	--del: #fbe6ec; --del-ink: #a3203f; --del-word: #f3b3c4;
	--ws: #eceaf5; --hunk: #e6e9fb; --hunk-ink: #3c4793;
	--ok: #1d8a57; --bad: #c62a4f; --warn: #a8740a; --unreviewed: #6f7497;
	--changed: #3d5bd9;
	color-scheme: light;
}
@media (prefers-color-scheme: dark) {
	:root:not([data-theme="light"]) {
		--canvas: #0b0d16; --surface: #12141f; --raised: #191c2b; --line: #262a3d;
		--ink: #f4f1ec; --muted: #a0a2c6; --accent: #8fa6ff;
		--add: #0f2b22; --add-ink: #74e8ac; --add-word: #1e5a43;
		--del: #2d1221; --del-ink: #ff94aa; --del-word: #5c2441;
		--ws: #1b1d2e; --hunk: #151936; --hunk-ink: #a7b0e8;
		--ok: #4ad894; --bad: #ff6f8c; --warn: #f5b625; --unreviewed: #6f7497;
		--changed: #8fa6ff;
		color-scheme: dark;
	}
}
:root[data-theme="dark"] {
	--canvas: #0b0d16; --surface: #12141f; --raised: #191c2b; --line: #262a3d;
	--ink: #f4f1ec; --muted: #a0a2c6; --accent: #8fa6ff;
	--add: #0f2b22; --add-ink: #74e8ac; --add-word: #1e5a43;
	--del: #2d1221; --del-ink: #ff94aa; --del-word: #5c2441;
	--ws: #1b1d2e; --hunk: #151936; --hunk-ink: #a7b0e8;
	--ok: #4ad894; --bad: #ff6f8c; --warn: #f5b625; --unreviewed: #6f7497;
	--changed: #8fa6ff;
	color-scheme: dark;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--canvas); color: var(--ink); font: 15px/1.5 system-ui, sans-serif; }
main { max-width: 1400px; margin: 0 auto; padding: 16px; }
h1 { font-size: 1.4rem; margin: 0 0 12px; }
h2 { font-size: 1.15rem; margin: 28px 0 8px; display: flex; align-items: center; gap: 8px; }
h2 small { color: var(--muted); font-weight: normal; }
h4 { margin: 12px 0 4px; font: 600 13px ui-monospace, monospace; color: var(--muted); }
.intro { color: var(--muted); margin: 0 0 12px; }
.counts { display: flex; flex-wrap: wrap; gap: 8px; margin: 0 0 8px; }
.count { background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 6px 12px; min-width: 88px; }
.count b { display: block; font-size: 1.2rem; }
.count span { color: var(--muted); font-size: 13px; }
.dot { width: 10px; height: 10px; border-radius: 50%; display: inline-block; flex: none; background: var(--unreviewed); }
.improved .dot { background: var(--ok); }
.worse .dot { background: var(--bad); }
.unclear .dot { background: var(--warn); }
.case { background: var(--surface); border: 1px solid var(--line); border-radius: 8px; margin: 8px 0; padding: 0 12px 12px; }
.case.worse { border-left: 4px solid var(--bad); }
.case.improved { border-left: 4px solid var(--ok); }
.case.unclear { border-left: 4px solid var(--warn); }
summary { cursor: pointer; padding: 10px 0; min-height: 40px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; overflow-wrap: anywhere; }
summary code { font-size: 13px; }
.tags { color: var(--muted); font-size: 13px; }
.why, .note { margin: 4px 0; color: var(--muted); }
.chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0; }
.chip { background: var(--raised); border-radius: 999px; padding: 1px 10px; font-size: 12px; }
.pair { display: grid; grid-template-columns: 1fr; gap: 8px; }
@media (min-width: 900px) { .pair { grid-template-columns: 1fr 1fr; } }
.pair > div { min-width: 0; }
.side { font-size: 12px; color: var(--muted); margin-bottom: 2px; }
pre { margin: 0; background: var(--raised); border: 1px solid var(--line); border-radius: 6px; padding: 8px 0; overflow-x: auto; font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; }
.row { display: inline-block; min-width: 100%; padding: 0 8px; border-left: 3px solid transparent; }
.row.c { border-left-color: var(--changed); }
.d { background: var(--del); color: var(--del-ink); }
.a { background: var(--add); color: var(--add-ink); }
.w { background: var(--ws); color: var(--muted); }
.h { background: var(--hunk); color: var(--hunk-ink); }
.r { color: var(--muted); font-style: italic; }
.sep { color: var(--muted); }
.d mark { background: var(--del-word); color: inherit; }
.a mark { background: var(--add-word); color: inherit; }
mark { background: var(--raised); color: inherit; outline: 1px solid var(--line); }
.none { color: var(--muted); }
.error { color: var(--bad); margin: 4px 0; overflow-wrap: anywhere; }
</style>
</head>
<body>
<main>
<h1>${esc(title)}</h1>
${options.intro ? `<p class="intro">${esc(options.intro)}</p>` : ""}
<div class="counts">${counts}</div>
${groups}
</main>
</body>
</html>
`;
}
