import { type ReactNode, useEffect, useRef, useState } from "react";
import type { ShownAnalysis, ShownEvidence } from "../../shared/triage";
import { CARD, SECTION_LABEL } from "./Dimensions";
import { EvidenceItem } from "./EvidenceItem";
import { type FieldEdits, unsavedOf, useFieldEdits } from "./fieldEdits";
import { focusLost } from "./focusField";
import { plain, withKept } from "./kept";
import { OneLine } from "./OneLine";
import { Suggestion } from "./Suggestion";
import type { SourceFacts } from "./sourceTarget";
import type { Triage } from "./useTriage";

type Side = "value" | "safety";
const SIDES: { side: Side; label: "Valuable" | "Safe" }[] = [
	{ side: "value", label: "Valuable" },
	{ side: "safety", label: "Safe" },
];

/** The items of a side, then those a new analysis left out while they hold a draft or an open box (kept.ts). */
function withKeptEvidence(
	items: readonly ShownEvidence[],
	present: ReadonlySet<string>,
	side: Side,
	store: FieldEdits,
): readonly ShownEvidence[] {
	return withKept(
		items,
		[...store.seenEvidence.values()]
			.filter((s) => s.side === side)
			.map((s) => s.item),
		present,
		(id) => !store.removing.has(id) && unsavedOf(store, id, "value").held,
		(e) => {
			const { addBack: _, ...rest } = e;
			return { ...rest, title: plain(e.title), details: plain(e.details) };
		},
	);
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
	const store = useFieldEdits();
	const present = new Set(
		[...analysis.value, ...analysis.safety].map((e) => e.id),
	);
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
	const open = (id: string) =>
		setExpanded((now) => (now.has(id) ? now : new Set(now).add(id)));
	const toggle = (id: string) =>
		setExpanded((open) => {
			const next = new Set(open);
			if (!next.delete(id)) next.add(id);
			return next;
		});
	/** Where the keyboard goes once the item it was on is gone: moved once, on the answer that takes the item out. */
	const after = useRef<{
		side: Side;
		id: string;
		index: number;
		/** The item is a kept copy: gone only once its removal is answered. */
		kept: boolean;
		answered: boolean;
	} | null>(null);
	/** Moves with each accepted removal: the answer itself is a change to act on. */
	const [removals, setRemovals] = useState(0);
	const root = useRef<HTMLDivElement>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs as the evidence changes.
	useEffect(() => {
		const next = after.current;
		// Still there: the answer isn't in. Gone: this change is the answer's.
		if (!next || present.has(next.id)) return;
		if (next.kept && !next.answered) return;
		after.current = null;
		if (!focusLost()) return;
		const column = root.current?.querySelector<HTMLElement>(
			`[data-evidence-side="${next.side}"]`,
		);
		const rows = column?.querySelectorAll<HTMLElement>("li");
		const row = rows?.[Math.min(next.index, (rows?.length ?? 0) - 1)];
		(
			row?.querySelector<HTMLElement>("[data-evidence-remove]") ?? column
		)?.focus();
	}, [analysis.value, analysis.safety, removals]);
	return (
		<div ref={root} className="@container">
			<div className="grid grid-cols-1 gap-4 @2xl:grid-cols-2">
				{SIDES.map(({ side, label }) => {
					const mine = analysis[side];
					const items = withKeptEvidence(
						mine.filter((e) => !e.addBack),
						present,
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
							onRemoving={(id, index, kept) => {
								after.current = { side, id, index, kept, answered: false };
							}}
							onRemoved={(id) => {
								// Only the removal the keyboard waits on: another one's answer isn't it.
								if (after.current?.id === id) after.current.answered = true;
								setRemovals((n) => n + 1);
							}}
							onOpen={open}
							onRemoveFailed={(id) => {
								// Only the removal the keyboard waits on: another one's refusal isn't it.
								if (after.current?.id === id) after.current = null;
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
	onRemoving: (id: string, index: number, kept: boolean) => void;
	onRemoved: (id: string) => void;
	onOpen: (id: string) => void;
	onRemoveFailed: (id: string) => void;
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
							onRemoving={() =>
								props.onRemoving(item.id, i, item.older === true)
							}
							onRemoved={() => props.onRemoved(item.id)}
							onOpen={() => props.onOpen(item.id)}
							onRemoveFailed={() => props.onRemoveFailed(item.id)}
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
					? (decision) => {
							const here = document.activeElement?.closest(
								"[data-triage-suggestion]",
							);
							return (
								triage
									// No Undo for an accept: it would take the item out and
									// lose this row for good, and Remove is on the item.
									.decide(
										{ target, field: "presence", value: true, decision },
										undefined,
									)
									.then((view) => {
										// A dismissed row is gone: the keyboard goes to its column.
										if (here && decision === "dismissed" && focusLost()) {
											document
												.querySelector<HTMLElement>(
													`[data-evidence-side="${side}"]`,
												)
												?.focus();
										}
										return view;
									})
							);
						}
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
