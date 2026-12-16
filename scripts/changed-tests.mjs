// The e2e tests added or changed since a base, for `pnpm flake-check
// --changed` (CAR-434).
//
// How a test counts as changed: each spec under e2e/ or extension/e2e/ that
// differs from the merge-base of `base` and HEAD (committed, staged,
// unstaged or untracked) is scanned for its test calls (`test(...)`,
// `test.only/fail/fixme/skip("title", ...)`, and the same on a
// `const x = test.extend(...)`), each with its describe path and its line
// range, from the callee to the closing parenthesis. `git diff -U0` gives
// the lines that changed on the new side; a deletion counts at the gap it
// leaves. A test is changed when a changed line, or a deletion's gap, falls
// inside its range. A change to a hook or setting of a describe (or of the
// file), such as `test.beforeEach`, `test.use` or a describe-level
// `test.skip(...)`, or to a describe's title line, changes every test in it.
// A change anywhere else (a helper in the spec, a shared fixture in
// e2e/fixtures.ts, src/) changes no test: shared code would otherwise make
// every test "changed".
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, sep } from "node:path";

/**
 * Where Playwright finds the specs, from the config Playwright itself
 * resolves at `root` (CAR-554: reading playwright.config.ts's text broke
 * once its testDir became a constant): `{ rootDir, dirs }`, `rootDir` the
 * config's top-level testDir from `root` (Playwright names every spec
 * relative to it, a project's own testDir too: `../extension/e2e/x.spec.ts`)
 * and `dirs` each spec dir with the project that alone runs it (null:
 * crb's projects, those on the top testDir), longest first. Throws when
 * Playwright can't load the config or a dir isn't one project's alone.
 */
export function playwrightLayout(root, env = process.env) {
	// `--list` with a file filter that matches nothing loads the config but
	// no spec; the JSON report carries the resolved config.
	// This script's own Playwright, which also runs the tests it plans.
	const cli = createRequire(import.meta.url).resolve("@playwright/test/cli");
	const out = spawnSync(
		process.execPath,
		[
			cli,
			"test",
			"--list",
			"--pass-with-no-tests",
			"--reporter=json",
			"__crb_layout_matches_no_spec__",
		],
		{
			cwd: root,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
			// No trace run, no shard filter, no JSON file: just the config,
			// its report on stdout. Not the queue's held run either: loading
			// the config would rewrite that run's ticket with its own worker
			// count (queuedWorkers); --list never asks for the queue.
			env: {
				...env,
				CRB_TEST_TRACES: "0",
				CRB_E2E_SHARD: "",
				CRB_TEST_JSON: "",
				CRB_NO_PHONE: "",
				CRB_QUEUE_HELD: "",
				CRB_QUEUE_MY_TICKET: "",
				PLAYWRIGHT_JSON_OUTPUT_FILE: "",
				PLAYWRIGHT_JSON_OUTPUT_NAME: "",
				PLAYWRIGHT_JSON_OUTPUT_DIR: "",
			},
		},
	);
	let report;
	try {
		report = JSON.parse(out.stdout);
	} catch {
		report = null;
	}
	const fail = (why) => {
		throw new Error(
			`can't read Playwright's config at ${root}: ${why}${out.stderr ? `\n${out.stderr.trim()}` : ""}`,
		);
	};
	if (out.error) fail(out.error.message);
	if (out.status !== 0) fail(`exit ${out.status}`);
	if (!report?.config)
		fail(
			`no JSON report on stdout: ${JSON.stringify((out.stdout ?? "").slice(0, 200))}`,
		);
	if (report.errors?.length)
		fail(report.errors.map((e) => e.message).join("\n"));
	const rel = (abs) => relative(root, abs).split(sep).join("/");
	const { rootDir: rootAbs, projects = [] } = report.config;
	if (!rootAbs || !projects.length) fail("no testDir or no projects");
	const rootDir = rel(rootAbs);
	if (!rootDir || rootDir.startsWith("..")) fail(`testDir ${rootAbs}`);
	const byDir = new Map([[rootDir, null]]);
	for (const p of projects) {
		const dir = rel(p.testDir);
		if (!dir || dir.startsWith("..")) fail(`${p.name}'s testDir ${p.testDir}`);
		if (dir === rootDir) continue;
		if (byDir.has(dir))
			fail(`${dir} is the testDir of ${byDir.get(dir)} and ${p.name}`);
		byDir.set(dir, p.name);
	}
	const dirs = [...byDir].map(([dir, project]) => ({
		dir: `${dir}/`,
		project,
	}));
	dirs.sort((a, b) => b.dir.length - a.dir.length);
	return { rootDir, dirs };
}

const KEYWORDS_BEFORE_REGEX = new Set([
	"return",
	"typeof",
	"case",
	"do",
	"else",
	"in",
	"of",
	"new",
	"delete",
	"void",
	"throw",
	"instanceof",
	"yield",
	"await",
]);

/** A regex source matching `s` literally. */
export function escapeRegex(s) {
	return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

function unescapeJs(raw) {
	return raw.replace(
		/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|\r\n|[\s\S])/g,
		(_, e) => {
			if (e[0] === "u" && e.length > 1) {
				const hex = e[1] === "{" ? e.slice(2, -1) : e.slice(1);
				return String.fromCodePoint(Number.parseInt(hex, 16));
			}
			if (e[0] === "x" && e.length === 3)
				return String.fromCharCode(Number.parseInt(e.slice(1), 16));
			const map = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v" };
			// A line continuation.
			if (/^(?:\r?\n|\r|\u2028|\u2029)$/.test(e)) return "";
			return map[e] ?? (e === "0" ? "\0" : e);
		},
	);
}

/**
 * The tokens of a TypeScript source: identifiers, punctuation, strings and
 * templates (as `parts`: their literal pieces; a template's substitutions
 * split them). Comments and regex literals are skipped; type syntax is just
 * more tokens. Each token keeps its offsets.
 */
function tokenize(src) {
	const tokens = [];
	let i = 0;
	const n = src.length;
	const prevSignificant = () => tokens[tokens.length - 1];
	const regexAllowed = () => {
		const p = prevSignificant();
		if (!p) return true;
		if (p.t === "id") return KEYWORDS_BEFORE_REGEX.has(p.v);
		if (p.t === "punc") return !/^[)\]]$/.test(p.v);
		return false;
	};
	// Skips a string from its quote; returns the index after it.
	const skipString = (at) => {
		const q = src[at];
		let j = at + 1;
		while (j < n && src[j] !== q) {
			if (src[j] === "\\") j++;
			else if (src[j] === "\n") break;
			j++;
		}
		return j + 1;
	};
	// Skips a regex literal from its `/`; returns the index after it.
	const skipRegex = (at) => {
		let j = at + 1;
		let inClass = false;
		while (j < n && src[j] !== "\n") {
			if (src[j] === "\\") j++;
			else if (src[j] === "[") inClass = true;
			else if (src[j] === "]") inClass = false;
			else if (src[j] === "/" && !inClass) break;
			j++;
		}
		j++;
		while (j < n && /[a-z]/.test(src[j])) j++;
		return j;
	};
	// Whether a `/` after `before` (the code up to it) starts a regex: after
	// an operator, an opening bracket or a keyword, not after a value.
	const regexAfter = (before) => {
		const t = before.trimEnd();
		if (!t) return true;
		const word = /[\w$]+$/.exec(t)?.[0];
		if (word) return KEYWORDS_BEFORE_REGEX.has(word);
		return !/[)\]}"'`]$/.test(t);
	};
	// Skips code up to its closing `}` (a template's substitution); returns
	// the index of that `}`.
	const skipCode = (at) => {
		let depth = 0;
		let j = at;
		while (j < n) {
			const c = src[j];
			if (c === "'" || c === '"') j = skipString(j);
			else if (c === "`") j = scanTemplate(j).end;
			else if (c === "/" && src[j + 1] === "/") {
				while (j < n && src[j] !== "\n") j++;
			} else if (c === "/" && src[j + 1] === "*") {
				const e = src.indexOf("*/", j + 2);
				j = e < 0 ? n : e + 2;
			} else if (c === "/" && regexAfter(src.slice(at, j))) {
				j = skipRegex(j);
			} else if (c === "{") {
				depth++;
				j++;
			} else if (c === "}") {
				if (depth === 0) return j;
				depth--;
				j++;
			} else j++;
		}
		return n;
	};
	// A template from its backtick: its literal parts and the index after it.
	function scanTemplate(at) {
		const parts = [];
		let raw = "";
		let j = at + 1;
		while (j < n && src[j] !== "`") {
			if (src[j] === "\\") {
				raw += src.slice(j, j + 2);
				j += 2;
			} else if (src[j] === "$" && src[j + 1] === "{") {
				parts.push(unescapeJs(raw));
				raw = "";
				j = skipCode(j + 2) + 1;
			} else raw += src[j++];
		}
		parts.push(unescapeJs(raw));
		return { parts, end: j + 1 };
	}
	while (i < n) {
		const c = src[i];
		if (/\s/.test(c)) {
			i++;
		} else if (c === "/" && src[i + 1] === "/") {
			while (i < n && src[i] !== "\n") i++;
		} else if (c === "/" && src[i + 1] === "*") {
			const e = src.indexOf("*/", i + 2);
			i = e < 0 ? n : e + 2;
		} else if (c === "'" || c === '"') {
			const end = skipString(i);
			tokens.push({
				t: "str",
				parts: [unescapeJs(src.slice(i + 1, end - 1))],
				s: i,
				e: end,
			});
			i = end;
		} else if (c === "`") {
			const { parts, end } = scanTemplate(i);
			tokens.push({ t: "str", parts, s: i, e: end });
			i = end;
		} else if (/[A-Za-z_$]/.test(c)) {
			let j = i + 1;
			while (j < n && /[\w$]/.test(src[j])) j++;
			tokens.push({ t: "id", v: src.slice(i, j), s: i, e: j });
			i = j;
		} else if (/\d/.test(c)) {
			let j = i + 1;
			while (j < n && /[\w.]/.test(src[j])) j++;
			tokens.push({ t: "num", s: i, e: j });
			i = j;
		} else if (c === "/" && regexAllowed()) {
			const end = skipRegex(i);
			tokens.push({ t: "re", s: i, e: end });
			i = end;
		} else {
			const three = src.slice(i, i + 3);
			const two = src.slice(i, i + 2);
			const v = three === "..." ? three : ["=>", "?."].includes(two) ? two : c;
			tokens.push({ t: "punc", v, s: i, e: i + v.length });
			i += v.length;
		}
	}
	return tokens;
}

/** For each opening bracket's index, its closing one's. */
function matchBrackets(tokens) {
	const close = new Map();
	const stack = [];
	const pairs = { ")": "(", "]": "[", "}": "{" };
	tokens.forEach((tok, i) => {
		if (tok.t !== "punc") return;
		if (tok.v === "(" || tok.v === "[" || tok.v === "{") stack.push(i);
		else if (pairs[tok.v]) {
			// Unbalanced input: drop to the nearest matching opener.
			while (stack.length && tokens[stack.at(-1)].v !== pairs[tok.v])
				stack.pop();
			const open = stack.pop();
			if (open !== undefined) close.set(open, i);
		}
	});
	return close;
}

const HOOKS = new Set([
	"beforeEach",
	"afterEach",
	"beforeAll",
	"afterAll",
	"use",
	"setTimeout",
	"slow",
]);
const MODIFIERS = new Set(["skip", "fixme", "fail", "slow"]);

/**
 * The tests a spec declares: `{ titles, title, start, end, skipsPhone,
 * skipsDesktop, skipped }` with `titles` the describe path and the test's
 * own title, each as a regex source (`.*` where a template substitutes, or
 * the title isn't a literal) and `title` the same for people. `start`,
 * `end` are 1-based lines. Also the ranges that change every test of a
 * scope (`scopes`: `{ start, end, tests }`, tests by index).
 */
export function scanSpec(src) {
	const tokens = tokenize(src);
	const close = matchBrackets(tokens);
	const lineStarts = [0];
	for (let i = 0; i < src.length; i++)
		if (src[i] === "\n") lineStarts.push(i + 1);
	const lineOf = (offset) => {
		let lo = 0;
		let hi = lineStarts.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (lineStarts[mid] <= offset) lo = mid;
			else hi = mid - 1;
		}
		return lo + 1;
	};

	// `test`, its import aliases (`import { test as base }`), and every
	// `const x = <test name>.extend...`.
	const names = new Set(["test"]);
	for (let i = 0; i + 2 < tokens.length; i++) {
		const [t, as, alias] = tokens.slice(i, i + 3);
		if (t.v === "test" && as.v === "as" && alias.t === "id") names.add(alias.v);
	}
	for (let i = 0; i + 4 < tokens.length; i++) {
		const [k, id, eq, base, dot, ext] = tokens.slice(i, i + 6);
		if (
			k.t === "id" &&
			/^(const|let|var)$/.test(k.v) &&
			id?.t === "id" &&
			eq?.v === "=" &&
			base?.t === "id" &&
			names.has(base.v) &&
			dot?.v === "." &&
			ext?.v === "extend"
		)
			names.add(id.v);
	}

	/** A call at token `i`: its chain (`test`, `describe`, ...) and args. */
	const callAt = (i) => {
		const tok = tokens[i];
		if (tok.t !== "id" || !names.has(tok.v)) return null;
		const prev = tokens[i - 1];
		if (prev && (prev.v === "." || prev.v === "?.")) return null;
		const chain = [tok.v];
		let j = i + 1;
		while (tokens[j]?.v === "." && tokens[j + 1]?.t === "id") {
			chain.push(tokens[j + 1].v);
			j += 2;
		}
		if (tokens[j]?.v !== "(" || !close.has(j)) return null;
		return { chain: chain.slice(1), open: j, close: close.get(j) };
	};

	// The tokens of each argument (split at top-level commas).
	const args = (call) => {
		const out = [[]];
		for (let k = call.open + 1; k < call.close; k++) {
			const tok = tokens[k];
			if (tok.v === ",") {
				out.push([]);
				continue;
			}
			out.at(-1).push(tok);
			if (close.has(k)) {
				for (let m = k + 1; m <= close.get(k); m++) out.at(-1).push(tokens[m]);
				k = close.get(k);
			}
		}
		return out;
	};
	const firstArg = (call) => args(call)[0];
	const isFunction = (arg) =>
		!!arg &&
		(arg.some((t) => t.v === "=>") ||
			arg[0]?.v === "function" ||
			arg[0]?.v === "async");
	const titleOf = (arg) => {
		if (arg.length === 1 && arg[0].t === "str") {
			return {
				pattern: arg[0].parts.map(escapeRegex).join(".*"),
				text: arg[0].parts.join("…"),
			};
		}
		return null;
	};
	// What a skip's condition skips: "phone" for `isMobile`, "desktop" for
	// `!isMobile` (a fixture function's body after `=>` counts), else null.
	const skipTarget = (call) => {
		let arg = firstArg(call);
		const arrow = arg.findIndex((t) => t.v === "=>");
		if (arrow >= 0) arg = arg.slice(arrow + 1);
		const text = arg.map((t) => t.v ?? "?").join(" ");
		if (text === "isMobile") return "phone";
		if (text === "! isMobile") return "desktop";
		return null;
	};

	const tests = [];
	const scopes = [];

	/**
	 * Walks tokens [from, to) as a scope's body; `path` is the describe
	 * path, `inherited` whether an enclosing describe is skipped. Returns the indexes of
	 * the tests found.
	 */
	const walk = (from, to, path, inherited) => {
		const found = [];
		const scopeSkips = { ...inherited };
		const scopeRanges = [];
		const pendingScopeSkips = [];
		for (let i = from; i < to; i++) {
			const call = callAt(i);
			if (!call) continue;
			const [kind, sub] = call.chain;
			const range = {
				start: lineOf(tokens[i].s),
				end: lineOf(tokens[call.close].s),
			};
			const all = args(call);
			const arg = all[0];
			// A title that isn't a literal (a variable, a call) matches
			// anything: a describe's or a test's (`test(name, fn)`, also
			// `test.fail/fixme/skip(name, fn)`, not `test.skip(cond, why)`).
			const dynamic = { pattern: ".*", text: "<dynamic title>" };
			let title = titleOf(arg);
			if (!title && !isFunction(arg) && arg.length) {
				if (
					kind === "describe" ||
					kind === undefined ||
					kind === "only" ||
					(MODIFIERS.has(kind) && kind !== "slow" && isFunction(all[1]))
				)
					title = dynamic;
			}
			if (kind === "describe" && sub !== "configure") {
				// A describe's title line(s): to the end of its title.
				const header = {
					start: range.start,
					end: title ? lineOf(arg.at(-1).e) : range.start,
				};
				const inner = walk(
					call.open + 1,
					call.close,
					title ? [...path, title] : path,
					{
						...scopeSkips,
						skipped: scopeSkips.skipped || sub === "skip" || sub === "fixme",
					},
				);
				scopes.push({ ...header, tests: inner });
				found.push(...inner);
			} else if (
				(kind === undefined || kind === "only" || MODIFIERS.has(kind)) &&
				title
			) {
				const own = { phone: false, desktop: false };
				for (let k = call.open + 1; k < call.close; k++) {
					const inner = callAt(k);
					const k0 = inner?.chain[0];
					if (k0 === "skip" || k0 === "fixme") {
						const target = skipTarget(inner);
						if (target) own[target] = true;
					}
				}
				const at = tests.length;
				tests.push({
					titles: [...path.map((p) => p.pattern), title.pattern],
					title: [...path.map((p) => p.text), title.text].join(" › "),
					...range,
					skipsPhone: own.phone,
					skipsDesktop: own.desktop,
					skipped: !!scopeSkips.skipped || kind === "skip" || kind === "fixme",
				});
				found.push(at);
				i = call.close;
				continue;
			} else if ((kind === "skip" || kind === "fixme") && !title) {
				const target = skipTarget(call);
				if (target) pendingScopeSkips.push(target);
				scopeRanges.push(range);
			} else if (
				HOOKS.has(kind) ||
				(kind === "describe" && sub === "configure") ||
				MODIFIERS.has(kind)
			) {
				scopeRanges.push(range);
			} else {
				continue;
			}
			i = call.close;
		}
		for (const at of found) {
			for (const target of pendingScopeSkips) {
				if (target === "phone") tests[at].skipsPhone = true;
				else tests[at].skipsDesktop = true;
			}
		}
		for (const r of scopeRanges) scopes.push({ ...r, tests: found });
		return found;
	};
	walk(0, tokens.length, [], {});
	return { tests, scopes };
}

/**
 * The new side's changed lines of a `git diff -U0` of one file: `lines`
 * (added or rewritten) and `gaps` (a deletion between line g and g + 1).
 */
export function changedLines(diff) {
	const lines = new Set();
	const gaps = [];
	for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
		const start = Number(m[1]);
		const count = m[2] === undefined ? 1 : Number(m[2]);
		if (count === 0) gaps.push(start);
		for (let l = start; l < start + count; l++) lines.add(l);
	}
	return { lines, gaps };
}

/** The tests of `scan` that `changes` touch, by index. */
function touchedTests(scan, changes) {
	const hits = (r) =>
		[...changes.lines].some((l) => l >= r.start && l <= r.end) ||
		changes.gaps.some((g) => g >= r.start && g + 1 <= r.end);
	const out = new Set();
	scan.tests.forEach((t, i) => {
		if (hits(t)) out.add(i);
	});
	for (const s of scan.scopes) if (hits(s)) for (const i of s.tests) out.add(i);
	return [...out].sort((a, b) => a - b);
}

/** `test("…"` and `test.only|fail|fixme|skip("…"`, not `x.test(`. */
const LITERAL_TEST_CALL =
	/(?<![\w$.])test(?:\.(?:only|fail|fixme|skip))?\(\s*["'`]/g;

/**
 * The e2e tests added or changed since the merge-base of `base` and HEAD,
 * in the working tree at `cwd`: `[{ file, project, title, grep,
 * skipsPhone, skipsDesktop }]`, with `grep` matching that test's
 * Playwright grep title alone. Skipped tests (`test.skip("title")`) are
 * left out: they never run. `layout` is playwrightLayout's (default: read
 * from the repo's config, Playwright run with `env`).
 */
export function changedTests({
	cwd = ".",
	base,
	env = process.env,
	onWarn = (m) => console.error(m),
	layout,
}) {
	const git = (...a) =>
		execFileSync("git", a, {
			cwd,
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			maxBuffer: 256 * 1024 * 1024,
		});
	const root = git("rev-parse", "--show-toplevel").trim();
	const { rootDir, dirs } = layout ?? playwrightLayout(root, env);
	const mergeBase = git("merge-base", base, "HEAD").trim();
	const changed = git(
		"diff",
		"--name-only",
		"--diff-filter=d",
		mergeBase,
		"--",
		"*.spec.ts",
	)
		.split("\n")
		.filter(Boolean);
	const untracked = new Set(
		git("ls-files", "--others", "--exclude-standard", "--", "*.spec.ts")
			.split("\n")
			.filter(Boolean),
	);
	const out = [];
	for (const file of [...new Set([...changed, ...untracked])].sort()) {
		const dir = file.endsWith(".spec.ts")
			? dirs.find((d) => file.startsWith(d.dir))
			: undefined;
		const abs = join(root, file);
		if (!dir || !existsSync(abs)) continue;
		const src = readFileSync(abs, "utf8");
		const scan = scanSpec(src);
		// A backstop for the scanner: fewer tests than a plain search for
		// `test("…"` finds means it lost its way in the file.
		const plain =
			src.replace(/^\s*\/\/.*$/gm, "").match(LITERAL_TEST_CALL)?.length ?? 0;
		if (scan.tests.length < plain) {
			onWarn(
				`flake-check: found ${scan.tests.length} of at least ${plain} tests in ${file}: some changed ones may be missing`,
			);
		}
		const touched = untracked.has(file)
			? scan.tests.map((_, i) => i)
			: touchedTests(
					scan,
					changedLines(git("diff", "-U0", "--no-color", mergeBase, "--", file)),
				);
		// Playwright's grep title: " <project> <file from the config's
		// testDir> <describes> <title>", then any tags (each " @tag").
		const rel = relative(rootDir, file).split(sep).join("/");
		for (const i of touched) {
			const t = scan.tests[i];
			if (t.skipped) continue;
			out.push({
				file,
				project: dir.project,
				title: t.title,
				grep: ` ${escapeRegex(rel)} ${t.titles.join(" ")}(?: @\\S+)*$`,
				skipsPhone: t.skipsPhone,
				skipsDesktop: t.skipsDesktop,
			});
		}
	}
	return out;
}

/** A -g pattern's most length: argv strings stop at 128 KiB on Linux. */
const MAX_GREP = 32 * 1024;

/**
 * The flake-check runs for `tests`: one per set of projects, `{ projects,
 * specs, grep, tests }` (tests as `{ name, grep }`), `grep` matching
 * exactly those tests; a set whose grep would be too long for argv is
 * split, by spec, then by test. A test runs on chromium and the phone,
 * minus the one it skips (CRB_NO_PHONE doesn't count: the ready check
 * runs the phone wherever a test does); one that seems to skip both runs
 * on both (`note`). The extension's run on their own project.
 */
export function planRuns(tests) {
	const groups = new Map();
	for (const t of tests) {
		let projects;
		let note;
		if (t.project) projects = [t.project];
		else if (t.skipsDesktop && t.skipsPhone) {
			projects = ["chromium", "phone"];
			note = "seems to skip both projects: runs on both";
		} else {
			projects = [];
			if (!t.skipsDesktop) projects.push("chromium");
			if (!t.skipsPhone) projects.push("phone");
		}
		const key = projects.join(",");
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push({ ...t, note });
	}
	const runs = [];
	const add = (projects, ts) =>
		runs.push({
			projects,
			specs: [...new Set(ts.map((t) => t.file))],
			grep: `(?:${ts.map((t) => t.grep).join("|")})`,
			tests: ts.map((t) => ({
				name: `${t.file} › ${t.title}`,
				grep: t.grep,
				...(t.note ? { note: t.note } : {}),
			})),
		});
	const size = (ts) => ts.reduce((n, t) => n + t.grep.length + 1, 6);
	for (const [key, ts] of groups) {
		const projects = key.split(",");
		if (size(ts) <= MAX_GREP) {
			add(projects, ts);
			continue;
		}
		for (const file of new Set(ts.map((t) => t.file))) {
			let chunk = [];
			for (const t of ts.filter((x) => x.file === file)) {
				if (chunk.length && size([...chunk, t]) > MAX_GREP) {
					add(projects, chunk);
					chunk = [];
				}
				chunk.push(t);
			}
			if (chunk.length) add(projects, chunk);
		}
	}
	return runs;
}

/**
 * Each of `run`'s planned tests against a Playwright JSON report of that
 * run: `{ rows, missing }`, rows as `{ name, note, cells }` with a cell per
 * planned project, `{ passed, runs, skipped }` (a skipped run is not a
 * run), and `missing` the `{ name, project }` the report has no run of at
 * all: a title the grep didn't match, never a pass.
 */
export function checkRuns(report, run) {
	const seen = [];
	const walk = (suite, path) => {
		const here = suite.title ? [...path, suite.title] : path;
		for (const spec of suite.specs ?? []) {
			// The JSON report drops each tag's "@" ("@@" in a title reads "@").
			const tags = (spec.tags ?? []).map((t) => `@${t}`);
			for (const t of spec.tests ?? []) {
				seen.push({
					title: ["", t.projectName, ...here, spec.title, ...tags].join(" "),
					project: t.projectName,
					status: t.status,
				});
			}
		}
		for (const s of suite.suites ?? []) walk(s, here);
	};
	for (const s of report?.suites ?? []) walk(s, []);
	const rows = [];
	const missing = [];
	for (const test of run.tests) {
		const re = new RegExp(test.grep, "i");
		const cells = {};
		for (const project of run.projects) {
			const mine = seen.filter(
				(x) => x.project === project && re.test(x.title),
			);
			if (!mine.length) missing.push({ name: test.name, project });
			const skipped = mine.filter((x) => x.status === "skipped").length;
			cells[project] = {
				passed: mine.filter((x) => x.status === "expected").length,
				runs: mine.length - skipped,
				skipped,
			};
		}
		rows.push({ name: test.name, note: test.note, cells });
	}
	return { rows, missing };
}
