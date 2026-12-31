import {
	ChevronDownIcon,
	FlagIcon,
	HistoryIcon,
	XIcon,
} from "@primer/octicons-react";
import { type ReactNode, useEffect, useId, useRef } from "react";
import type {
	Shown,
	ShownEvidence,
	Target,
	TargetField,
} from "../../shared/triage";
import { AgentMarkdown } from "../agent/AgentMarkdown";
import { Chip } from "../overview/parts";
import { Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { Editable } from "./Editable";
import { fieldKey, useFieldEdits } from "./fieldEdits";
import { fieldName } from "./focusField";
import { OneLine } from "./OneLine";
import { clip, ICON_BUTTON, OLDER } from "./parts";
import { useRemoval } from "./removal";
import { SourceChip } from "./SourceChip";
import { Suggestion } from "./Suggestion";
import {
	type SourceAt,
	type SourceFacts,
	sourceKey,
	sourceTarget,
} from "./sourceTarget";
import { backTo, type Triage } from "./useTriage";

/**
 * One piece of evidence (CAR-604, "Valuable" and "Safe"): its title, its
 * details behind an expand, its sources as chips, and the person icon,
 * pencil, Remove and the agent's suggestions the other fields have. The
 * edits follow the item's id, so they stay when a new analysis puts it on
 * the other side.
 */
export function EvidenceItem(props: {
	item: ShownEvidence;
	side: "value" | "safety";
	/** The analysis's push, as the chips need it. */
	head: string;
	at: Pick<SourceAt, "older" | "patchset">;
	facts: SourceFacts;
	triage: Triage | null;
	expanded: boolean;
	onToggle: () => void;
	/** The keyboard was on this item when Remove was pressed. */
	onRemoving: () => void;
	/** The removal was accepted. */
	onRemoved: () => void;
	onRemoveFailed: () => void;
	/** Pinned open by a draft: it belongs among the open ones, so saving doesn't fold it. */
	onOpen: () => void;
}): ReactNode {
	const { item, side, triage } = props;
	const target: Target = { kind: side, id: item.id };
	const name = (what: string) => `the ${what} of "${clip(item.title.value)}"`;
	const store = useFieldEdits();
	// Details that hold what the reviewer hasn't sent, or a save that was
	// refused, are seen, folded or not: they can't be folded then.
	const draft = store.get(fieldKey(target, "details"));
	const pinned = draft.draft !== null && (draft.error !== null || !draft.out);
	const shown = props.expanded || pinned;
	const { onOpen } = props;
	const open = props.expanded;
	useEffect(() => {
		if (pinned && !open) onOpen();
	}, [pinned, open, onOpen]);
	const panel = useId();
	const li = useRef<HTMLLIElement>(null);
	const at: SourceAt = {
		head: props.head,
		...props.at,
		kept: item.older === true,
	};
	// The same source twice is one chip.
	const sources = item.sources.filter(
		(s, i) =>
			item.sources.findIndex((o) => sourceKey(o) === sourceKey(s)) === i,
	);
	const earlier =
		item.older === true ||
		sources.some((s) => sourceTarget(s, at, props.facts).older);

	const { remove, removing, error } = useRemoval({
		target,
		what: `“${clip(item.title.value)}”`,
		kept: item.older === true,
		triage,
		onRemoving: () => {
			if (li.current?.contains(document.activeElement)) props.onRemoving();
		},
		onRemoved: props.onRemoved,
		onRemoveFailed: props.onRemoveFailed,
	});
	const suggestion = (
		field: TargetField,
		field_: Shown<string>,
		draw: (text: string) => ReactNode,
	) => {
		const suggested = field_.suggestion;
		if (!suggested) return null;
		const { value, why } = suggested;
		return (
			<Suggestion
				key={`${field} ${value}`}
				what={name(field)}
				target={target}
				field={field}
				why={why}
				decide={
					triage
						? (decision) =>
								triage.decide(
									{ target, field, value, decision },
									decision === "accepted"
										? {
												what: name(field),
												change: backTo(target, field, field_),
											}
										: undefined,
								)
						: undefined
				}
			>
				{draw(value)}
			</Suggestion>
		);
	};
	const markdown = (text: string) => (
		<AgentMarkdown text={text} head={props.head} />
	);
	const hasDetails = item.details.value !== "" || triage !== null;
	return (
		<li
			ref={li}
			aria-label={clip(item.title.value, 120)}
			data-testid="evidence-item"
			data-triage-field={fieldName(target, "presence")}
			className="min-w-0 space-y-1.5 border-t border-line py-2 first:border-t-0 first:pt-0"
		>
			<div className="flex items-start gap-1">
				<div className="min-w-0 flex-1 pt-2">
					<Editable
						shown={item.title}
						target={target}
						field="title"
						name={name("title")}
						edit={triage?.edit}
						line
					>
						{(text) => (
							<p className="font-medium break-words text-ink">
								<OneLine text={text} />
							</p>
						)}
					</Editable>
				</div>
				{hasDetails && (
					<Tooltip
						content={
							pinned
								? "Save or cancel your edit to hide the details"
								: shown
									? "Hide the details"
									: "Show the details"
						}
						describe={false}
						lazy
					>
						{(trigger) => (
							<button
								type="button"
								{...trigger}
								aria-expanded={shown}
								aria-disabled={pinned || undefined}
								aria-controls={panel}
								aria-label={`Details of ${clip(item.title.value)}`}
								onClick={() => {
									if (!pinned) props.onToggle();
								}}
								className={ICON_BUTTON}
							>
								<ChevronDownIcon
									size={16}
									aria-hidden
									className={`transition-transform motion-reduce:transition-none ${shown ? "rotate-180" : ""} ${pinned ? "opacity-40" : ""}`}
								/>
							</button>
						)}
					</Tooltip>
				)}
				{triage && (
					<Tooltip content="Remove" describe={false} lazy>
						{(trigger) => (
							<button
								type="button"
								{...trigger}
								data-evidence-remove=""
								aria-label={`Remove "${clip(item.title.value)}"`}
								aria-busy={removing || undefined}
								aria-disabled={removing || undefined}
								onClick={remove}
								className={ICON_BUTTON}
							>
								{removing ? (
									<Spinner label="Removing" size={16} />
								) : (
									<XIcon size={16} aria-hidden />
								)}
							</button>
						)}
					</Tooltip>
				)}
			</div>
			{error && (
				<p role="alert" className="text-sm break-words text-bad">
					{error}
				</p>
			)}
			{suggestion("title", item.title, (text) => (
				<OneLine text={text} />
			))}
			<div
				id={panel}
				hidden={!shown}
				className="space-y-1.5 text-sm text-ink-soft"
			>
				{shown && (
					<>
						<Editable
							shown={item.details}
							target={target}
							field="details"
							name={name("details")}
							edit={triage?.edit}
						>
							{(text) =>
								text ? markdown(text) : <p className="text-muted">No details</p>
							}
						</Editable>
						{suggestion("details", item.details, (text) =>
							text ? markdown(text) : "No details",
						)}
					</>
				)}
			</div>
			<div className="flex flex-wrap items-start gap-1.5">
				{sources.length === 0 ? (
					<Chip
						tone="yellow"
						icon={FlagIcon}
						tip="The agent gave no source for this"
					>
						No source
					</Chip>
				) : (
					sources.map((source) => (
						<SourceChip
							key={sourceKey(source)}
							source={source}
							at={at}
							facts={props.facts}
						/>
					))
				)}
				{earlier && (
					<Chip
						tone="yellow"
						icon={HistoryIcon}
						tip={
							item.older
								? "Not in the latest analysis: kept for your edit"
								: "Of an earlier push: its sources show as they are now"
						}
					>
						{OLDER}
					</Chip>
				)}
			</div>
		</li>
	);
}
