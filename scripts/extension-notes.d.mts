import type { ReleaseNotesFile } from "../src/shared/releaseNotes";

/** The notes in `dir` (a URL), newest first; throws on a bad file. */
export function readNotesDir(dir: URL): Promise<ReleaseNotesFile[]>;
