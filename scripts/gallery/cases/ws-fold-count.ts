import { defineCase, text } from "../case";

/**
 * CAR-574: a whitespace-only fold counts the lines it holds. PS1 adds a
 * method, reviewed; PS2 puts a raise before its call, whose closing paren
 * is the call's a level deeper. In the since view that paren is a
 * whitespace-only piece of the method's whole cluster: its fold said the
 * cluster's line count, now its own two lines.
 */
const STORE = "app/store.py";
const store = (...call: string[]) =>
	text(
		"class Store:",
		"    def __init__(self, items):",
		"        self.items = items",
		"",
		"    async def move(self, ids, to_time):",
		"        if not ids:",
		"            return 0",
		'        query = {"id": {"$in": ids}}',
		"        found = await self.items.count(query)",
		"        if found == 0:",
		"            return 0",
		'        stamp = {"$set": {"time": to_time}}',
		...call,
		"        moved = await self.items.count(",
		'            {"time": to_time}',
		"        )",
		"        if moved != found:",
		'            raise ValueError("partial move")',
		'        self.log("moved", moved)',
		"        return moved",
		"",
		"    def log(self, *args):",
		"        print(*args)",
	);

export default defineCase({
	name: "ws-fold-count",
	title: "ws-fold-count: a whitespace-only fold counts the lines it holds",
	readme:
		"Since view with Ignore whitespace on: a whitespace-only piece of a larger cluster (one re-indented `)`) folds as **Whitespace only · 2 lines**, its own lines. Before CAR-574 it said the whole cluster's count (24).",
	base: {
		message: "ws-fold-count: a store",
		files: {
			[STORE]: text(
				"class Store:",
				"    def __init__(self, items):",
				"        self.items = items",
			),
		},
	},
	patchsets: [
		{
			message: "Move items to another time",
			files: {
				[STORE]: store(
					"        await self.items.update_many(",
					"            query,",
					"            stamp",
					"        )",
				),
			},
			marks: [{ do: "review-remaining", file: STORE }],
		},
		{
			message: "Cap the move; the call on one line",
			files: {
				[STORE]: store(
					"        if len(ids) > 100:",
					"            raise ValueError(",
					'                "too many"',
					"            )",
					"        await self.items.update_many(query, stamp)",
				),
			},
		},
	],
	body: `**A whitespace-only fold counts the lines it holds (CAR-574).**

| Commit | What it does |
| --- | --- |
| \`{ps1}\` (PS1) | Adds \`move\` to \`Store\` (reviewed). |
| \`{ps2}\` (PS2, head) | Puts a size check before the \`update_many\` call and joins the call into one line. |

Against the base, \`move\` is one cluster of 24 added lines. Since PS1, the call's closing \`)\` now closes the \`raise\`, one level deeper: a whitespace-only change, so the since view cuts it into a piece of its own.

Built with \`pnpm gallery-case ws-fold-count\` (carbonless, \`scripts/gallery/cases/ws-fold-count.ts\`) as a preset: whoever opens this PR in crb gets PS1 reviewed (the banner says so). **Reset to preset** puts it back.

What to look at:

1. Head (PS2), **Since PS1**, Ignore whitespace on: \`app/store.py\` shows a fold under the \`raise ValueError(\` lines reading **Whitespace only · 2 lines** (its one \`~\` row: the removed and the added \`)\`). Open it: one row.
2. Before CAR-574 it read **Whitespace only · 24 lines**, the whole cluster's count.
3. Full diff, Ignore whitespace on or off: no fold (the cluster is not whitespace only).

🤖 Generated with [Claude Code](https://claude.com/claude-code)
`,
});
