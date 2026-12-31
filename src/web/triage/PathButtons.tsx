import {
	AlertIcon,
	BookIcon,
	ReplyIcon,
	ZapIcon,
} from "@primer/octicons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useRef, useSyncExternalStore } from "react";
import type { PrSize } from "../../shared/prSize";
import type { Path, TriageView } from "../../shared/triage";
import type { PrOverview } from "../../shared/types";
import { chipOpensDrawer } from "../agent/AgentChip";
import { agentStatusQuery } from "../agent/api";
import { overviewQuery, sessionQuery } from "../api";
import { plural } from "../overview/parts";
import { usePageActive } from "../pageActive";
import { useReviewId } from "../reviewId";
import { SkeletonBar } from "../Spinner";
import { ErrorToast } from "../Toasts";
import { Tooltip } from "../Tooltip";
import { rereadAfterVerdict } from "../threads/threadWrites";
import { ErrorMessage, safeHref } from "../ui";
import {
	type Opinion,
	offReason,
	postStands,
	standingOpinion,
} from "../verdict/standing";
import { asksToPost } from "./asks";
import { BigButton, BigFace, BigSlot, bigButton } from "./BigButton";
import { useFieldEdits } from "./fieldEdits";
import { PATH_NAME, type PathProblem } from "./pathError";
import { pathToast, pressProblem } from "./pathNote";
import { isSettled, pressSays } from "./pressSays";
import { recordQuick } from "./quick";
import { SizeLine, useSize } from "./SizeLine";
import { SnoozeButton } from "./SnoozeButton";
import { triageHead } from "./triageHead";
import { type PostingPath, usePaths } from "./usePaths";
import { useTriage } from "./useTriage";

/** How the reviewer's verdict before this is called, on the button that replaces it. */
const REPLACES: Record<Opinion, string> = {
	APPROVED: "replaces your Approve",
	CHANGES_REQUESTED: "replaces your Request changes",
};
const KEEP_TURN = "Press Prepare For Review again to keep your turn";
const KEEP_TURN_TIP =
	"Your comment is on GitHub, but the steps after it aren't done: your turn isn't kept, and an earlier verdict of yours may still stand.";

/**
 * What to do with the PR (CAR-604, spec item 8): Send Back, Prepare For
 * Review, Quick Review and Snooze, in the same places whatever the state.
 * One that can't be pressed says why. As of a past moment, in an earlier
 * review and in another reviewer's view only Quick Review, which writes
 * nothing there.
 */
export function PathButtons(): ReactNode {
	const { query, view, triage } = useTriage();
	const store = useFieldEdits();
	const client = useQueryClient();
	const session = useQuery({ ...sessionQuery, enabled: false }).data;
	const overview = useQuery({ ...overviewQuery, enabled: false }).data;
	const agent = useQuery({ ...agentStatusQuery, enabled: false }).data;
	const { press, pressing } = usePaths(triage);
	const { size, error: sizeError } = useSize();

	const post = view?.path?.post;
	const inDoubt = post?.state === "posting";
	const was = useRef(inDoubt);
	useEffect(() => {
		if (was.current && !inDoubt) {
			// GitHub has said: what the page knows of it is older.
			rereadAfterVerdict(client);
		}
		was.current = inDoubt;
	}, [inDoubt, client]);
	const problem = useProblem(
		view?.path ?? null,
		triageHead(view, session),
		overview,
		pressing !== null,
	);

	const readOnly =
		view?.landing === "details" ||
		Boolean(session?.asOf) ||
		overview?.writes === "as-of" ||
		overview?.writes === "viewer" ||
		overview?.writes === "old-review";
	const recommended =
		view?.analysis && !view.analysis.older
			? view.analysis.recommendation
			: null;
	const why = (path: Path) =>
		!readOnly && recommended?.path === path ? recommended.reason : null;

	const asks = view && !readOnly ? asksToPost(store, view.asks).length : 0;
	const posting =
		pressing ?? (inDoubt ? (view?.path?.path as PostingPath) : null);
	const cant =
		(overview && offReason(overview)) ??
		(view
			? triage
				? null
				: "Pinned on one version: nothing is posted"
			: query.isError
				? "The triage couldn't be read"
				: "Loading the asks");
	const waits = posting
		? pressing
			? "Posting"
			: "crb is checking whether GitHub has the last one"
		: null;
	const sendOff =
		cant ??
		(overview?.youAuthor ? "You can't send back your own PR" : null) ??
		waits ??
		(asks === 0 ? "Write an ask first" : null);
	// A question waits for its agent; with none it would wait for good. The
	// turn left unkept is worth a press all the same.
	const noAgent = agent !== undefined && !chipOpensDrawer(agent);
	const prepareOff =
		cant ??
		(pressing || asks > 0 || posting === "prepare" ? waits : null) ??
		(noAgent && !view?.unfinished ? "Connect your agent first" : null);
	const opinion = overview ? standingOpinion(undefined, overview) : null;
	const count = plural(asks, "ask");
	const second = (text: string) =>
		view || query.isError ? (
			text
		) : (
			<span aria-busy="true" className="inline-flex h-4 items-center">
				<span className="sr-only">Loading the asks</span>
				<SkeletonBar className="w-28" />
			</span>
		);
	const busyOf = (path: PostingPath) =>
		posting !== path
			? null
			: path === "prepare" && asks === 0
				? "Asking your agent"
				: "Posting";
	return (
		<div className="space-y-3">
			<Grid>
				{!readOnly && (
					<BigButton
						icon={ReplyIcon}
						name={PATH_NAME["send-back"]}
						off={sendOff}
						busy={busyOf("send-back")}
						why={why("send-back")}
						onPress={() => press("send-back")}
					>
						{second(asks > 0 ? `${count} · Request changes` : "Write asks")}
					</BigButton>
				)}
				{!readOnly && (
					<BigButton
						icon={BookIcon}
						name={PATH_NAME.prepare}
						off={prepareOff}
						busy={busyOf("prepare")}
						why={why("prepare")}
						onPress={() => press("prepare")}
					>
						{second(
							asks === 0
								? "Chapters, glossary"
								: `${count} · ${opinion ? REPLACES[opinion] : "chapters, glossary"}`,
						)}
					</BigButton>
				)}
				{/* In its place in the tree whatever is beside it: a press under way isn't lost as the page learns it only reads. */}
				<Quick why={why("quick")} size={size} failed={sizeError !== null} />
				{!readOnly && <SnoozeButton />}
			</Grid>
			{sizeError && <ErrorMessage error={sizeError} onCanvas />}
			{!readOnly && problem && (
				<Problem key={problem.text} text={problem.text} link={problem.link} />
			)}
			{!readOnly && view?.unfinished && !pressing && !cant && (
				<Tooltip content={KEEP_TURN_TIP}>
					{(trigger) => (
						<p
							{...trigger}
							role="status"
							// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
							tabIndex={0}
							className="canvas-tint-warn flex min-h-10 w-fit max-w-full items-center gap-2 rounded-md border border-warn/40 px-3 py-2 text-sm text-warn focus-visible:outline-2 focus-visible:outline-accent"
						>
							<AlertIcon size={16} aria-hidden className="shrink-0" />
							{KEEP_TURN}
						</p>
					)}
				</Tooltip>
			)}
		</div>
	);
}

/**
 * What there is to say of the last press (pressSays), nothing while one is
 * out. Once the reviewer is here:
 * - the toast that told of the same press goes, as it is said here;
 * - a press the ref has settled, or of another version of the PR, is
 *   dropped for good: whatever path comes next, it never comes back.
 */
function useProblem(
	path: TriageView["path"],
	head: string | undefined,
	overview: PrOverview | undefined,
	pressing: boolean,
): PathProblem | null {
	const kept = useSyncExternalStore(
		pressProblem.subscribe,
		pressProblem.get,
		pressProblem.get,
	);
	const active = usePageActive();
	useEffect(() => {
		if (!active || !kept || head === undefined) return;
		const gone = !kept.heads.includes(head);
		const toast = pathToast.get();
		if (!gone && toast?.kind === "problem" && toast.of === kept) {
			pathToast.show(null);
		}
		if (gone || isSettled(kept, path)) pressProblem.show(null);
	}, [active, kept, head, path]);
	if (pressing) return null;
	return pressSays(kept, path, { head, stands: postStands(path, overview) });
}

/** One column on a phone, then two, then all four in a row. Toasts keep off it (Toasts.tsx). */
const Grid = (props: { children: ReactNode }) => (
	<div className="@container" data-toasts-clear="">
		<div className="grid grid-cols-1 gap-3 @lg:grid-cols-2 @4xl:grid-cols-4">
			{props.children}
		</div>
	</div>
);

/** Why nothing was posted, brought into view: the press may be far from it on a phone. */
function Problem(props: {
	text: string;
	link?: { url: string; label: string } | undefined;
}): ReactNode {
	const at = useRef<HTMLParagraphElement>(null);
	useEffect(() => {
		at.current?.scrollIntoView?.({ block: "nearest" });
	}, []);
	const url = safeHref(props.link?.url);
	return (
		<p
			ref={at}
			role="alert"
			className="canvas-tint-bad flex min-w-0 items-start gap-2 rounded-md border border-bad/40 px-3 py-2 text-sm text-bad"
		>
			<AlertIcon size={16} aria-hidden className="mt-0.5 shrink-0" />
			<span className="min-w-0 [overflow-wrap:anywhere]">
				{props.text}
				{url && (
					<>
						{" "}
						<a
							href={url}
							target="_blank"
							rel="noreferrer"
							className="inline-flex min-h-10 items-center text-link underline focus-visible:outline-2 focus-visible:outline-accent sm:min-h-0"
						>
							{props.link?.label}
						</a>
					</>
				)}
			</span>
		</p>
	);
}

/** Quick Review: opens Files changed, where the review opens from then on. */
function Quick(props: {
	why: string | null;
	size: PrSize | null;
	/** The size couldn't be read (said under the buttons). */
	failed: boolean;
}): ReactNode {
	const id = useReviewId();
	const client = useQueryClient();
	const record = useMutation({
		mutationFn: () => {
			// Another path starts: what became of the last press is over.
			pressProblem.show(null);
			return recordQuick(client);
		},
	});
	const suggested = props.why !== null;
	return (
		<>
			<BigSlot why={props.why}>
				<Link
					to="/r/$id/files"
					params={{ id }}
					onClick={() => record.mutate()}
					// A middle click opens it in a new tab, as Ctrl-click does.
					onAuxClick={(e) => {
						if (e.button === 1) record.mutate();
					}}
					className={bigButton(suggested)}
				>
					<BigFace icon={ZapIcon} name={PATH_NAME.quick} suggested={suggested}>
						{(props.size || !props.failed) && <SizeLine size={props.size} />}
					</BigFace>
				</Link>
			</BigSlot>
			{record.error && (
				<ErrorToast
					testId="quick-review-failed"
					text={`Quick Review wasn't saved: ${record.error.message}`}
					onDismiss={record.reset}
				/>
			)}
		</>
	);
}
