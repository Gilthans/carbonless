import "github-markdown-css/github-markdown-dark.css";
import { HistoryIcon, PaperclipIcon } from "@primer/octicons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import type { ArtifactsResponse } from "../../shared/artifacts";
import type { Progress, StateChange } from "../../shared/types";
import {
	ApiError,
	ARTIFACTS_KEY,
	artifactsQuery,
	postArtifactStates,
} from "../api";
import { ProgressBar } from "../files/ProgressBar";
import { useUnit } from "../files/unit";
import { LabeledIcon } from "../overview/parts";
import { SkeletonBar, Spinner } from "../Spinner";
import { ErrorMessage } from "../ui";
import { ArtifactRow } from "./ArtifactRow";
import { UploadButton } from "./UploadButton";

/**
 * The Review Artifacts tab (CAR-438): files attached to the review's
 * commits, before | after per path, with their own marks and progress
 * (artifact lines only, never the Files numbers). Versions on commits the
 * review never saw list under "Other commits", markable and counted.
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
								...rest
							} = c;
							return { ...rest, state };
						}),
					}
				: f,
		),
	};
}

function useMarks(revision: string | undefined) {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (changes: StateChange[]) =>
			postArtifactStates(revision ?? "", changes),
		onMutate: async (changes) => {
			await client.cancelQueries({ queryKey: ARTIFACTS_KEY });
			const before = client.getQueryData<ArtifactsResponse>(ARTIFACTS_KEY);
			if (before) {
				client.setQueryData(ARTIFACTS_KEY, withMarks(before, changes));
			}
			return { before };
		},
		onSuccess: (answer) => client.setQueryData(ARTIFACTS_KEY, answer),
		onError: (_error, _changes, context) => {
			// Never a mark the server didn't keep: back to what it holds.
			if (context?.before) client.setQueryData(ARTIFACTS_KEY, context.before);
			void client.invalidateQueries({ queryKey: ARTIFACTS_KEY });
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
	const query = useQuery(artifactsQuery);
	const [unit, setUnit] = useUnit();
	const data = query.data;
	const marks = useMarks(data?.revision);
	// Stable, so a mark re-renders only the rows whose data changed (memo).
	const { mutate } = marks;
	const mark = useCallback(
		(changes: StateChange[]) => mutate(changes),
		[mutate],
	);
	const pending = query.isPending;
	const rows = data?.files.flatMap((f, i) =>
		f.artifact.unplaced ? [] : [{ file: f, index: i }],
	);
	const others = data?.files.flatMap((f, i) =>
		f.artifact.unplaced ? [{ file: f, index: i }] : [],
	);
	const empty = data !== undefined && data.files.length === 0;
	const stale = marks.error instanceof ApiError && marks.error.status === 409;
	return (
		<div
			data-testid="artifacts-page"
			aria-busy={pending || undefined}
			className="space-y-3"
		>
			<h1 className="sr-only">Review artifacts</h1>
			<ProgressBar
				progress={data?.progress ?? NO_PROGRESS}
				unit={unit}
				onUnitChange={setUnit}
				pending={pending}
				instead={query.isError ? "failed" : empty ? "empty" : undefined}
			>
				<span className="ml-auto flex items-center gap-1">
					{/* Principle 9: where the since view would be, until it is built. */}
					<LabeledIcon
						icon={HistoryIcon}
						label="No since view yet"
						className="text-faint"
					/>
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
			{query.isError ? (
				<ErrorMessage error={query.error} />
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
