import { HistoryIcon } from "@primer/octicons-react";
import type { CSSProperties, ReactNode } from "react";
import type {
	Score,
	Shown,
	ShownDimension,
	TargetField,
} from "../../shared/triage";
import { AgentMarkdown } from "../agent/AgentMarkdown";
import { Chip } from "../overview/parts";
import { Editable } from "./Editable";
import { OneLine } from "./OneLine";
import { OLDER } from "./parts";
import { ScorePicker } from "./ScorePicker";
import { Suggestion } from "./Suggestion";
import { SCORE_BAR, SCORE_INK, scoreTone } from "./score";
import { backTo, type Triage } from "./useTriage";

/**
 * A dimension opened under its row of tiles (CAR-604): its question, the
 * score to set by hand, the headline whole and the details, each with the
 * agent's suggestion under it when it has one.
 */
export function DimensionDetails(props: {
	id: string;
	dimension: ShownDimension;
	/** The commit the agent read: the details' code links open there. */
	head: string;
	triage: Triage | null;
	/** Kept on the page while another tile is open: what is typed or refused in it stays. */
	hidden: boolean;
	style: CSSProperties;
	className: string;
}): ReactNode {
	const { dimension: d, head, triage } = props;
	const target = { kind: "dimension", id: d.id } as const;
	const suggestion = <T extends string | Score>(
		field: TargetField,
		shown: Shown<T>,
		draw: (value: T) => ReactNode,
	) => {
		const suggested = shown.suggestion;
		if (!suggested) return null;
		const { value, why } = suggested;
		return (
			<Suggestion
				// Another value is another suggestion.
				key={`${field} ${value}`}
				what={field === "score" ? d.name : `${d.name}: ${field}`}
				target={target}
				field={field}
				why={why}
				decide={
					triage
						? (decision) =>
								triage.decide(
									{ target, field, value, decision },
									decision === "accepted"
										? { what: d.name, change: backTo(target, field, shown) }
										: undefined,
								)
						: undefined
				}
			>
				{draw(value)}
			</Suggestion>
		);
	};
	const markdown = (text: string) => <AgentMarkdown text={text} head={head} />;
	return (
		<section
			id={props.id}
			aria-label={`${d.name}: details`}
			hidden={props.hidden}
			style={props.style}
			className={`col-span-full min-w-0 space-y-2 rounded-lg border border-line bg-raised px-3 py-2.5 text-sm text-ink-soft ${props.className}`}
		>
			<div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
				<p className="min-w-0 flex-1 basis-56 break-words">
					<b className="font-semibold text-ink">{d.name}</b>
					<span aria-hidden className="text-muted">
						{" · "}
					</span>
					<span className="text-muted">{d.question}</span>
				</p>
				{d.older && (
					<Chip
						tone="yellow"
						icon={HistoryIcon}
						tip="Not in the latest analysis: kept for your edit"
					>
						{OLDER}
					</Chip>
				)}
				{triage && (
					<ScorePicker
						name={d.name}
						shown={d.score}
						target={target}
						edit={triage.edit}
					/>
				)}
			</div>
			{suggestion("score", d.score, (score) => (
				<span
					role="img"
					aria-label={`${score} of 5`}
					className={`inline-block rounded border-t-3 bg-raised px-2 font-mono text-base font-bold ${SCORE_BAR[scoreTone(score)]} ${SCORE_INK[scoreTone(score)]}`}
				>
					{score}
				</span>
			))}
			<Editable
				shown={d.headline}
				target={target}
				field="headline"
				name={`the headline of ${d.name}`}
				edit={triage?.edit}
				line
			>
				{(text) => (
					<p className="font-semibold break-words text-ink">
						<OneLine text={text} />
					</p>
				)}
			</Editable>
			{suggestion("headline", d.headline, (text) => (
				<OneLine text={text} />
			))}
			<Editable
				shown={d.details}
				target={target}
				field="details"
				name={`the details of ${d.name}`}
				edit={triage?.edit}
			>
				{(text) =>
					text ? markdown(text) : <p className="text-muted">No details</p>
				}
			</Editable>
			{suggestion("details", d.details, (text) =>
				text ? markdown(text) : "No details",
			)}
		</section>
	);
}
