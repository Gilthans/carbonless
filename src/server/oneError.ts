/** An error as one log line: its message (or the value), whitespace runs as one space, 300 characters at most. */
export function oneError(error: unknown): string {
	return String((error as Error)?.message ?? error)
		.trim()
		.replace(/\s+/g, " ")
		.slice(0, 300);
}
