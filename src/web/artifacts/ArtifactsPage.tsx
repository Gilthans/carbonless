import "github-markdown-css/github-markdown-dark.css";
import { PaperclipIcon, QuestionIcon } from "@primer/octicons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import type { ArtifactsResponse } from "../../shared/artifacts";
import type { Progress, StateChange } from "../../shared/types";
import {
	ApiError,
	artifactsKey,
	artifactsQuery,
	postArtifactStates,
	sessionQuery,
} from "../api";
import { PatchsetGraph } from "../files/PatchsetGraph";
import { ProgressBar } from "../files/ProgressBar";
import { unitWord, useUnit } from "../files/unit";
import { LabeledIcon } from "../overview/parts";
import { SkeletonBar, Spinner } from "../Spinner";
import { ErrorMessage } from "../ui";
import { ArtifactRow } from "./ArtifactRow";
import { TARGET_FIXED, useArtifactsComparison } from "./since";
import { UploadButton } from "./UploadButton";

/**
 * The Review Artifacts tab (CAR-438): files attached to the review's
 * commits, before | after per path, with their own marks and progress
 * (artifact lines only, never the Files numbers). Versions on commits the
 * review never saw list under "Other commits", markable and counted.
 * Files' patch set graph picks the comparison base (since.ts): on an
 * earlier patch set, the since view, its own files, marks and progress.
 */

/** Only read while pending, where the bar shows no numbers. */
const NO_PROGRESS: Progress = {
	clusters: { total: 0, reviewed: 0, crossedOff: 0 },
	lines: { total: 0, reviewed: 0, crossedOff: 0 },
	files: { total: 0, reviewed: 0, crossedOff: 0, done: 0 },
};

/** The answer with `changes` shown at once (the server's answer replaces it). */
function withMarks(
	data: ArtifactsResponse,
	changes: StateChange[],
): ArtifactsResponse {
	const states = new Map(changes.map((c) => [c.key, c.state]));
	return {
		...data,
		files: data.files.map((f) =>
			f.clusters.some((c) => states.has(c.key))
				? {
						...f,
						clusters: f.clusters.map((c) => {
							const state = states.get(c.key);
							if (!state) return c;
							const {
								reviewedLines: _r,
								crossedLines: _c,
								carried: _k,
								linesCarried: _l,
								inconclusiveLines: _i,
								...rest
							} = c;
							return { ...rest, state };
						}),
					}
				: f,
		),
	};
}

/** Marks on the view shown: the full view's, or the since view's (`since`). */
function useMarks(revision: string | undefined, since: number | null) {
	const client = useQueryClient();
	const key = artifactsKey(since);
	return useMutation({
		mutationFn: (changes: StateChange[]) =>
			postArtifactStates(revision ?? "", changes, since),
		onMutate: async (changes) => {
			await client.cancelQueries({ queryKey: key });
			const before = client.getQueryData<ArtifactsResponse>(key);
			if (before) client.setQueryData(key, withMarks(before, changes));
			return { before };
		},
		onSuccess: (answer) => client.setQueryData(key, answer),
		onError: (_error, _changes, context) => {
			// Never a mark the server didn't keep: back to what it holds.
			if (context?.before) client.setQueryData(key, context.before);
			void client.invalidateQueries({ queryKey: key });
		},
	});
}

/** Where the rows will be, while the answer is on its way (principle 8). */
function Loading() {
	return (
		<div className="space-y-3">
			<div className="flex justify-center py-2">
				<Spinner label="Loading artifacts" size={20} />
			</div>
			{[0, 1].map((i) => (
				<div
					key={i}
					className="space-y-2 rounded-lg border border-line bg-raised px-3 py-3"
				>
					<SkeletonBar className="w-1/3" />
					<SkeletonBar className="w-2/3" />
					<SkeletonBar className="w-1/2" />
				</div>
			))}
		</div>
	);
}

export function ArtifactsPage() {
	const session = useQuery(sessionQuery);
	const comparison = useArtifactsComparison(session.data);
	const { since } = comparison;
	// Asked once the session says which view (the since view by default
	// after a second patch set, as Files): pending, never empty, until then.
	const query = useQuery({
		...artifactsQuery(since),
		enabled: comparison.viewing !== null,
	});
	const [unit, setUnit] = useUnit();
	const data = query.data;
	const marks = useMarks(data?.revision, since);
	// Stable, so a mark re-renders only the rows whose data changed (memo).
	const { mutate } = marks;
	const mark = useCallback(
		(changes: StateChange[]) => mutate(changes),
		[mutate],
	);
	const failed = session.isError || query.isError;
	const pending = query.isPending && !failed;
	const rows = data?.files.flatMap((f, i) =>
		f.artifact.unplaced ? [] : [{ file: f, index: i }],
	);
	const others = data?.files.flatMap((f, i) =>
		f.artifact.unplaced ? [{ file: f, index: i }] : [],
	);
	const empty = data !== undefined && data.files.length === 0;
	// Rows with no line to read (a since view where nothing changed):
	// "Nothing to read", never a 100% made of nothing.
	const nothing = data !== undefined && data.progress.clusters.total === 0;
	const stale = marks.error instanceof ApiError && marks.error.status === 409;
	// Carried marks (owner, 2026-12-07): counted apart, yellow, in the unit.
	const inconclusive = pending || failed ? 0 : (data?.inconclusive[unit] ?? 0);
	return (
		<div
			data-testid="artifacts-page"
			aria-busy={pending || undefined}
			className="space-y-3"
		>
			<h1 className="sr-only">Review artifacts</h1>
			{/* Files' graph (principle 9): the base on a patch set is the since view. */}
			{session.data && (
				<PatchsetGraph
					session={session.data}
					comparison={comparison}
					targetFixed={TARGET_FIXED}
				/>
			)}
			<ProgressBar
				progress={data?.progress ?? NO_PROGRESS}
				unit={unit}
				onUnitChange={setUnit}
				pending={pending}
				instead={failed ? "failed" : empty || nothing ? "empty" : undefined}
				view={since === null ? "full" : `since ${since}`}
			>
				{inconclusive > 0 && (
					<LabeledIcon
						icon={QuestionIcon}
						label={`Inconclusive review: ${inconclusive} ${unitWord(unit, inconclusive)}`}
						text={String(inconclusive)}
						className="gap-1 text-sm text-warn tabular-nums"
					/>
				)}
				{/* A slot kept while loading: the button never shifts the bar. */}
				<span className="ml-auto flex min-h-10 min-w-10 items-center gap-1">
					{data?.writable && <UploadButton />}
				</span>
			</ProgressBar>
			{marks.isError && (
				<ErrorMessage
					error={
						stale ? new Error("The artifacts changed: reloaded") : marks.error
					}
				/>
			)}
			{failed ? (
				<ErrorMessage
					error={session.error ?? query.error ?? new Error("Failed")}
				/>
			) : pending ? (
				<Loading />
			) : empty ? (
				<div className="flex flex-col items-center gap-2 py-10 text-sm text-muted">
					<PaperclipIcon size={24} aria-hidden />
					<p>No artifacts yet</p>
				</div>
			) : (
				<>
					{rows?.map(({ file, index }) => (
						<ArtifactRow
							key={file.artifact.key}
							file={file}
							index={index}
							writable={data?.writable ?? false}
							onMark={mark}
						/>
					))}
					{others && others.length > 0 && (
						<section aria-label="Other commits" className="space-y-3 pt-2">
							<h2 className="font-display text-base font-semibold text-ink">
								Other commits
							</h2>
							{others.map(({ file, index }) => (
								<ArtifactRow
									key={file.artifact.key}
									file={file}
									index={index}
									writable={data?.writable ?? false}
									onMark={mark}
								/>
							))}
						</section>
					)}
				</>
			)}
		</div>
	);
}
