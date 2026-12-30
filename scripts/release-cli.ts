// What scripts/release.ts's main() wires, where tests can reach it
// (release.ts runs main on import).
import { dependabotStatus, skipReason } from "./release-dependabot.js";
import { hotfixStatus } from "./release-hotfix.js";
import { type Io, KINDS, type Kind, status } from "./release-lib.js";
import { withdrawnStatus } from "./release-withdraw.js";

/** `pnpm release status`: every part, in order. */
export async function releaseStatus(io: Io): Promise<void> {
	await status(io);
	await withdrawnStatus(io);
	await hotfixStatus(io);
	await dependabotStatus(io);
}

export type PromoteArgs = {
	tag?: string;
	kind: Kind;
	hotfix?: string;
	skipDependabot?: string;
};

/**
 * `pnpm release promote`'s arguments: null for a usage error (main prints
 * the usage); throws for --skip-dependabot without a reason.
 */
export function parsePromoteArgs(rest: readonly string[]): PromoteArgs | null {
	const out: PromoteArgs = { kind: "minor" };
	let next = false;
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i] ?? "";
		let kind: string | undefined;
		if (a === "--next") kind = rest[++i];
		else if (a.startsWith("--next=")) kind = a.slice(7);
		else if (a === "--skip-dependabot") {
			out.skipDependabot = skipReason(rest[++i]);
			continue;
		} else if (a.startsWith("--skip-dependabot=")) {
			out.skipDependabot = skipReason(a.slice(18));
			continue;
		} else if (a === "--hotfix") {
			const v = rest[++i];
			if (v === undefined || v.startsWith("-")) return null;
			out.hotfix = v;
			continue;
		} else if (!out.tag && !a.startsWith("-")) {
			out.tag = a;
			continue;
		} else return null;
		if (!kind || !(KINDS as readonly string[]).includes(kind)) return null;
		out.kind = kind as Kind;
		next = true;
	}
	// A hotfix has no RC tag and opens no "next" PR.
	if (out.hotfix !== undefined && (out.tag || next)) return null;
	return out;
}
