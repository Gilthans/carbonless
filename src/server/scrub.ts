/*
 * Secrets out of text that leaves crb's hands: the telemetry mailbox's
 * logs and state (telemetry/collect.ts) and a failed git's or gh's error
 * line on its span (errorLine). No imports: git.ts and gh.ts use it.
 */

export const REMOVED = "[removed]";

/** Text that is a secret wherever it appears. */
const SECRET_TEXT: [RegExp, string][] = [
	// scheme://user:pass@host → scheme://[removed]@host
	[/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@"'<>]+@/gi, `$1${REMOVED}@`],
	// crb's links carry the access key as ?key=…
	[/([?&](?:key|token|access_token)=)[^&\s"'<>]+/gi, `$1${REMOVED}`],
	// GitHub tokens (classic, fine-grained, app), common API keys.
	[/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, REMOVED],
	[/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, REMOVED],
	[/\bsk-[A-Za-z0-9_-]{20,}\b/g, REMOVED],
	[/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, REMOVED],
	[/\b(Bearer|token)\s+[A-Za-z0-9._~+/=-]{16,}/gi, `$1 ${REMOVED}`],
	// A command-line option carrying one: --api-key=…, -token …, --password x
	[
		/(-{1,2}[\w-]*(?:key|token|secret|passw)[\w-]*)(=|[ \t]+)[^\s"'\\]+/gi,
		`$1$2${REMOVED}`,
	],
];

/**
 * `text` with every secret replaced: the literal `secrets` (the access
 * key) and anything shaped like a credential.
 */
export function scrubText(text: string, secrets: readonly string[]): string {
	let out = text;
	for (const s of secrets) {
		if (s.length >= 8) out = out.split(s).join(REMOVED);
	}
	for (const [pattern, to] of SECRET_TEXT) out = out.replace(pattern, to);
	return out;
}

/** The most an error line keeps (code points). */
export const ERROR_LINE_MAX = 200;

// Control characters (a terminal's colours, a progress line's \r), never kept.
// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/** What names the failure among a git's or gh's lines (git prints it last). */
const PROBLEM = /^(fatal|error):/i;

/**
 * The line of a failed process's stderr that says why, for its span
 * (CAR-548): its `fatal:`/`error:` line when it has one (git may print
 * warnings or hints first), else its first non-empty line; undefined when
 * it printed nothing. Secrets removed (scrubText, and any GitHub token
 * however short), control characters dropped, at most ERROR_LINE_MAX code
 * points. Meant for any span of a child that failed (git, gh, a fetch's
 * own tracing).
 */
export function errorLine(stderr: string | Buffer): string | undefined {
	const text = typeof stderr === "string" ? stderr : stderr.toString("utf8");
	const lines = text
		.split(/\r\n|\r|\n/)
		.map((l) => l.replace(CONTROL, " ").trim())
		.filter(Boolean);
	const line = lines.find((l) => PROBLEM.test(l)) ?? lines[0];
	if (line === undefined) return undefined;
	const clean = scrubText(line, [])
		.replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, REMOVED)
		.replace(/\s+/g, " ");
	const points = Array.from(clean);
	return points.length > ERROR_LINE_MAX
		? `${points.slice(0, ERROR_LINE_MAX - 1).join("")}…`
		: clean;
}
