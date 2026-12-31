/**
 * A PR's stack: the chain of PRs of one repo, each based on the branch of
 * the one below, down to the trunk (CAR-267 tells the agent; CAR-466 picks
 * a comparison base from it).
 */

/** One PR of a stack, as GitHub has it now. */
export interface StackPr {
	number: number;
	title: string;
	head: { branch: string; commit: string };
	/** The branch it merges into: the head of the PR below it, or the trunk. */
	base: string;
	/** `merged`: landed while the PR above still targets its branch. */
	state: "open" | "draft" | "merged" | "closed";
	/** Its head is in a fork, so no PR of this repo can sit on it. */
	fork?: true;
}

export interface PrStack {
	/** The branch the lowest PR merges into. */
	trunk: string;
	/** The PRs below this one, from the trunk up; [] when it sits on the trunk. */
	below: StackPr[];
	/** The open PRs above it, each after the one it sits on; [] for none. */
	above: StackPr[];
	/** Why the chain ends at `trunk` rather than going on: a closed PR, an ambiguous branch. */
	stopped?: string;
	/** There are more PRs than were read. */
	truncated?: true;
}
