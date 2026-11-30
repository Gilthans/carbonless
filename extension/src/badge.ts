/**
 * The icon's badge: `↑` while Chrome holds back a downloaded update, in
 * crb's pending colour (`--color-warn`, src/web/index.css;
 * scripts/manifest.test.ts checks they match), with the version in the tooltip.
 */
export const BADGE_COLOR = "#f5b625";
/** Dark ink on the yellow (crb's `--surface`). */
const BADGE_TEXT_COLOR = "#12141f";
/** The manifest's `action.default_title`. */
export const DEFAULT_TITLE = "Open in crb";

export function badgeFor(waiting: string | null): {
	text: string;
	title: string;
} {
	return waiting
		? { text: "↑", title: `Update ready: ${waiting}` }
		: { text: "", title: DEFAULT_TITLE };
}

export async function showBadge(waiting: string | null): Promise<void> {
	const { text, title } = badgeFor(waiting);
	await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
	await chrome.action.setBadgeTextColor({ color: BADGE_TEXT_COLOR });
	await chrome.action.setBadgeText({ text });
	await chrome.action.setTitle({ title });
}
