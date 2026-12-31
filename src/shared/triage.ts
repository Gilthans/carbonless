/**
 * The triage Overview's shared types (CAR-604). Step 1 holds the path a
 * reviewer chose for a PR; the analysis types come with step 2.
 */

/** What the reviewer chose to do with a PR. */
export type Path = "send-back" | "prepare" | "quick";

export const PATHS: readonly Path[] = ["send-back", "prepare", "quick"];

/** The tab `/r/<id>` opens on (exported once a second file names it: knip). */
type Landing = "overview" | "files" | "details";

export interface TriageView {
	landing: Landing;
	/** The latest path chosen, with the head it was chosen on; null with none. */
	path: { path: Path; head: string; at: string } | null;
}

/**
 * Where the last path chosen lands: Files changed once the reviewer took
 * the PR on, else the Overview. The head doesn't matter: a new push after
 * Quick still opens Files changed (owner decision 22).
 */
export const landingAfter = (path: Path | null): Landing =>
	path === "quick" || path === "prepare" ? "files" : "overview";
