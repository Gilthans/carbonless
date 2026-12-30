import type { Dimension } from "../../shared/triage.js";

/**
 * The dimensions a triage scores unless the reviewer asks for others
 * (CAR-604, spec "Intent"), as the `triage` tool gives them. The examples of
 * a 1, a 3 and a 5 are the guide's rules (guide.md), which the page's ?
 * popup shows: change both.
 */
export const DEFAULT_DIMENSIONS: readonly (Pick<
	Dimension,
	"id" | "name" | "question"
> &
	Required<Pick<Dimension, "examples">>)[] = [
	{
		id: "blast-radius",
		name: "Blast radius",
		question: "If this breaks, who gets hurt, and how badly?",
		examples: {
			low: "Tests, CI or docs only",
			mid: "One feature, for everyone who uses it",
			high: "A core path for everyone, or data can be lost",
		},
	},
	{
		id: "verifiability",
		name: "Verifiability",
		question: "Can we prove it works before it ships?",
		examples: {
			low: "Tests cover every changed path",
			mid: "The main path is tested, edge cases aren't",
			high: "Can't be tested before release: timing, production data",
		},
	},
	{
		id: "monitoring",
		name: "Monitoring",
		question: "If it breaks, will we know before the customer tells us?",
		examples: {
			low: "An existing alert or metric would show it",
			mid: "Only the logs would show it",
			high: "It fails silently",
		},
	},
	{
		id: "fixability",
		name: "Fixability",
		question: "When it breaks, how fast and how fully can we recover?",
		examples: {
			low: "A revert or a flag undoes it at once",
			mid: "It needs a new release",
			high: "Can't be undone: a migration, rewritten data",
		},
	},
	{
		id: "comprehension-debt",
		name: "Comprehension debt",
		question: "Who understands this code when it breaks at 3 a.m.?",
		examples: {
			low: "Small, and follows a pattern already here",
			mid: "A new helper or flow",
			high: "Much new logic that nobody has read closely",
		},
	},
];
