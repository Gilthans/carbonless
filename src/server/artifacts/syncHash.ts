import { createHash } from "node:crypto";

/**
 * The hash a synced artifact's text compares by (CAR-613): line ends and
 * trailing blanks don't count (GitHub may change them). The push compares
 * GitHub's newest version with the reviewer's; the pull and the view leave
 * out GitHub's versions that are the reviewer's own pushes.
 */
export const syncHash = (text: string): string =>
	createHash("sha256")
		.update(text.replace(/\r\n?/g, "\n").trimEnd())
		.digest("hex");
