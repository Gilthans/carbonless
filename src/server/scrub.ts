/*
 * Secrets out of text that leaves crb's hands: the telemetry mailbox's
 * logs and state (telemetry/collect.ts) and a failed git's or gh's error
 * line on its span (errorLine). No imports: git.ts and gh.ts use it.
 */

export const REMOVED = "[removed]";

/** A secret's name, in `name: value`, `name=value` and JSON keys. */
const SECRET_WORD =
	"password|passwd|passphrase|secret|auth|token|access_token|api[_-]?key|private[_-]?key|credentials?";

/**
 * Text that is a secret wherever it appears. The one list (CAR-548):
 * the mailbox's logs and state, and every span's error line (errorLine,
 * also CAR-447's fetch tracing). Each is a single linear pass.
 */
const SECRET_TEXT: [RegExp, string | ((...m: string[]) => string)][] = [
	// scheme://user:pass@host → scheme://[removed]@host; to the last `@`
	// before the host (an unencoded `@` in the password), bounded.
	[/\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^/\s"'<>]{1,256}@/gi, `$1${REMOVED}@`],
	// …and a password with a `/` in it (user:pa/ss@host); bounded, so a
	// long line of scheme:// starts is still read in one pass.
	[
		/\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^/\s@"'<>:]{0,256}:[^\s@"'<>]{0,256}@/gi,
		`$1${REMOVED}@`,
	],
	// …and with no scheme: user:secret@host (never ssh's git@host:path).
	[
		/(?<![\w/:.%+-])[A-Za-z0-9._%+-]+:[^\s/@"'<>:]+@(?=[A-Za-z0-9.-])/g,
		`${REMOVED}@`,
	],
	// crb's links carry the access key as ?key=… (or #key=… in a fragment)
	[/([?&#](?:key|token|access_token)=)[^&\s"'<>]+/gi, `$1${REMOVED}`],
	// GitHub tokens (classic, fine-grained, app), common API keys; also
	// glued to a name before them (GH_TOKEN_ghp_…).
	[/(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}\b/g, REMOVED],
	[/(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}\b/g, REMOVED],
	[/\bsk-[A-Za-z0-9_-]{20,}\b/g, REMOVED],
	[/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, REMOVED],
	// GitLab personal access tokens.
	[/(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{8,}/g, REMOVED],
	// An Authorization header's value, its scheme kept (before the
	// Bearer/Basic rules, which then find nothing left).
	[
		/\b(Authorization\s*[:=]\s*)((?:Bearer|Basic|Digest|token)\s+)?[^\s"',;]+/gi,
		`$1$2${REMOVED}`,
	],
	[/\b(Bearer|token)\s+[A-Za-z0-9._~+/=-]{16,}/gi, `$1 ${REMOVED}`],
	// HTTP basic auth: base64 of user:password (mixed case or digits past
	// its first character, so "Basic authentication" stays).
	[
		/\b(Basic|basic|BASIC)\s+(?=[A-Za-z0-9+/]*[a-z])(?=[A-Za-z0-9+/]+[A-Z0-9+/])[A-Za-z0-9+/]{8,}=*/g,
		`$1 ${REMOVED}`,
	],
	// A JSON (or Python) value under a secret's name: "token":"…",
	// 'api_key': '…' (the name's ends bounded: a long quoted word is read
	// once); its quotes kept.
	[
		new RegExp(
			`(["'][\\w-]{0,40}(?:${SECRET_WORD})[\\w-]{0,40}["']\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*')`,
			"gi",
		),
		(_m, key: string, value: string) =>
			`${key}${value[0]}${REMOVED}${value[0]}`,
	],
	// name: value, name=value (password: x, client_secret=y, GITHUB_TOKEN=z,
	// aws_secret_access_key = w, token='v'), unless already removed. Never
	// inside a path, a ref or a branch name (`car-12-auth:car-12-auth`,
	// `src/token=1.ts`): the name starts a word not after `-`, `/` or `.`,
	// and takes no `-` but an `x-` header's (X-Api-Key, X-GitHub-Token).
	[
		new RegExp(
			`(?<![\\w./-])((?:x-(?:[a-z0-9]{1,20}-)?)?[A-Za-z0-9_]{0,40}(?:${SECRET_WORD})(?:_[A-Za-z0-9_]{0,40})?)(\\s*[:=]\\s*)(?!\\[removed\\])(?:"[^"\\n]{0,256}"|'[^'\\n]{0,256}'|[^\\s"',;&]+)`,
			"gi",
		),
		`$1$2${REMOVED}`,
	],
	// A command-line option carrying one: --api-key=…, -token …, --password x
	// (its name bounded: a long run of -x-x-x is read in one pass)
	[
		/(-{1,2}[\w-]{0,40}(?:key|token|secret|passw)[\w-]{0,40})(=|[ \t]+)[^\s"'\\]+/gi,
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
	for (const [pattern, to] of SECRET_TEXT) {
		out =
			typeof to === "string"
				? out.replace(pattern, to)
				: out.replace(pattern, to as (...m: string[]) => string);
	}
	return out;
}

/** The most an error line keeps (code points). */
export const ERROR_LINE_MAX = 200;

// Control characters (a terminal's colours, a progress line's \r), never kept.
// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/** What names the failure among a git's or gh's lines (git prints it last). */
const PROBLEM = /^(fatal|error):/i;

/** The most of a stderr errorLine reads: its start and its end, each half. */
const ERROR_TEXT_MAX = 64 * 1024;

/**
 * The line of a failed process's stderr that says why, for its span
 * (CAR-548): its `fatal:`/`error:` line when it has one (git may print
 * warnings or hints first), else its first non-empty line; undefined when
 * it printed nothing. Secrets removed: the whole text is scrubbed before
 * it is split (a credential across a `\r`, or a cut, is still seen whole),
 * then the line: a URL keeps its scheme, host and path (CAR-447's rule),
 * a dangling `scheme://user:…` with no host left goes, and any GitHub
 * token however short. Control characters dropped, at most
 * ERROR_LINE_MAX code points. Meant for any span of a child that failed
 * (git, gh, a fetch's own tracing).
 */
export function errorLine(stderr: string | Buffer): string | undefined {
	let text = typeof stderr === "string" ? stderr : stderr.toString("utf8");
	if (text.length > ERROR_TEXT_MAX) {
		const half = ERROR_TEXT_MAX / 2;
		text = `${text.slice(0, half)}\n${text.slice(-half)}`;
	}
	const lines = scrubText(text, [])
		.split(/\r\n|\r|\n/)
		.map((l) => l.replace(CONTROL, " ").trim())
		.filter(Boolean);
	const line = lines.find((l) => PROBLEM.test(l)) ?? lines[0];
	if (line === undefined) return undefined;
	const clean = Array.from(line)
		.slice(0, ERROR_LINE_MAX * 4)
		.join("")
		.replace(
			/\b([a-z][a-z0-9+.-]{0,30}:\/\/[^\s?#"'<>]*)[?#][^\s"'<>]*/gi,
			"$1",
		)
		// scheme://user:secret cut off before its `@host` (a `\r` in it, a
		// cut): never a host:port.
		.replace(
			/\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^/\s@"'<>:]{0,256}:(?!\d+(?:[\s'"]|$))[^\s/@"'<>]{0,256}(?=[\s'"]|$)/gi,
			`$1${REMOVED}`,
		)
		.replace(
			/(?<![A-Za-z0-9])(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g,
			REMOVED,
		)
		.replace(/\s+/g, " ");
	const points = Array.from(clean);
	return points.length > ERROR_LINE_MAX
		? `${points.slice(0, ERROR_LINE_MAX - 1).join("")}…`
		: clean;
}

/**
 * A child's output kept within bounds: its first `limit` bytes and its
 * last `limit` (a late `fatal:` after pages of warnings is still there).
 */
export class BoundedText {
	#head: Buffer[] = [];
	#headBytes = 0;
	/** The last `limit` bytes, and the one before them (where the cut is). */
	#tail: Buffer = Buffer.alloc(0);
	#cut = false;
	constructor(readonly limit = 4096) {}

	push(chunk: Buffer): void {
		let rest = chunk;
		if (this.#headBytes < this.limit) {
			const take = rest.subarray(0, this.limit - this.#headBytes);
			this.#head.push(take);
			this.#headBytes += take.length;
			rest = rest.subarray(take.length);
			if (rest.length === 0) return;
		}
		this.#tail = Buffer.concat([this.#tail, rest]);
		if (this.#tail.length > this.limit + 1) {
			this.#tail = this.#tail.subarray(this.#tail.length - this.limit - 1);
			this.#cut = true;
		}
	}

	/**
	 * The head, then the tail: its whole lines when bytes between were
	 * dropped (a line the cut falls on the start of is whole; a tail of one
	 * long line is kept as it is). A character the head's end or the tail's
	 * start cuts in two is left out.
	 */
	text(): string {
		if (!this.#cut) {
			return Buffer.concat([...this.#head, this.#tail]).toString("utf8");
		}
		const head = new TextDecoder().decode(Buffer.concat(this.#head), {
			stream: true,
		});
		const before = this.#tail[0];
		let window = this.#tail.subarray(1);
		let start = 0;
		while (start < window.length && ((window[start] ?? 0) & 0xc0) === 0x80)
			start++;
		window = window.subarray(start);
		const tail = window.toString("utf8");
		let whole = tail;
		if (start > 0 || (before !== 0x0a && before !== 0x0d)) {
			const nl = /\r\n|\r|\n/.exec(tail);
			if (nl && nl.index + nl[0].length < tail.length) {
				whole = tail.slice(nl.index + nl[0].length);
			}
		}
		return `${head}\n…\n${whole}`;
	}
}
