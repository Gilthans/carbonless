/**
 * The icon's badge. `↑` while Chrome holds back a downloaded update (it
 * wins over everything else), in crb's pending colour; else, after the
 * right-click "Check for update", a short note: `…` while it runs, then
 * `✓` up to date or `!` try again later / update failed, for a few
 * seconds. Colours are crb's tokens (src/web/index.css: --color-warn,
 * --color-ok, --color-bad; scripts/manifest.test.ts checks they match).
 */
import { type TurnState, turnBadgeText, turnTitle } from "./turn";

export const BADGE_COLOR = "#f5b625";
export const OK_COLOR = "#4ad894";
export const BAD_COLOR = "#ff6f8c";
/** Dark ink on the coloured badge (crb's `--color-surface`). */
export const BADGE_TEXT_COLOR = "#12141f";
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

/**
 * The badge's text is always the turn count's; the update arrow and the
 * menu check's notes live on the icon (icons.ts). The title is the update
 * prefix, when a version waits, then the note's title while a note shows,
 * else the turn's.
 */
export function badgeFor(
	turn: TurnState,
	waiting: string | null,
	note: Note | null,
	now: number,
): { text: string; title: string } {
	const prefix = waiting ? `Update ready: ${waiting} · ` : "";
	return {
		text: turnBadgeText(turn),
		title: prefix + (note ? NOTES[note].title : turnTitle(turn, now)),
	};
}

export async function showBadge(
	turn: TurnState,
	waiting: string | null,
	note: Note | null = null,
	now: number = Date.now(),
): Promise<void> {
	const { text, title } = badgeFor(turn, waiting, note, now);
	await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
	await chrome.action.setBadgeTextColor({ color: BADGE_TEXT_COLOR });
	await chrome.action.setBadgeText({ text });
	await chrome.action.setTitle({ title });
}
