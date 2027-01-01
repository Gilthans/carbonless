import {
	CheckIcon,
	CircleIcon,
	type Icon,
	XIcon,
} from "@primer/octicons-react";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useId } from "react";
import type { AskStatus, ShownAnalysis, TriageView } from "../../shared/triage";
import { sessionQuery } from "../api";
import { LabeledIcon } from "../overview/parts";
import { RelativeTime } from "../RelativeTime";
import { safeHref } from "../ui";
import { CARD, SECTION_LABEL } from "./Dimensions";
import { HalfCircleIcon } from "./HalfCircleIcon";
import { OneLine } from "./OneLine";
import { SourceChip } from "./SourceChip";
import {
	type SourceAt,
	type SourceFacts,
	sourceKey,
	uniqueSources,
} from "./sourceTarget";

type SentBack = NonNullable<TriageView["sentBack"]>;

/** `unchecked`: no analysis has said yet, so neither its colour nor its shape does. */
const MARKS: Record<
	AskStatus | "unchecked",
	{ icon: Icon; label: string; tone: string }
> = {
	answered: {
		icon: CheckIcon,
		label: "Answered",
		tone: "bg-ok/15 text-ok",
	},
	partly: {
		icon: HalfCircleIcon,
		label: "Partly answered",
		tone: "bg-warn/15 text-warn",
	},
	open: { icon: XIcon, label: "Still open", tone: "bg-bad/15 text-bad" },
	unchecked: {
		icon: CircleIcon,
		label: "Not checked yet",
		tone: "bg-overlay text-muted",
	},
};

/**
 * Since you sent it back (CAR-604, step 5): the Overview's interdiff. Each
 * ask of the last Send Back, as it was sent, with what the analysis shown
 * says became of it, why, and the sources that show it. Until an analysis of
 * a later push is in, none is checked: "yet", unless the PR ended on a push
 * past the one the triage is of (`head`), which no analysis can be of any
 * more. Nothing with no asks.
 */
export function SinceSentBack(props: {
	sentBack: SentBack;
	/** The triage's head (TriageView.head). */
	head: string | null;
	/** What the sources' chips need: the analysis that names them. Without one there are none. */
	chips?: { analysis: ShownAnalysis; facts: SourceFacts };
}): ReactNode {
	const { sentBack, head, chips } = props;
	const label = useId();
	const session = useQuery({ ...sessionQuery, enabled: false }).data;
	const never =
		!!session?.ended && head !== null && head !== session.currentHead;
	if (sentBack.asks.length === 0) return null;
	const url = safeHref(sentBack.url);
	return (
		<section
			aria-labelledby={label}
			data-testid="since-sent-back"
			className={CARD}
		>
			<div className="flex min-h-10 flex-wrap items-center gap-x-3 text-sm text-muted">
				<h3 id={label} className={SECTION_LABEL}>
					Since you sent it back
				</h3>
				<RelativeTime iso={sentBack.at} />
				{url && (
					<a
						href={url}
						target="_blank"
						rel="noreferrer"
						className="inline-flex min-h-10 items-center text-link underline focus-visible:outline-2 focus-visible:outline-accent"
					>
						View on GitHub
					</a>
				)}
			</div>
			<ul>
				{sentBack.asks.map((ask) => (
					<AskRow key={ask.id} ask={ask} never={never} chips={chips} />
				))}
			</ul>
		</section>
	);
}

function AskRow(props: {
	ask: SentBack["asks"][number];
	/** No analysis will say what became of it. */
	never: boolean;
	chips: { analysis: ShownAnalysis; facts: SourceFacts } | undefined;
}): ReactNode {
	const { ask, chips } = props;
	const status = ask.status ?? "unchecked";
	const mark = MARKS[status];
	const label =
		status === "unchecked" && props.never ? "Not checked" : mark.label;
	const sources = chips ? uniqueSources(ask.sources ?? []) : [];
	return (
		<li
			data-status={status}
			className="flex min-w-0 items-start gap-2.5 border-t border-line py-1 text-sm first:border-t-0"
		>
			<span
				className={`mt-2 flex size-6 shrink-0 items-center justify-center rounded-full ${mark.tone}`}
			>
				<LabeledIcon icon={mark.icon} size={12} label={label} />
			</span>
			<div className="flex min-w-0 flex-1 flex-wrap items-start gap-x-3">
				<div className="min-w-0 flex-1 basis-56 py-2.5 [overflow-wrap:anywhere]">
					<p className="text-ink">
						<OneLine text={ask.text} />
					</p>
					{ask.why && (
						<p className="text-ink-soft">
							<OneLine text={ask.why} />
						</p>
					)}
				</div>
				{chips && sources.length > 0 && (
					<div className="flex max-w-full min-w-0 flex-wrap gap-1.5 pb-1 sm:max-w-1/2 sm:pb-0">
						{sources.map((source) => (
							<SourceChip
								key={sourceKey(source)}
								source={source}
								at={atOf(chips.analysis)}
								facts={chips.facts}
							/>
						))}
					</div>
				)}
			</div>
		</li>
	);
}

/** The push the reports' sources are of: the analysis's. */
const atOf = ({ head, base, older, patchset }: ShownAnalysis): SourceAt => ({
	head,
	base,
	older,
	patchset,
	kept: false,
});
