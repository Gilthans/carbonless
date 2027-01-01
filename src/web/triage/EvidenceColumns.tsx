import { type ReactNode, useEffect, useRef, useState } from "react";
import type { ShownAnalysis, ShownEvidence } from "../../shared/triage";
import { AddBack } from "./AddBack";
import { CARD, SECTION_LABEL } from "./Dimensions";
import { EvidenceItem } from "./EvidenceItem";
import { type FieldEdits, unsavedOf, useFieldEdits } from "./fieldEdits";
import { plain, withKept } from "./kept";
import { useFocusAfterRemoval } from "./removal";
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
		(id) => !store.leaving(id) && unsavedOf(store, id, "value").held,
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
	const root = useRef<HTMLDivElement>(null);
	const focus = useFocusAfterRemoval(present, root, (el, { list, index }) => {
		const column = el.querySelector<HTMLElement>(
			`[data-evidence-side="${list}"]`,
		);
		const rows = [...(column?.querySelectorAll<HTMLElement>("li") ?? [])];
		const row = rows[Math.min(index, rows.length - 1)];
		return row?.querySelector<HTMLElement>("[data-evidence-remove]") ?? column;
	});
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
							at={{
								base: analysis.base,
								older: analysis.older,
								patchset: analysis.patchset,
							}}
							facts={facts}
							triage={triage}
							expanded={expanded}
							onToggle={toggle}
							onRemoving={(id, index, kept) =>
								focus.onRemoving({ list: side, id, index, kept })
							}
							onRemoved={focus.onRemoved}
							onOpen={open}
							onRemoveFailed={focus.onRemoveFailed}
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
	at: { base: string; older: boolean; patchset: number | null };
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
						<AddBack
							key={item.id}
							target={{ kind: side, id: item.id }}
							title={item.title.value}
							why={item.addBack?.why ?? ""}
							triage={triage}
							list={`[data-evidence-side="${side}"]`}
						/>
					))}
				</div>
			)}
		</section>
	);
}
