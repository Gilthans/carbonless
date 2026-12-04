import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { hunksQuery } from "../../../api";
import { documentContextQuery } from "../markdown/MarkdownView";
import { rebuildSides } from "../markdown/markdownDoc";
import { buildTable, TABLE_MAX_BYTES, tableDelimiter } from "./csv";
import type { TableState } from "./TableCells";

/** Why the Table view gave way to Text: said on its button. */
const TABLE_UNREAD = "Couldn't read this file";
const TABLE_UNPARSED = "Couldn't parse this file";
const TABLE_TOO_LARGE = "Too large to render";

/**
 * A side's size as the view has it, in characters with its line ends (a
 * byte or more each): the cap on what the view shows. The since view's
 * sides are its patch sets', whose sizes nothing sends ahead (the full
 * diff's `oldSize`/`newSize` decide the button before then).
 */
const sizeOf = (lines: readonly string[]) =>
	lines.reduce((n, line) => n + line.length + 1, 0);

/**
 * The Table view's document (CAR-437): the file's hunks and its unchanged
 * lines (the Rendered view's reads, so one fetch serves both), both sides
 * rebuilt and parsed whole, since a quoted field can carry a line break
 * across a hunk's edge. In the since view (`from`), the since answer's
 * lines. Null while off; `failed` when the file can't be read or parsed:
 * the view then shows Text, the Table button saying why (principle 2:
 * a line the table can't show is never left out).
 */
export function useTableState(args: {
	enabled: boolean;
	revision: string;
	index: number;
	path: string;
	from?: number;
}): { state: TableState | null; failed?: string } {
	const { enabled, revision, index, from } = args;
	const hunks = useQuery({
		...hunksQuery(revision, index, from),
		enabled,
	});
	const length = hunks.data?.newLineCount ?? 0;
	const doc = useQuery({
		...documentContextQuery(revision, index, length, from),
		enabled: enabled && hunks.isSuccess && length > 0,
	});
	const delimiter = tableDelimiter(args.path);
	const built = useMemo(() => {
		if (!hunks.data || delimiter === null) return undefined;
		if (length > 0 && !doc.data) return undefined;
		const sides = rebuildSides(hunks.data, doc.data ?? []);
		if (!sides) return { failed: TABLE_UNREAD };
		if (
			sizeOf(sides.old) > TABLE_MAX_BYTES ||
			sizeOf(sides.new) > TABLE_MAX_BYTES
		)
			return { failed: TABLE_TOO_LARGE };
		const table = buildTable(sides, delimiter);
		return table ? { table } : { failed: TABLE_UNPARSED };
	}, [hunks.data, doc.data, length, delimiter]);
	if (!enabled) return { state: null };
	if (hunks.isError || doc.isError)
		return { state: null, failed: TABLE_UNREAD };
	if (built === undefined) return { state: { status: "pending" } };
	if ("failed" in built) return { state: null, failed: built.failed };
	return { state: { status: "ready", table: built.table } };
}
