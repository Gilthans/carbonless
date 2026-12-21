/**
 * Reading a git's stderr (CAR-447): its progress apart from its messages,
 * how much it received, and its first error line for a span (scrub.ts's
 * errorLine, CAR-548, over what isn't progress). Shared by every git
 * runner (git.ts) and gh (gh.ts).
 */

import { errorLine } from "./scrub.js";

/**
 * A progress update of git's (`--progress`), its own or the remote's
 * (`remote: …`): "Receiving objects:  45% (450/1000), 1.20 MiB | 600 KiB/s",
 * "remote: Enumerating objects: 9, done.", "remote: Total 9 (delta 1), …".
 * A line git rewrites in place ends in `\r` and is progress whatever it says.
 */
const PROGRESS =
	/^(?:remote: )?(?:[^:]{1,60}:\s+(?:\d+% \(\d+\/\d+\)|\d+(?:, done\.)?\s*$)|Total \d+ \(delta \d+\))/;

/**
 * The summary of what a fetch updated ("From <url>", " * [new branch] …",
 * " + a..b  x -> y (forced update)"), shown once `--quiet` is gone:
 * neither progress nor an error. A rejected ref (" ! …") stays a message.
 */
const REF_SUMMARY = /^(?:From \S+\s*$| [*+\-t= ] )/;

/**
 * A ref the fetch changed, from its summary (`--progress`, no `--quiet`):
 * " * [new branch]  main -> origin/main", "   a..b  main -> origin/main",
 * " + a...b  x -> y (forced update)", " - [deleted] …", " t [tag update] …".
 * Not one up to date (" = ", git's `-v` only) nor one written to
 * FETCH_HEAD alone (no ref of the clone's moved).
 */
const REF_UPDATED = /^ [*+\-t ] .*-> (?!FETCH_HEAD\b)\S/;

/**
 * The objects a fetch received (CAR-597): the remote's count ("remote:
 * Total 9 (delta 1), …"), else the local side's ("Receiving objects:
 * 100% (9/9)", "Unpacking objects: …"); null when it says neither (a
 * fetch that brought nothing says nothing).
 */
export function receivedObjects(line: string): number | null {
	const m =
		/^(?:remote: )?Total (\d+) \(delta/.exec(line) ??
		/^(?:Receiving|Unpacking) objects:\s+\d+% \(\d+\/(\d+)\)/.exec(line);
	return m?.[1] ? Number(m[1]) : null;
}

/** Whether a line of stderr (with its end, `\r` or `\n`) is progress. */
export function isProgressLine(line: string, end: string): boolean {
	if (end === "\r") return true;
	if (/^(fatal|error|warning):/i.test(line)) return false;
	return PROGRESS.test(line) || REF_SUMMARY.test(line);
}

const UNITS: Record<string, number> = {
	bytes: 1,
	byte: 1,
	KiB: 1024,
	MiB: 1024 ** 2,
	GiB: 1024 ** 3,
};

/**
 * The bytes a "Receiving objects" update says have arrived ("…, 1.20 MiB
 * | 600 KiB/s"), rounded as git shows them; null when it says none.
 */
export function receivedBytes(line: string): number | null {
	const m = /^Receiving objects:.*?,\s+(\d+(?:\.\d+)?) (bytes?|[KMG]iB)\b/.exec(
		line,
	);
	if (!m?.[1] || !m[2]) return null;
	return Math.round(Number(m[1]) * (UNITS[m[2]] ?? 1));
}

/**
 * An update that ends the transfer: everything has arrived ("Receiving
 * objects: 100% (…), …, done.") or been indexed ("Resolving deltas: 100%
 * (…), done."). What git does after it (ref updates, the connectivity
 * check, a fork's upstream fetch under `gh repo clone`) is local or
 * GitHub-independent and may be silent for long: AFTER_TRANSFER_STALL_MS.
 */
const TRANSFER_DONE =
	/^(?:Receiving objects|Resolving deltas):\s+100% \(\d+\/\d+\).*done\.$/;

/**
 * How long a watched git (or gh's clone) may stay silent once its
 * transfer is done (CAR-447): its own work on the data, never GitHub's
 * stall, so far longer than the stall window. Killing it there would
 * throw away a pack already on disk.
 */
export const AFTER_TRANSFER_STALL_MS = 5 * 60_000;

/**
 * Splits a git's stderr, chunk by chunk, into its progress (counted, and
 * the bytes received) and the rest (kept: what an error says). A chunk may
 * end mid-line: the part is kept for the next.
 */
export class StderrReader {
	#partial = "";
	#kept: string[] = [];
	/** Progress updates seen. */
	updates = 0;
	/** The last bytes received a progress update gave; null: none yet. */
	bytes: number | null = null;
	/** Whether an update said the transfer is done (TRANSFER_DONE). */
	transferDone = false;
	/** The objects received (receivedObjects): 0 until a line says (CAR-597). */
	objects = 0;
	/** The clone's refs the fetch changed (REF_UPDATED, CAR-597). */
	refs = 0;

	/** Reads `chunk`; true when it held at least one progress update. */
	push(chunk: string): boolean {
		// A `\r` that ends the chunk may be a `\r\n` cut in two: it waits
		// for the next chunk (or the end), so a message line isn't taken
		// for a progress line git rewrites in place.
		const joined = this.#partial + chunk;
		const held = joined.endsWith("\r") ? 1 : 0;
		const text = joined.slice(0, joined.length - held);
		const ends = /\r\n|\r|\n/g;
		let at = 0;
		let progress = false;
		for (let m = ends.exec(text); m; m = ends.exec(text)) {
			progress = this.#line(text.slice(at, m.index), m[0]) || progress;
			at = m.index + m[0].length;
		}
		this.#partial = text.slice(at) + (held ? "\r" : "");
		return progress;
	}

	#line(line: string, end: string): boolean {
		// A progress line git clears with spaces before its `\r`.
		const text = line.trimEnd();
		if (end !== "\r" && text === "") return false;
		if (!isProgressLine(text, end)) {
			this.#kept.push(`${line}${end === "\r" ? "\n" : end}`);
			return false;
		}
		this.updates++;
		if (REF_UPDATED.test(text)) this.refs++;
		const objects = receivedObjects(text);
		if (objects !== null) this.objects = Math.max(this.objects, objects);
		const bytes = receivedBytes(text);
		if (bytes !== null) this.bytes = bytes;
		if (TRANSFER_DONE.test(text)) this.transferDone = true;
		return true;
	}

	/** The stderr with its progress taken out, a last unended line too. */
	text(): string {
		const last = this.#partial.trimEnd();
		const end = this.#partial.endsWith("\r") ? "\r" : "\n";
		const tail =
			last && !isProgressLine(last, end)
				? this.#partial.replace(/\r$/, "\n")
				: "";
		return this.#kept.join("") + tail;
	}
}

/**
 * The line of a git's (or gh's) stderr that names its problem, for its
 * span: scrub.ts's errorLine (its `fatal:`/`error:` line, else its first
 * line; secrets removed, control characters dropped, capped) over the
 * stderr with git's progress lines taken out, so a `--progress` git that
 * failed without a `fatal:` line is never summed up by "Receiving
 * objects: …". Undefined when it said nothing else.
 */
export function firstErrorLine(stderr: string): string | undefined {
	const kept = stderr
		.split(/\r\n|\r|\n/)
		.filter((l) => !isProgressLine(l.trim(), "\n"));
	return errorLine(kept.join("\n"));
}
