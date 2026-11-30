/**
 * The icon's badge. `↑` while Chrome holds back a downloaded update (it
 * wins over everything else), in crb's pending colour; else, after the
 * right-click "Check for update", a short note: `…` while it runs, then
 * `✓` up to date or `!` try again later / update failed, for a few
 * seconds. Colours are crb's tokens (src/web/index.css: --color-warn,
 * --color-ok, --color-bad; scripts/manifest.test.ts checks they match).
 */
export const BADGE_COLOR = "#f5b625";
export const OK_COLOR = "#4ad894";
export const BAD_COLOR = "#ff6f8c";
/** Dark ink on the coloured badge (crb's `--color-surface`). */
const BADGE_TEXT_COLOR = "#12141f";
/** The manifest's `action.default_title`. */
export const DEFAULT_TITLE = "Open in crb";

/** What the menu's check shows on the badge while no update waits. */
export type Note = "checking" | "up_to_date" | "throttled" | "error";

const NOTES: Record<Note, { text: string; title: string; color: string }> = {
	checking: { text: "…", title: "Checking for update…", color: BADGE_COLOR },
	up_to_date: { text: "✓", title: "Up to date", color: OK_COLOR },
	throttled: { text: "!", title: "Try again later", color: BADGE_COLOR },
	error: { text: "!", title: "Update failed", color: BAD_COLOR },
};

export function badgeFor(
	waiting: string | null,
	note: Note | null = null,
): { text: string; title: string; color: string } {
	if (waiting)
		return { text: "↑", title: `Update ready: ${waiting}`, color: BADGE_COLOR };
	if (note) return NOTES[note];
	return { text: "", title: DEFAULT_TITLE, color: BADGE_COLOR };
}

export async function showBadge(
	waiting: string | null,
	note: Note | null = null,
): Promise<void> {
	const { text, title, color } = badgeFor(waiting, note);
	await chrome.action.setBadgeBackgroundColor({ color });
	await chrome.action.setBadgeTextColor({ color: BADGE_TEXT_COLOR });
	await chrome.action.setBadgeText({ text });
	await chrome.action.setTitle({ title });
}
