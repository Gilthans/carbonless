import { defineCase, text } from "../case";

/**
 * CAR-565: files PS1 added and PS2 deleted are listed in the since view's
 * tree as deleted, in a "Gone since PS1" section after the files, and open
 * to their deletion. PS1 marks one of them reviewed, the other is left
 * unread; PS2 is left unstarted (the head, viewed since PS1).
 */
const CART = "src/Cart.cs";
const LEGACY = "src/Pricing/LegacyDiscount.cs";
const LEGACY_TESTS = "tests/Pricing/LegacyDiscountTests.cs";

const cart = (total: string) =>
	text(
		"class Cart",
		"{",
		"    public decimal Subtotal { get; set; }",
		"",
		`    public decimal Total() => ${total};`,
		"}",
	);

export default defineCase({
	name: "since-deleted-file",
	title: "since-deleted-file: files deleted since PS1 are listed as deleted",
	readme:
		"PS1 adds two files, PS2 deletes them: since PS1, both are listed in the tree's **Gone since PS1** section as deleted, open to their deletion and are marked like any change (CAR-565).",
	base: {
		message: "since-deleted-file: Cart",
		files: { [CART]: cart("Subtotal") },
	},
	patchsets: [
		{
			message: "PS1: a legacy discount",
			files: {
				[CART]: cart("LegacyDiscount.Apply(Subtotal)"),
				[LEGACY]: text(
					"static class LegacyDiscount",
					"{",
					"    public static decimal Apply(decimal amount) =>",
					"        amount > 100 ? amount * 0.9m : amount;",
					"}",
				),
				[LEGACY_TESTS]: text(
					"class LegacyDiscountTests",
					"{",
					"    [Fact]",
					"    public void TenPercentOverAHundred() =>",
					"        Assert.Equal(180m, LegacyDiscount.Apply(200m));",
					"}",
				),
			},
			marks: [
				{ do: "review-remaining", file: CART },
				{ do: "review-remaining", file: LEGACY },
			],
		},
		{
			message: "PS2: drop the legacy discount",
			files: {
				[CART]: cart("Subtotal"),
				[LEGACY]: null,
				[LEGACY_TESTS]: null,
			},
		},
	],
	body: `**Files deleted since the compared patch set are listed as deleted (CAR-565).**

| Commit | What it does |
| --- | --- |
| \`{ps1}\` (PS1) | Adds \`LegacyDiscount.cs\` and its tests, and calls it from \`Cart.cs\`. |
| \`{ps2}\` (PS2, head) | Deletes both files and the call. |

Built with \`pnpm gallery-case since-deleted-file\` (carbonless, \`scripts/gallery/cases/since-deleted-file.ts\`) as a preset: PS1 opens with \`Cart.cs\` and \`LegacyDiscount.cs\` reviewed, the tests left unread.

What to look at:

1. Open the head (PS2), compared with PS1 (the toast's **View**).
2. The file tree ends with a **Gone since PS1** section: \`LegacyDiscount.cs\` and \`LegacyDiscountTests.cs\`, each with the red deleted icon. Before the fix they were only cards at the end of the diff, not in the tree.
3. Pick one in the tree: it opens to its deletion (every line removed), its header with the deleted icon and \`+0 −5\`/\`+0 −6\`.
4. Their lines count to read, the reviewed one's too (its deletion is new since PS1). **Mark remaining reviewed** on each: the rows turn done, the counts move.
5. Switch the comparison base to the base branch (full diff): neither file is listed anywhere, as on GitHub.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
`,
});
