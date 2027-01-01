/**
 * The PR's own texts as crb shows them to an agent (CAR-604): `triage` and
 * the refusals write them so, and the source checks take them back so. An
 * agent can only quote what it was shown.
 */
import { TRIAGE_LIMITS } from "../../shared/triageLimits.js";
import { oneLine, sanitizeThirdParty } from "../agent/prompt.js";

/** A text of the PR's without what only an agent would read; the Arabic letter mark (a bidi one) too. */
export const shownText = (text: string): string =>
	sanitizeThirdParty(text).replace(/\u061c/g, "");

/** A CI check's name, on one line and no longer than a source may name. */
export const shownCheck = (name: string): string =>
	oneLine(shownText(name), TRIAGE_LIMITS.check);
