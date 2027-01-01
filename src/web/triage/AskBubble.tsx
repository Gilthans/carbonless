import {
	HistoryIcon,
	SparkleFillIcon,
	SyncIcon,
	TrashIcon,
} from "@primer/octicons-react";
import { type ReactNode, useRef } from "react";
import type { ShownAsk, ShownDimension } from "../../shared/triage";
import { Chip, LabeledIcon } from "../overview/parts";
import { Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { ViewerAvatar } from "../threads/people";
import { askName, askTarget } from "./asks";
import { Editable } from "./Editable";
import { fieldName } from "./focusField";
import type { NewAsk } from "./newAsks";
import { OneLine } from "./OneLine";
import { clip, ICON_BUTTON, OLDER } from "./parts";
import { useRemoval } from "./removal";
import { Suggestion } from "./Suggestion";
import { SCORE_INK, scoreTone } from "./score";
import { backTo, type Triage } from "./useTriage";

const BUBBLE =
	"min-w-0 rounded-xl rounded-tl-[3px] border border-line-strong bg-raised pr-1 pl-3 has-[textarea]:border-accent has-[textarea]:bg-canvas has-[textarea]:ring-1 has-[textarea]:ring-accent";

/** An ask's text where its box opens: the same place, line for line. */
const text = (value: string): ReactNode => (
	<p className="py-2.5 text-sm leading-5 [overflow-wrap:anywhere] text-ink">
		<OneLine text={value} />
	</p>
);

/** The reviewer beside what they say; the bubble alone on a phone. */
function Row(props: {
	id: string;
	presence?: string;
	label: string;
	rowRef?: React.Ref<HTMLLIElement>;
	children: ReactNode;
}): ReactNode {
	return (
		<li
			ref={props.rowRef}
			data-ask={props.id}
			data-triage-field={props.presence}
			aria-label={clip(props.label, 120)}
			className="flex min-w-0 items-start gap-2.5"
		>
			<span aria-hidden className="pt-2.5 max-sm:hidden">
				<ViewerAvatar />
			</span>
			<div className="min-w-0 flex-1 space-y-1">{props.children}</div>
		</li>
	);
}

/**
 * One ask as the comment it will be (CAR-604, decision 16): the
 * reviewer's, edited in place, with Remove; under it, never posted, the
 * agent's reason after the dimension it would lower and that one's score
 * (decision 28), and what the agent would say instead.
 */
export function AskBubble(props: {
	ask: ShownAsk;
	/** The dimension it would lower. */
	lowers: ShownDimension | undefined;
	triage: Triage | null;
	/** The keyboard was on it when Remove was pressed. */
	onRemoving: () => void;
	onRemoved: () => void;
	onRemoveFailed: () => void;
}): ReactNode {
	const { ask, lowers, triage } = props;
	const target = askTarget(ask.id);
	const name = askName(ask.text.value);
	const li = useRef<HTMLLIElement>(null);
	const { remove, removing, error } = useRemoval({
		target,
		what: name,
		kept: ask.older === true,
		triage,
		onRemoving: () => {
			if (li.current?.contains(document.activeElement)) props.onRemoving();
		},
		onRemoved: props.onRemoved,
		onRemoveFailed: props.onRemoveFailed,
	});
	const suggested = ask.text.suggestion;
	return (
		<Row
			id={ask.id}
			presence={fieldName(target, "presence")}
			label={ask.text.value}
			rowRef={li}
		>
			<div className={BUBBLE}>
				<Editable
					shown={ask.text}
					target={target}
					field="text"
					name={name}
					edit={triage?.edit}
					line
					bubble={{
						own: ask.added === true,
						after: (saving) => (
							<Tooltip content="Remove" describe={false} lazy>
								{(trigger) => (
									<button
										type="button"
										{...trigger}
										data-ask-remove=""
										aria-label={`Remove ${name}`}
										aria-busy={removing || undefined}
										aria-disabled={removing || undefined}
										onClick={remove}
										className={`${ICON_BUTTON} ${saving ? "max-sm:hidden" : ""}`}
									>
										{removing ? (
											<Spinner label="Removing" size={16} />
										) : (
											<TrashIcon size={16} aria-hidden />
										)}
									</button>
								)}
							</Tooltip>
						),
					}}
				>
					{text}
				</Editable>
				{error && <Refusal>{error}</Refusal>}
			</div>
			{(ask.why || lowers || ask.older) && (
				<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 pl-1 text-sm text-agent-ink">
					{(ask.why || lowers) && (
						<LabeledIcon
							icon={SparkleFillIcon}
							label="Your agent's reason, not sent"
							size={12}
						/>
					)}
					{lowers && (
						<span className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-agent-edge bg-agent px-2 py-0.5 text-xs font-medium">
							<span className="min-w-0 break-words">{lowers.name}</span>
							<b
								className={`font-mono ${SCORE_INK[scoreTone(lowers.score.value)]}`}
							>
								{lowers.score.value}
							</b>
						</span>
					)}
					{ask.why && (
						<span className="min-w-0 [overflow-wrap:anywhere]">
							<OneLine text={ask.why} />
						</span>
					)}
					{ask.older && (
						<Chip
							tone="yellow"
							icon={HistoryIcon}
							tip="Not in the latest analysis: kept for your edit"
						>
							{OLDER}
						</Chip>
					)}
				</div>
			)}
			{suggested && (
				<Suggestion
					key={suggested.value}
					what={name}
					target={target}
					field="text"
					why={suggested.why}
					decide={
						triage
							? (decision) =>
									triage.decide(
										{ target, field: "text", value: suggested.value, decision },
										decision === "accepted"
											? {
													what: name,
													change: backTo(target, "text", ask.text),
												}
											: undefined,
									)
							: undefined
					}
				>
					<OneLine text={suggested.value} />
				</Suggestion>
			)}
		</Row>
	);
}

/** An ask just added, until the server has it: on its way, or refused with why, to send again or take out. */
export function NewAskBubble(props: {
	ask: NewAsk;
	onAgain: () => void;
	onDrop: () => void;
}): ReactNode {
	const { ask } = props;
	const name = askName(ask.text);
	return (
		<Row id={`new-${ask.key}`} label={ask.text}>
			<div className={BUBBLE}>
				<div className="flex min-w-0 items-start">
					<div className="min-w-0 flex-1">{text(ask.text)}</div>
					{ask.error === null ? (
						<span className="flex size-10 shrink-0 items-center justify-center">
							<Spinner label={`Adding ${name}`} size={16} />
						</span>
					) : (
						<>
							<Tooltip content="Try again" describe={false} lazy>
								{(trigger) => (
									<button
										type="button"
										{...trigger}
										aria-label={`Add ${name} again`}
										onClick={props.onAgain}
										className={ICON_BUTTON}
									>
										<SyncIcon size={16} aria-hidden />
									</button>
								)}
							</Tooltip>
							<Tooltip content="Remove" describe={false} lazy>
								{(trigger) => (
									<button
										type="button"
										{...trigger}
										aria-label={`Remove ${name}`}
										onClick={props.onDrop}
										className={ICON_BUTTON}
									>
										<TrashIcon size={16} aria-hidden />
									</button>
								)}
							</Tooltip>
						</>
					)}
				</div>
				{ask.error !== null && <Refusal>{ask.error}</Refusal>}
			</div>
		</Row>
	);
}

const Refusal = (props: { children: string }) => (
	<p role="alert" className="pr-2 pb-2 text-sm break-words text-bad">
		{props.children}
	</p>
);
