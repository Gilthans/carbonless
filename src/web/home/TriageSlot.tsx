import type { Icon } from "@primer/octicons-react";
import {
	AlertIcon,
	BookIcon,
	ClockIcon,
	HourglassIcon,
	ReplyIcon,
	SparkleFillIcon,
	ZapIcon,
} from "@primer/octicons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import {
	type HomeRow,
	type TriageSlot as Slot,
	slotKey,
	type TriageSlots,
} from "../../shared/home";
import type { Path } from "../../shared/triage";
import { Spinner } from "../Spinner";
import { ErrorToast } from "../Toasts";
import { Tooltip } from "../Tooltip";
import { PATH_NAME } from "../triage/pathError";
import { SCORE_INK, scoreTone } from "../triage/score";
import {
	hasSlot,
	leaveHome,
	postAnalyze,
	triageSlotsKey,
	triageSlotsQuery,
} from "./homeApi";
import { Sign } from "./PrRow";

const PATH_ICON: Record<Path, Icon> = {
	"send-back": ReplyIcon,
	prepare: BookIcon,
	quick: ZapIcon,
};

/** 40px square in every state, blank too: what it holds moves nothing. It reaches into the row's padding, so a row is little taller for it, or none where it is one line. */
const PLACE =
	"relative z-10 -my-1 flex h-10 w-10 shrink-0 items-center justify-center lg:-my-2";
const press =
	"flex h-10 w-10 items-center justify-center rounded-lg focus-visible:outline-2 focus-visible:outline-accent";
/** The brand's teal: the agent's. */
const ANALYZE =
	"border border-agent-edge bg-agent text-agent-ink hover:border-accent";

/**
 * What a row's triage says (CAR-604, mockup 5), at the row's end: the path
 * suggested, or chosen, in the highest score's colour, a dot once the PR was
 * pushed since; where an analysis is on its way; or Analyze. Blank on the
 * viewer's own PRs. HomePage keeps the answers read.
 */
export function TriageSlot(props: { row: HomeRow; viewer: string }): ReactNode {
	const { row, viewer } = props;
	const client = useQueryClient();
	const key = slotKey(row);
	const query = useQuery({
		...triageSlotsQuery(0, []),
		enabled: false,
		select: (d: TriageSlots) => d.slots[key],
	});
	const analyze = useMutation({
		mutationFn: () => postAnalyze([row]),
		// A read already out would put the old answer back.
		onMutate: () => client.cancelQueries({ queryKey: triageSlotsKey }),
		onSuccess: (slots) => client.setQueryData(triageSlotsKey, slots),
		onError: () => client.invalidateQueries({ queryKey: triageSlotsKey }),
	});
	const slot = query.data;
	const busy = (label: string) => (
		<span aria-busy="true" className="flex">
			<Spinner label={label} size={18} />
		</span>
	);
	return (
		<span className={PLACE}>
			{analyze.isPending ? (
				busy("Asking for the analysis")
			) : slot ? (
				<Shown slot={slot} busy={busy} onAnalyze={() => analyze.mutate()} />
			) : !hasSlot(row, viewer) ? null : query.isError && !query.data ? (
				<Sign
					focusable
					label={`Triage not read: ${query.error.message}`}
					className="text-warn"
				>
					<AlertIcon size={16} aria-hidden />
				</Sign>
			) : (
				busy("Loading triage")
			)}
			{analyze.isError && (
				<ErrorToast
					testId="analyze-failed"
					text={`Not analyzed: ${analyze.error.message}`}
					onDismiss={analyze.reset}
				/>
			)}
		</span>
	);
}

function Shown(props: {
	slot: Slot;
	busy: (label: string) => ReactNode;
	onAnalyze: () => void;
}): ReactNode {
	const { slot, busy, onAnalyze } = props;
	switch (slot.state) {
		case "none":
			return (
				<AnalyzeButton label="Analyze" className={ANALYZE} onPress={onAnalyze}>
					<SparkleFillIcon size={18} aria-hidden />
				</AnalyzeButton>
			);
		case "failed":
			return (
				<AnalyzeButton
					label={`Analysis failed: ${slot.error}. Analyze again`}
					className="border border-bad/50 text-bad hover:border-accent"
					onPress={onAnalyze}
				>
					<AlertIcon size={18} aria-hidden />
				</AnalyzeButton>
			);
		case "queued":
			return (
				<Sign focusable label="Queued" className="text-muted">
					<ClockIcon size={18} aria-hidden />
				</Sign>
			);
		case "running":
			return busy("Analyzing");
		case "waiting":
			return (
				<OverviewLink
					review={slot.review}
					label="Waiting for your agent"
					className="text-muted"
				>
					<HourglassIcon size={18} aria-hidden />
				</OverviewLink>
			);
		case "done":
			return <Done slot={slot} />;
	}
}

/** The path as an icon: the agent's in the highest score's colour, the reviewer's muted: it is dealt with. */
function Done({ slot }: { slot: Slot & { state: "done" } }): ReactNode {
	const { path, suggested, reason, score, older } = slot;
	const PathIcon = PATH_ICON[path];
	const chose = suggested ? `You chose ${PATH_NAME[path]}. ` : "";
	const tip = `${chose}${PATH_NAME[suggested ?? path]} · ${reason}`;
	const says = `${chose}${PATH_NAME[suggested ?? path]} suggested, highest score ${score}: ${reason}`;
	return (
		<OverviewLink
			review={slot.review}
			label={older ? `${says}. Older push` : says}
			tip={older ? `${tip} · Older push` : tip}
			className={suggested ? "text-muted" : SCORE_INK[scoreTone(score)]}
		>
			<PathIcon size={18} aria-hidden />
			{older && (
				<span
					data-testid="triage-older"
					className="absolute top-1.5 right-1.5 h-[7px] w-[7px] rounded-full bg-warn"
				/>
			)}
		</OverviewLink>
	);
}

function AnalyzeButton(props: {
	label: string;
	className: string;
	onPress: () => void;
	children: ReactNode;
}): ReactNode {
	return (
		<Tooltip content={props.label} describe={false}>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					aria-label={props.label}
					onClick={props.onPress}
					className={`${press} ${props.className}`}
				>
					{props.children}
				</button>
			)}
		</Tooltip>
	);
}

/** Opens the review's Overview, whatever tab it would land on. */
function OverviewLink(props: {
	review: string | undefined;
	label: string;
	/** The tooltip, where it is shorter than the label: the icon says the rest. */
	tip?: string;
	className: string;
	children: ReactNode;
}): ReactNode {
	return (
		<Tooltip content={props.tip ?? props.label} describe={false}>
			{(trigger) => (
				<a
					{...trigger}
					href={`/r/${props.review}/overview`}
					onClick={leaveHome}
					aria-label={props.label}
					className={`${press} relative hover:bg-overlay ${props.className}`}
				>
					{props.children}
				</a>
			)}
		</Tooltip>
	);
}
