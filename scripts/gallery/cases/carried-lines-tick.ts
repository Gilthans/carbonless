import { defineCase, text } from "../case";

/**
 * CAR-333 (gallery #79): ticking the since view's pieces of a cluster PS2
 * grew around a blank PS1 reviewed keeps the blank the engine's line carry.
 * The preset marks PS1 (Mark remaining reviewed) and PS2's pieces in
 * the since view, so PS3 opens on the outcome; `--upto 2` stops on PS2 for
 * the walk by hand.
 */
const kinds = (...body: string[]) =>
	text(
		"class Kinds",
		"{",
		'    private const string Name = "kinds";',
		...body,
		"",
		"    public static bool IsPlain(string kind)",
		"    {",
		'        return kind == "a";',
		"    }",
		"}",
	);

const KINDS = "src/Kinds.cs";

export default defineCase({
	name: "carried-lines-tick",
	title:
		"carried-lines-tick: ticking other lines keeps a line carry the engine's",
	readme:
		"A cluster PS2 grew around a blank PS1 reviewed (**1 carried**): ticking the since view's pieces keeps the blank the engine's carry, mixed or done (it still reads **1 carried**); the whole-cluster box instead confirms it as yours and the chip goes (CAR-333). In PS3 all four lines carry either way (CAR-443).",
	base: { message: "carried-lines-tick: Kinds", files: { [KINDS]: kinds() } },
	patchsets: [
		{
			message: "PS1: a set of plain kinds",
			files: {
				[KINDS]: kinds(
					"",
					"    // The plain kinds, any case.",
					'    private static readonly HashSet<string> Plain = new(["a", "b"]);',
				),
			},
			marks: [{ do: "review-remaining", file: KINDS }],
		},
		{
			message: "PS2: an extra kind",
			files: {
				[KINDS]: kinds(
					'    private const string Extra = "c";',
					"",
					"    // The plain kinds and the extra one, any case.",
					'    private static readonly HashSet<string> Plain = new(["a", "b", Extra]);',
				),
			},
			// The since view's pieces against PS1, one at a time, as steps 3
			// and 4 tick them.
			marks: [
				{
					do: "tick",
					since: 1,
					file: KINDS,
					lines: ['+ private const string Extra = "c";'],
				},
				{
					// The old comment and set and the new ones: one piece since
					// CAR-442 (a removed line stays with the line it pairs with).
					do: "tick",
					since: 1,
					file: KINDS,
					lines: [
						"- // The plain kinds, any case.",
						'- private static readonly HashSet<string> Plain = new(["a", "b"]);',
						"+ // The plain kinds and the extra one, any case.",
						'+ private static readonly HashSet<string> Plain = new(["a", "b", Extra]);',
					],
				},
			],
		},
		{
			message: "PS3: a note",
			files: { "src/NOTES.txt": text("Kinds: a, b, and the extra c.") },
		},
	],
	body: `**Ticking other lines of a cluster keeps its line carry the engine's (CAR-333).**

| Commit | What it does |
| --- | --- |
| \`{ps1}\` (PS1) | Adds a blank, a comment and a \`Plain\` set to \`Kinds\`. |
| \`{ps2}\` (PS2) | Adds an \`Extra\` constant above them and edits the comment and the set. |
| \`{ps3}\` (PS3, head) | Adds \`src/NOTES.txt\` only: \`Kinds.cs\` is unchanged since PS2. |

PS2's diff takes the *other* blank as the added one, so the cluster grows around a blank that is unchanged since PS1. A PS1 mark on it carries by line (a **line carry**, CAR-195), tagged **1 carried**.

The bug: ticking any other line of the cluster (a since-view piece) turned the carried blank into your own mark. The badge went away, ticking the last piece wrote a whole "reviewed", and on the next push the blank carried as yours.

Built with \`pnpm gallery-case carried-lines-tick\` (carbonless, \`scripts/gallery/cases/carried-lines-tick.ts\`) as a preset: whoever opens this PR in crb gets its patch sets with steps 1, 3 and 4 made (the banner says so), so it opens on step 5. **Reset to preset** puts it back. \`--upto 2\` builds it with only PS1 marked, to walk steps 2 to 4 by hand.

What to look at:

1. PS1 (\`{ps1}\`): **Mark remaining reviewed** on \`Kinds.cs\`.
2. PS2 (\`{ps2}\`), since PS1: two pieces (\`Extra\`, and the old comment and set with the new ones they pair with). 1 of 4 lines reviewed: the blank.
3. Tick the \`Extra\` piece. Switch the comparison base to the base branch (full diff): the cluster is mixed and still reads **1 carried**.
4. Back to since PS1, tick the other piece. The file closes, done. In the full diff the cluster is reviewed and still reads **1 carried**.
5. PS3 (head), in the full diff: \`Kinds.cs\` shows 4 of 4 lines reviewed, all **4 carried** from PS2: your three ticked lines and, since CAR-443 (marks carry through any number of patch sets), the engine's carry of the blank too.
6. Control: start over and, in step 4, use the cluster's own box in the full diff instead (or tick the blank yourself after unticking it). That confirms the blank as yours: in PS2 the cluster no longer reads **1 carried**. PS3 then reads as in step 5.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
`,
});
