import {
	AlertFillIcon,
	ArrowDownIcon,
	ArrowUpIcon,
	HistoryIcon,
	PersonIcon,
	QuestionIcon,
} from "@primer/octicons-react";
import type { CSSProperties, ReactNode } from "react";
import type { Examples, ShownDimension } from "../../shared/triage";
import { LabeledIcon, plural } from "../overview/parts";
import { Tooltip } from "../Tooltip";
import { OneLine } from "./OneLine";
import { OLDER } from "./parts";
import { SCORE_BAR, SCORE_INK, type ScoreTone, scoreTone } from "./score";

/**
 * A dimension as a square tile (CAR-604, decision 13): its name, its score
 * as a large number under a bar of the score's colour, and its headline
 * where the page is wide enough; taller than it is wide only where a long
 * name leaves no room for what is under it. Pressing it anywhere opens its details;
 * the ? says what it asks. An arrow beside the score says it went up or down
 * since the push before, and from what (step 5). A person marks a score set
 * by hand, a teal dot an open suggestion.
 */
export function DimensionTile(props: {
	dimension: ShownDimension;
	/** The agent's name, for what it said where the reviewer set the score. */
	agent: string;
	open: boolean;
	/** Its closed details hold what isn't saved: refused, or in an open box. */
	unsaved: boolean;
	onToggle: () => void;
	/** Its details' id, once they are on the page. */
	controls: string | undefined;
	style: CSSProperties;
	className: string;
}): ReactNode {
	const { dimension: d, open } = props;
	const { value, by, agent } = d.score;
	const tone = scoreTone(value);
	const suggestions = [d.score, d.headline, d.details].filter(
		(f) => f.suggestion,
	).length;
	return (
		<div
			data-testid="dimension-tile"
			data-tone={tone}
			data-marked={by === "human" || d.older || undefined}
			style={props.style}
			className={`group relative flex aspect-square min-w-0 flex-col self-stretch rounded-lg border border-t-4 border-line bg-raised px-1.5 pt-1.5 pb-2 @2xl:px-2.5 ${SCORE_BAR[tone]} ${
				open ? "ring-2 ring-accent" : ""
			} ${props.className}`}
		>
			{/* Under the ? and the marks, over all the rest of the tile. */}
			<button
				type="button"
				data-triage-tile={d.id}
				aria-label={`${d.name}: ${value} of 5. ${d.headline.value}`}
				aria-expanded={open}
				aria-controls={props.controls}
				onClick={props.onToggle}
				className="absolute inset-x-0 -top-1 bottom-0 cursor-pointer rounded-lg hover:bg-ink/5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
			/>
			{/* Narrow: the name on the whole width, the person's row, then the
			    score with its arrow and the ? along the bottom. Wide: the person
			    and the ? by the name, which wraps before either is covered (the
			    rows under it, w-0, take no part in the columns' widths). */}
			<div className="pointer-events-none grid grow grid-cols-1 grid-rows-[1fr_auto_auto] gap-x-1.5 gap-y-0.5 @2xl:grid-cols-[minmax(0,max-content)_minmax(min-content,1fr)] @2xl:grid-rows-[auto_auto_1fr] @2xl:gap-y-1">
				<span
					aria-hidden
					className="col-span-full min-w-0 text-[0.6875rem] leading-4 font-semibold break-words hyphens-auto text-ink-soft @2xl:col-span-1 @2xl:pr-5 @2xl:text-[0.8125rem] @2xl:group-data-marked:pr-0"
				>
					{d.name}
				</span>
				<span className="col-span-full row-start-3 flex w-0 min-w-full items-center gap-1 font-mono @2xl:row-start-2 @2xl:gap-2">
					<span
						aria-hidden
						data-testid="score"
						className={`text-2xl leading-none font-bold tabular-nums @2xl:text-[1.875rem] ${SCORE_INK[tone]}`}
					>
						{value}
					</span>
					{d.was !== undefined && d.was !== value && (
						// In the score's own colour: which way it went is the arrow's to say.
						<span
							data-moved={value > d.was ? "up" : "down"}
							className={`pointer-events-auto flex text-[0.6875rem] leading-4 font-semibold tabular-nums @2xl:text-xs ${SCORE_INK[tone]}`}
						>
							<LabeledIcon
								icon={value > d.was ? ArrowUpIcon : ArrowDownIcon}
								size={12}
								label={`was ${d.was}`}
								text={`${d.was}`}
							/>
						</span>
					)}
				</span>
				{(by === "human" || d.older) && (
					<span className="pointer-events-auto col-span-full row-start-2 flex items-center gap-2 justify-self-start @2xl:col-span-1 @2xl:col-start-2 @2xl:row-start-1 @2xl:mt-0.5 @2xl:mr-7.5 @2xl:self-start">
						{by === "human" && (
							<LabeledIcon
								icon={PersonIcon}
								size={12}
								label={
									agent === undefined
										? "Set by you"
										: `Set by you. ${props.agent} said ${agent}`
								}
								className="text-accent"
							/>
						)}
						{d.older && (
							<LabeledIcon
								icon={HistoryIcon}
								size={12}
								label={OLDER}
								className="text-warn"
							/>
						)}
					</span>
				)}
				<span
					aria-hidden
					className="col-span-full row-start-3 hidden w-0 min-w-full text-xs leading-[1.125rem] break-words text-muted @2xl:line-clamp-4"
				>
					<OneLine text={d.headline.value} />
				</span>
			</div>
			<AboutDimension
				name={d.name}
				question={d.question}
				examples={d.examples}
			/>
			{props.unsaved && (
				<LabeledIcon
					icon={AlertFillIcon}
					size={16}
					label="Not saved"
					className="absolute! -top-2.5 -left-1.5 rounded-full bg-surface text-bad ring-2 ring-surface"
				/>
			)}
			{suggestions > 0 && (
				<Tooltip content={plural(suggestions, "suggestion")} describe={false}>
					{(trigger) => (
						<span
							{...trigger}
							role="img"
							aria-label={plural(suggestions, "suggestion")}
							className="absolute -top-2 -right-1.5 size-3 rounded-full bg-agent-ink ring-2 ring-surface"
						/>
					)}
				</Tooltip>
			)}
		</div>
	);
}

/** The ?: what the dimension asks, its scale, and a line for a 1, a 3 and a 5 when the agent gave them (decisions 21 and 29). */
function AboutDimension(props: {
	name: string;
	question: string;
	examples: Examples | undefined;
}): ReactNode {
	const { examples } = props;
	return (
		<Tooltip
			content={
				<span className="block space-y-1.5 p-1 [overflow-wrap:anywhere]">
					<span className="block text-sm font-semibold">{props.name}</span>
					<span className="block text-ink-soft">{props.question}</span>
					<span className="block text-muted">
						<Mark tone="ok">1</Mark> let it loose{" · "}
						<Mark tone="bad">5</Mark> keep it on a leash
					</span>
					{examples && (
						<span className="block space-y-0.5 border-t border-edge pt-1.5">
							{(
								[
									[1, examples.low],
									[3, examples.mid],
									[5, examples.high],
								] as const
							).map(([score, example]) => (
								<span key={score} className="flex gap-2 text-ink-soft">
									<Mark tone={scoreTone(score)}>{score}</Mark>
									<span className="min-w-0">{example}</span>
								</span>
							))}
						</span>
					)}
				</span>
			}
		>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					aria-label={`About ${props.name}`}
					className="absolute right-0 bottom-0 flex size-10 cursor-help items-end justify-end rounded-md p-2 @2xl:top-0 @2xl:bottom-auto @2xl:items-start text-muted hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
				>
					<QuestionIcon size={14} aria-hidden />
				</button>
			)}
		</Tooltip>
	);
}

const Mark = (props: { tone: ScoreTone; children: ReactNode }) => (
	<span className={`font-mono font-bold ${SCORE_INK[props.tone]}`}>
		{props.children}
	</span>
);
