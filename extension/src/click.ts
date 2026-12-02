import { prFromUrl } from "./pr";
import type { Crb } from "./storage";

export type ClickTarget = { kind: "setup" } | { kind: "open"; url: string };

/**
 * Where a click on the toolbar icon goes: the setup page when no crb is
 * connected, else the PR in crb (`/pr/<owner>/<repo>/<n>`, crb's opening
 * route) from a GitHub PR page, else crb's home. The key rides along as
 * `?key=` (crb strips it from the address bar), so links outlive crb's key
 * cookie; a keyless crb gets none.
 */
export function clickTarget(
	url: string | undefined,
	crb: Crb | undefined,
): ClickTarget {
	if (!crb) return { kind: "setup" };
	const pr = url ? prFromUrl(url) : null;
	const path = pr
		? `/pr/${encodeURIComponent(pr.owner)}/${encodeURIComponent(pr.repo)}/${pr.number}`
		: "/";
	const query = crb.key === null ? "" : `?key=${encodeURIComponent(crb.key)}`;
	return { kind: "open", url: `${new URL(path, crb.origin).href}${query}` };
}
