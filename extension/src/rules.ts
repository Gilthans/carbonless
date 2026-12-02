import { GITHUB_HOST, PR_ORIGIN_AND_PATH } from "./pr";

/** The rule's id: registering replaces it rather than adding a second. */
export const PR_RULE_ID = "crb-pr-page";

/**
 * The declarativeContent rule that highlights the icon on a GitHub PR page:
 * the same pattern as `prFromUrl` (host and scheme again, belt and
 * braces). `SetIcon` takes only `imageData` (its `path` form doesn't
 * work), drawn by icons.ts.
 * Chrome evaluates the rule itself: the extension never sees the URL.
 */
export function prRules(
	imageData: Record<string, ImageData>,
): chrome.events.Rule[] {
	return [
		{
			id: PR_RULE_ID,
			conditions: [
				new chrome.declarativeContent.PageStateMatcher({
					pageUrl: {
						hostEquals: GITHUB_HOST,
						schemes: ["https"],
						originAndPathMatches: PR_ORIGIN_AND_PATH,
					},
				}),
			],
			actions: [
				// The typings miss imageData's per-size record form.
				new chrome.declarativeContent.SetIcon({
					imageData,
				} as unknown as ConstructorParameters<
					typeof chrome.declarativeContent.SetIcon
				>[0]),
			],
		},
	];
}
