/**
 * crb's instructions for the triage and for preparing a review (CAR-604),
 * as the chapters guide is for a split: the texts beside this module,
 * copied into `dist` by scripts/build-assets.mjs. A reviewer who wants
 * another way sets the prompt that names them, so no file replaces these.
 */
import { defaultReader } from "../chapters/guide.js";

const readTriage = defaultReader(new URL("./guide.md", import.meta.url));
const readPrepare = defaultReader(
	new URL("./prepareGuide.md", import.meta.url),
);

/** What `triage_guide` answers. */
export const triageGuide = async (): Promise<{ guide: string }> => ({
	guide: await readTriage(),
});

/** What `prepare_guide` answers. */
export const prepareGuide = async (): Promise<{ guide: string }> => ({
	guide: await readPrepare(),
});
