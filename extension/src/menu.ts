/**
 * The icon's right-click item: always there, "Check for update",
 * "Checking…" while that runs, or "Update now (X.Y.Z)" while Chrome holds
 * a downloaded version back. (A left-click stays a plain link: no popup.)
 * Created once (items outlive the worker), then relabelled in place.
 */
import type { Note } from "./badge";

export const MENU_ID = "crb-update";

export function menuTitle(waiting: string | null, note: Note | null = null) {
	if (waiting) return `Update now (${waiting})`;
	return note === "checking" ? "Checking…" : "Check for update";
}

/** Settles a contextMenus call by its callback and lastError. */
function settle(call: (done: () => void) => void): Promise<void> {
	return new Promise((resolve, reject) =>
		call(() => {
			const error = chrome.runtime.lastError;
			if (error) reject(new Error(error.message ?? String(error)));
			else resolve();
		}),
	);
}

const create = (title: string) =>
	settle((done) =>
		chrome.contextMenus.create(
			{ id: MENU_ID, title, contexts: ["action"] },
			done,
		),
	);

/** Gives the item the title for `waiting`/`note`, creating it if it's missing. */
export async function showMenu(
	waiting: string | null,
	note: Note | null = null,
): Promise<void> {
	const title = menuTitle(waiting, note);
	try {
		await settle((done) =>
			chrome.contextMenus.update(MENU_ID, { title }, done),
		);
	} catch {
		await create(title);
	}
}
