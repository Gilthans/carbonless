import { PaperclipIcon, QuestionIcon } from "@primer/octicons-react";
import { useQuery } from "@tanstack/react-query";
import {
	type ArtifactFileView,
	type ArtifactsResponse,
	inconclusiveOf,
} from "../../shared/artifacts";
import { reviewProgress } from "../../shared/progress";
import type { FileView, ReviewView } from "../../shared/types";
import { artifactsQuery } from "../api";
import type { Comparison } from "../files/comparison";
import { FilesPage, type PageSource } from "../files/FilesPage";
import { foldsKey } from "../files/folderFold";
import { ReviewSourceProvider } from "../files/source";
import { type Unit, unitWord } from "../files/unit";
import { usePendingStates } from "../files/useSetStates";
import { LabeledIcon } from "../overview/parts";
import { ArtifactBody, ArtifactHeader } from "./ArtifactHeader";
import { ARTIFACTS_SOURCE } from "./artifactsSync";
import {
	type ArtifactsComparison,
	TARGET_FIXED,
	useArtifactsComparison,
} from "./since";
import { UploadButton } from "./UploadButton";

/**
 * The Review Artifacts tab (CAR-438): Files changed's page, tree, diffs
 * and renderers over the files attached to the review's commits (owner,
 * 2026-12-07: "almost identical to the Files Changed view"), with their
 * own marks and progress (artifact lines only, never the Files numbers),
 * and no threads (source.tsx). Versions on commits the review never saw
 * list under "Other commits/<commit>/". Files' patch set graph picks the
 * comparison base (since.ts): on an earlier patch set, the since view.
 * What only an artifact has (its versions, attacher, "Possibly outdated",
 * the picker) sits in each file's header (ArtifactHeader).
 */

/** Files with something to read: the ones its progress counts. */
const countedOf = (files: readonly FileView[]): FileView[] =>
	files.filter((f) => f.clusters.length > 0);

/** The since view's patch set of the tab's comparison (since.ts). */
const sinceOf = (comparison: Comparison) =>
	(comparison as ArtifactsComparison).since;

const asArtifacts = (view: ReviewView) => view as unknown as ArtifactsResponse;
const asFile = (file: FileView) => file as ArtifactFileView;

/** Carried marks (owner, 2026-12-07): counted apart, yellow, in the unit. */
function InconclusiveCount(props: { view: ArtifactsResponse; unit: Unit }) {
	const { unit } = props;
	const n = props.view.inconclusive[unit];
	if (n === 0) return null;
	return (
		<LabeledIcon
			icon={QuestionIcon}
			label={`Inconclusive review: ${n} ${unitWord(unit, n)}`}
			text={String(n)}
			className="gap-1 text-sm text-warn tabular-nums"
		/>
	);
}

/** The answers as the server sent them (no pending mark on them). */
const served = new WeakSet<object>();

const ARTIFACTS_PAGE: PageSource = {
	label: "Review artifacts",
	sheetLabel: "Artifacts",
	useComparison: useArtifactsComparison,
	useView(comparison) {
		// Asked once the session says which view (the since view by default
		// after a second patch set, as Files): pending, never empty, until then.
		const review = useQuery({
			...artifactsQuery(sinceOf(comparison)),
			enabled: comparison.viewing !== null,
		});
		const pending = usePendingStates();
		if (review.data) served.add(review.data);
		return {
			review: review as unknown as ReturnType<PageSource["useView"]>["review"],
			raw: review.data as ReviewView | undefined,
			pending,
		};
	},
	shown(view) {
		// As served: the server's own counts.
		if (served.has(view)) return view;
		// The pending marks' progress, counted as the server counts it.
		const counted = countedOf(view.files);
		return {
			...view,
			progress: reviewProgress(counted),
			inconclusive: inconclusiveOf(counted),
		} as ReviewView;
	},
	counted: countedOf,
	targetFixed: TARGET_FIXED,
	viewKey: (comparison) => `artifacts:${sinceOf(comparison) ?? "full"}`,
	readOnly: (view) => !asArtifacts(view).writable,
	fileReadOnly: (file) => asFile(file).artifact.unreadable,
	fileExtra: (file) => <ArtifactHeader file={asFile(file)} />,
	fileBody: (file, _view, shown) => (
		<ArtifactBody file={asFile(file)} shown={shown} />
	),
	loadingLabel: "Loading artifacts",
	barExtras: (view, unit) => (
		<>
			{view && <InconclusiveCount view={asArtifacts(view)} unit={unit} />}
			{/* A slot kept while loading: the button never shifts the bar. */}
			<span className="ml-auto flex min-h-10 min-w-10 items-center gap-1">
				{view && asArtifacts(view).writable && <UploadButton />}
			</span>
		</>
	),
	// Nothing to read (a since view where nothing changed): never a 100%
	// made of nothing.
	instead: (view) =>
		view.files.length === 0 || view.progress.clusters.total === 0
			? "empty"
			: undefined,
	empty: (
		<div className="flex flex-col items-center gap-2 py-10 text-sm text-muted">
			<PaperclipIcon size={24} aria-hidden />
			<p>No artifacts yet</p>
		</div>
	),
	staleMessage: "The artifacts changed: reloaded",
	foldKey: (pr) => `${foldsKey(pr)}:artifacts`,
};

export function ArtifactsPage() {
	return (
		<ReviewSourceProvider value={ARTIFACTS_SOURCE}>
			<div data-testid="artifacts-page">
				<FilesPage source={ARTIFACTS_PAGE} />
			</div>
		</ReviewSourceProvider>
	);
}
