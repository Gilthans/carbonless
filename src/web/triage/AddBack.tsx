import type { ReactNode } from "react";
import type { Target } from "../../shared/triage";
import { focusLost } from "./focusField";
import { OneLine } from "./OneLine";
import { Suggestion } from "./Suggestion";
import type { Triage } from "./useTriage";

/** An item the reviewer removed, offered again by the agent: a suggestion alone, never an item. */
export function AddBack(props: {
	target: Extract<Target, { id: string }>;
	/** Its title, or an ask's text. */
	title: string;
	why: string;
	triage: Triage | null;
	/** Selects its list, where the keyboard goes once it is dismissed. */
	list: string;
}): ReactNode {
	const { target, title, triage } = props;
	return (
		<Suggestion
			what={`adding back "${title}"`}
			target={target}
			field="presence"
			why={props.why}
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
										// A dismissed row is gone: the keyboard goes to its list.
										if (here && decision === "dismissed" && focusLost()) {
											document.querySelector<HTMLElement>(props.list)?.focus();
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
				<OneLine text={title} />
			</span>
		</Suggestion>
	);
}
