/**
 * The icon's right-click item: always there, "Check for update", or
 * "Update now (X.Y.Z)" while Chrome holds a downloaded version back.
 * (A left-click stays a plain link: no popup.)
 */
export const MENU_ID = "crb-update";

export function menuTitle(waiting: string | null): string {
	return waiting ? `Update now (${waiting})` : "Check for update";
}

/** Puts the item on the icon's menu with the title for `waiting`. */
export async function showMenu(waiting: string | null): Promise<void> {
	// Items outlive the worker: replace rather than create a duplicate.
	await chrome.contextMenus.removeAll();
	await new Promise<void>((resolve, reject) =>
		chrome.contextMenus.create(
			{ id: MENU_ID, title: menuTitle(waiting), contexts: ["action"] },
			() => {
				const error = chrome.runtime.lastError;
				if (error) reject(new Error(error.message ?? String(error)));
				else resolve();
			},
		),
	);
}
