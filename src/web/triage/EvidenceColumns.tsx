import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { ShownAnalysis, ShownEvidence } from "../../shared/triage";
import { CARD, SECTION_LABEL } from "./Dimensions";
import { EvidenceItem } from "./EvidenceItem";
import { fieldEditsFor, unsavedOf } from "./fieldEdits";
import { focusLost } from "./focusField";
import { OneLine } from "./OneLine";
import { Suggestion } from "./Suggestion";
import type { SourceFacts } from "./sourceTarget";
import type { Triage } from "./useTriage";

type Side = "value" | "safety";
const SIDES: { side: Side; label: "Valuable" | "Safe" }[] = [
	{ side: "value", label: "Valuable" },
	{ side: "safety", label: "Safe" },
];

/**
 * The items of a side, then those a new analysis left out while they hold
 * what the reviewer hasn't saved (the dimensions' rule): marked older.
 */
function withKept(
	items: readonly ShownEvidence[],
	all: readonly ShownEvidence[],
	side: Side,
	store: ReturnType<typeof fieldEditsFor>,
): readonly ShownEvidence[] {
	const ids = new Set(all.map((e) => e.id));
	const kept = [...store.seenEvidence.values()].filter(
		(s) =>
			s.side === side &&
			!ids.has(s.item.id) &&
			unsavedOf(store, s.item.id, "value").held,
	);
	return [
		...items,
		...kept.map(({ item }) => ({ ...item, older: true as const })),
	];
}

/**
 * Valuable and Safe (CAR-604, spec item 6): two columns on a desktop,
 * stacked on a phone, each the agent's evidence with its sources. An item
 * the reviewer removed that the agent includes again is only a row to add
 * back, with its reason.
 */
export function EvidenceColumns(props: {
	analysis: ShownAnalysis;
	triage: Triage | null;
	facts: SourceFacts;
}): ReactNode {
	const { analysis, triage, facts } = props;
	const store = fieldEditsFor(useQueryClient());
	const all = [...analysis.value, ...analysis.safety];
	useEffect(() => {
		for (const [side, items] of [
			["value", analysis.value],
			["safety", analysis.safety],
		] as const) {
			for (const item of items) {
				if (!item.addBack) store.seenEvidence.set(item.id, { side, item });
			}
		}
	}, [analysis.value, analysis.safety, store]);
	// Open by the item's id: an item that changes side stays open.
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
	const toggle = (id: string) =>
		setExpanded((open) => {
			const next = new Set(open);
			if (!next.delete(id)) next.add(id);
			return next;
		});
	/** Where the keyboard goes once the item it was on is gone. */
	const after = useRef<{ side: Side; index: number } | null>(null);
	const root = useRef<HTMLDivElement>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs as the evidence changes.
	useEffect(() => {
		const next = after.current;
		if (!next || !focusLost()) return;
		after.current = null;
		const column = root.current?.querySelector<HTMLElement>(
			`[data-evidence-side="${next.side}"]`,
		);
		const rows = column?.querySelectorAll<HTMLElement>("li");
		const row = rows?.[Math.min(next.index, (rows?.length ?? 0) - 1)];
		(
			row?.querySelector<HTMLElement>("[data-evidence-remove]") ?? column
		)?.focus();
	}, [analysis.value, analysis.safety]);
	return (
		<div ref={root} className="@container">
			<div className="grid grid-cols-1 gap-4 @2xl:grid-cols-2">
				{SIDES.map(({ side, label }) => {
					const mine = analysis[side];
					const items = withKept(
						mine.filter((e) => !e.addBack),
						all,
						side,
						store,
					);
					const back = mine.filter((e) => e.addBack);
					return (
						<Column
							key={side}
							side={side}
							label={label}
							items={items}
							back={back}
							head={analysis.head}
							at={{ older: analysis.older, patchset: analysis.patchset }}
							facts={facts}
							triage={triage}
							expanded={expanded}
							onToggle={toggle}
							onRemoving={(index) => {
								after.current = { side, index };
							}}
							onRemoveFailed={() => {
								after.current = null;
							}}
						/>
					);
				})}
			</div>
		</div>
	);
}

function Column(props: {
	side: Side;
	label: "Valuable" | "Safe";
	items: readonly ShownEvidence[];
	back: readonly ShownEvidence[];
	head: string;
	at: { older: boolean; patchset: number | null };
	facts: SourceFacts;
	triage: Triage | null;
	expanded: ReadonlySet<string>;
	onToggle: (id: string) => void;
	onRemoving: (index: number) => void;
	onRemoveFailed: () => void;
}): ReactNode {
	const { side, items, back, triage } = props;
	return (
		<section
			aria-label={props.label}
			data-evidence-side={side}
			tabIndex={-1}
			className={`${CARD} min-w-0 outline-none focus-visible:outline-2 focus-visible:outline-accent`}
		>
			<h3 className={`mb-2 ${SECTION_LABEL}`}>
				{props.label}
				{items.length > 0 && (
					<span className="ml-2 font-semibold tracking-normal text-muted">
						{items.length}
					</span>
				)}
			</h3>
			{items.length === 0 && back.length === 0 ? (
				<p className="text-sm text-muted">Nothing found</p>
			) : (
				<ul className="space-y-0">
					{items.map((item, i) => (
						<EvidenceItem
							key={item.id}
							item={item}
							side={side}
							head={props.head}
							at={props.at}
							facts={props.facts}
							triage={triage}
							expanded={props.expanded.has(item.id)}
							onToggle={() => props.onToggle(item.id)}
							onRemoving={() => props.onRemoving(i)}
							onRemoveFailed={props.onRemoveFailed}
						/>
					))}
				</ul>
			)}
			{back.length > 0 && (
				<div className={`space-y-2 ${items.length > 0 ? "mt-2" : ""}`}>
					{back.map((item) => (
						<AddBack key={item.id} item={item} side={side} triage={triage} />
					))}
				</div>
			)}
		</section>
	);
}

/** An item the reviewer removed, offered again by the agent: a suggestion alone, never an item. */
function AddBack(props: {
	item: ShownEvidence;
	side: Side;
	triage: Triage | null;
}): ReactNode {
	const { item, side, triage } = props;
	const target = { kind: side, id: item.id } as const;
	return (
		<Suggestion
			what={`adding back "${item.title.value}"`}
			target={target}
			field="presence"
			why={item.addBack?.why ?? ""}
			decide={
				triage
					? (decision) =>
							triage.decide(
								{ target, field: "presence", value: true, decision },
								decision === "accepted"
									? {
											what: `“${item.title.value}”`,
											change: { target, removed: true },
										}
									: undefined,
							)
					: undefined
			}
		>
			<span className="font-medium">
				<span className="mr-1 text-muted">Add back:</span>
				<OneLine text={item.title.value} />
			</span>
		</Suggestion>
	);
}
