/**
 * Mermaid diagram files (CAR-436): drawn by the Rendered view, their text
 * served by the blob route as plain text.
 */

/** The extensions of a Mermaid file (lowercase, no dot). */
const MERMAID_EXTENSIONS = new Set(["mmd", "mermaid"]);

/** The blob route serves a Mermaid file's text up to this size. */
export const MERMAID_MAX_BYTES = 1024 * 1024;

export function isMermaidPath(path: string): boolean {
	const name = path.slice(path.lastIndexOf("/") + 1);
	const dot = name.lastIndexOf(".");
	if (dot <= 0) return false;
	return MERMAID_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}
