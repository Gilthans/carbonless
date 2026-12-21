import { defineCase, text } from "../case";

/**
 * CAR-308 (gallery #72): a line carry on a hunk cut into pieces stays the
 * engine's. The bug's own path (a later snapshot of the same patch set
 * re-cut by a newer crb) needs a snapshot an older crb built, which a run
 * of today's crb can't make: this case is the expected walk, as #72 is.
 * The run reviews PS1 and ticks only PS2's re-indent piece, so PS3 opens
 * on step 4; `--upto 2` stops on PS2 for the walk by hand.
 */
const cart = (...body: string[]) =>
	text(
		"export interface Line {",
		"  cost: number;",
		"  qty: number;",
		"}",
		"",
		"export function total(lines: Line[]): number {",
		"  let sum = 0;",
		...body,
		"}",
	);

const CART = "src/cart.ts";
const LOOP = [
	"  if (lines.length > 0) {",
	"    for (const l of lines) sum += l.cost * l.qty;",
	"  }",
];
const TABS = [
	"\tif (lines.length > 0) {",
	"\t\tfor (const l of lines) sum += l.cost * l.qty;",
	"\t}",
];

export default defineCase({
	name: "split-line-carry",
	title:
		"split-line-carry: a line carry on a hunk cut into pieces stays the engine's",
	readme:
		"A hunk cut into pieces (change / tab re-indent / change) whose first piece holds a line carry from PS1 (**2 carried**): leave it alone in PS2 and PS3 reads `tax` and `max` to read again, since a line carry carries nothing further; tick it by hand and they carry. Before CAR-308 a re-cut of the same patch set turned such a carry into what looked like your own mark.",
	base: {
		message: "split-line-carry: cart total",
		files: { [CART]: cart(...LOOP, "  return sum;") },
	},
	patchsets: [
		{
			message: "Tax and a cap on the total",
			files: {
				[CART]: cart(
					"  const tax = 0.17;",
					"  const max = 1_000_000;",
					...LOOP,
					"  return Math.min(sum * (1 + tax), max);",
				),
			},
			marks: [{ do: "review-remaining", file: CART }],
		},
		{
			message: "A floor on the total; tabs in the loop",
			files: {
				[CART]: cart(
					"  const tax = 0.17;",
					"  const max = 1_000_000;",
					"  const min = 0;",
					...TABS,
					"  return Math.max(min, Math.min(sum * (1 + tax), max));",
				),
			},
			// Step 3: the re-indent piece by hand, the first piece left alone.
			marks: [
				{
					do: "review",
					file: CART,
					cluster: "+ for (const l of lines) sum += l.cost * l.qty;",
				},
			],
		},
		{
			message: "Floor at 1",
			files: {
				[CART]: cart(
					"  const tax = 0.17;",
					"  const max = 1_000_000;",
					"  const min = 1;",
					...TABS,
					"  return Math.max(min, Math.min(sum * (1 + tax), max));",
				),
			},
		},
	],
	body: `**A line carry on a hunk cut into pieces stays the engine's (CAR-308).**

| Commit | What it does |
| --- | --- |
| \`{ps1}\` (PS1) | Adds \`tax\` and \`max\` to \`total\`, and caps the return. |
| \`{ps2}\` (PS2) | Adds \`min\`, re-indents the loop with tabs, and floors the return. |
| \`{ps3}\` (PS3, head) | \`min\` becomes 1. |

Against the base, PS2's change is one git hunk that carbonless cuts into three pieces: \`tax, max, min\` / the tab re-indent (whitespace only) / the return. \`tax\` and \`max\` are unchanged since PS1, so a PS1 mark on them carries onto the first piece by line (a **line carry**, CAR-195), tagged **N carried**.

The bug: when a later snapshot of the same patch set cut such a hunk into pieces (a crb upgrade that adds or moves a cut, CAR-156/CAR-235), the line-carried lines landed on the piece as if you had ticked them yourself. No carried badge, and the next push carried them on again, which a line carry never does. That path needs a snapshot built by an older crb, so this PR shows what you should see instead. The re-cut path itself is covered by unit tests in carbonless (\`fold.test.ts\`, \`splitCarry.test.ts\`).

Built with \`pnpm gallery-case split-line-carry\` (carbonless, \`scripts/gallery/cases/split-line-carry.ts\`)) as a preset: whoever opens this PR in crb gets its patch sets with steps 1 and 3 made (the banner says so), so it opens on step 4. **Reset to preset** puts it back. \`--upto 2\` builds it with only PS1 reviewed, to walk from step 2 by hand.

What to look at:

1. Review PS1 (\`{ps1}\`) first: tick both clusters, then view PS2 (\`{ps2}\`).
2. Full diff (comparison base on the branch), PS2: the first piece reads **2 carried** (\`tax\`, \`max\`), \`min\` to read; the return piece **1 carried** (the removed \`return sum;\`); the tab re-indent is new.
3. Tick only the re-indent piece by hand. Leave the first piece alone. That starts PS2: 9 of 11 lines. (Don't tick \`min\` alone on the first piece: today a hand tick on part of a line-carried piece re-labels \`tax\` and \`max\` as your own too. That is a separate known gap, not this case.)
4. View PS3 (head), full diff: the first piece is **reworked with nothing carried**: \`tax\` and \`max\` are to read again, because in PS2 they were the engine's carry, not your mark. The re-indent you ticked by hand carries whole.
5. Control: start over, and in step 3 tick the first piece too. In PS3 \`tax\` and \`max\` now carry: they are your own marks in PS2.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
`,
});
