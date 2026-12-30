import {
	AlertIcon,
	DashIcon,
	PersonIcon,
	QuestionIcon,
	SparkleFillIcon,
	TrashIcon,
} from "@primer/octicons-react";
import type {
	ArtifactFileView,
	ArtifactShown,
	ArtifactSync,
	ArtifactVersion,
} from "../../shared/artifacts";
import { type Unit, unitWord } from "../files/unit";
import { LabeledIcon } from "../overview/parts";
import { GithubMark } from "./GithubStatus";
import { SyncToggle } from "./SyncToggle";

/**
 * What a review artifact adds to Files changed's file header (CAR-438):
 * small icons, each named in its tooltip, for only what the file view
 * can't say (the owner, 2026-12-09: "an icon saying who uploaded it; if
 * it's outdated, an icon for that, saying which patchset/commit this was
 * created on"): who attached it, a side carried from an earlier commit,
 * its sync with GitHub (a toggle, CAR-613), an unreadable file, a side unchanged since the
 * since view's patch set. Comparing other versions is the patch set
 * graph's. Every text from an attacher renders as text.
 */

const short = (oid: string) => oid.slice(0, 7);

/** A version's attacher by name: the reviewer or their agent. */
function attacherName(v: ArtifactVersion): string {
	if (v.origin) return `github:${v.origin.creator}:${v.origin.version}`;
	if (v.attacher !== "ai") return v.reviewer;
	return `${v.reviewer}'s agent${v.agent ? ` (${v.agent})` : ""}`;
}

/** The mark of a version imported from GitHub: its creator and version, a link to the PR's artifacts. */
function originLabel(origin: NonNullable<ArtifactVersion["origin"]>): string {
	const by = origin.actor === origin.creator ? "" : ` (by ${origin.actor})`;
	return `From GitHub: ${origin.creator}, version ${origin.version}${by}`;
}

/** Who attached `version`: an icon, named in its tooltip. */
function Attacher({
	version,
	githubUrl,
}: {
	version: ArtifactVersion;
	githubUrl: string | null;
}) {
	if (version.origin) {
		return (
			<span data-testid="artifact-from-github" className="inline-flex">
				<GithubMark
					label={originLabel(version.origin)}
					url={
						githubUrl
							? `${githubUrl.replace(/\/+$/, "")}/artifacts/${version.origin.number}`
							: null
					}
				/>
			</span>
		);
	}
	const label = `Attached by ${attacherName(version)}`;
	return version.attacher === "ai" ? (
		<LabeledIcon
			icon={SparkleFillIcon}
			label={label}
			className="text-agent-ink"
		/>
	) : (
		<LabeledIcon icon={PersonIcon} label={label} className="text-muted" />
	);
}

/** The versions the file shows, with the side each is on and its carry. */
function shownSides(file: ArtifactFileView): {
	side: "base" | "head";
	version: ArtifactVersion;
	outdated: ArtifactShown["outdated"];
}[] {
	const { artifact } = file;
	const { row, since } = artifact;
	const out: ReturnType<typeof shownSides> = [];
	const add = (
		version: ArtifactVersion | null,
		outdated: ArtifactShown["outdated"] | undefined,
	) => {
		if (version) {
			out.push({ side: version.side, version, outdated: outdated ?? null });
		}
	};
	if (since) {
		// Its two ends are one side's then and now: the carry that matters is now's.
		add(artifact.after ?? artifact.before, (since.new ?? since.old)?.outdated);
	} else if (row) {
		add(artifact.before, row.before?.outdated);
		add(artifact.after, row.after?.outdated);
	} else {
		add(artifact.after, null);
	}
	return out;
}

/**
 * Where and how long ago a carried version was attached (the owner,
 * 2026-12-14: "Attached on XXXX (before PS Z), Y commits ago"): its
 * commit; the patch set that commit was the head of, or, for one no
 * patch set had, the patch set that came after it; and how many commits
 * back it is (nothing when that is unknown, as after a rebase).
 */
function attachedOn(outdated: NonNullable<ArtifactShown["outdated"]>): string {
	const where =
		outdated.patchset !== null
			? ` (PS ${outdated.patchset})`
			: outdated.beforePatchset !== undefined
				? ` (before PS ${outdated.beforePatchset})`
				: "";
	const ago =
		outdated.commitsAgo === undefined
			? ""
			: `, ${outdated.commitsAgo} ${outdated.commitsAgo === 1 ? "commit" : "commits"} ago`;
	return `Attached on ${short(outdated.fromCommit)}${where}${ago}`;
}

/** "Possibly outdated: the head's version. Attached on abc1234 (PS 2), 3 commits ago". */
function outdatedLabel(
	side: "base" | "head",
	outdated: NonNullable<ArtifactShown["outdated"]>,
): string {
	return `Possibly outdated: the ${side}'s version. ${attachedOn(outdated)}`;
}

/**
 * The outdated warnings inside the diff (the owner, 2026-12-10: "the
 * outdated icon should appear inside the diff as well as outside ... in
 * side-by-side mode, above the outdated part"): one strip above the diff,
 * a warning over each carried side. Side by side (wide) the base's is over
 * the left half and the head's over the right (both: two warnings); inline
 * or narrow they stack, each naming its side. Nothing when no side is
 * carried. The header keeps its icon too.
 */
export function ArtifactOutdatedNotes(props: {
	file: ArtifactFileView;
	/** The diff shows its two sides next to each other. */
	sideBySide: boolean;
}) {
	const { artifact } = props.file;
	const { row, since } = artifact;
	// Left (the base's, the compared patch set's) and right (the head's).
	const slots: {
		slot: "left" | "right";
		side: "base" | "head";
		outdated: NonNullable<ArtifactShown["outdated"]>;
	}[] = [];
	if (since) {
		// Its two ends are one side's then and now: the carry that matters is now's.
		const now = since.new ?? since.old;
		const version = artifact.after ?? artifact.before;
		if (now?.outdated && version) {
			slots.push({
				slot: "right",
				side: version.side,
				outdated: now.outdated,
			});
		}
	} else if (row) {
		if (row.before?.outdated) {
			slots.push({
				slot: "left",
				side: "base",
				outdated: row.before.outdated,
			});
		}
		if (row.after?.outdated) {
			slots.push({
				slot: "right",
				side: "head",
				outdated: row.after.outdated,
			});
		}
	}
	if (slots.length === 0) return null;
	const place = (slot: "left" | "right") => slots.find((x) => x.slot === slot);
	const note = (x: (typeof slots)[number]) => (
		<p
			key={x.slot}
			data-testid="artifact-outdated-note"
			data-side={x.side}
			data-slot={x.slot}
			className="flex min-w-0 items-center gap-2 rounded-md border border-warn/30 bg-warn/10 px-2 py-1 text-xs text-ink"
		>
			<LabeledIcon
				icon={AlertIcon}
				label="Possibly outdated"
				className="text-warn"
			/>
			<span className="min-w-0">
				<span className="font-semibold uppercase">{x.side}</span> ·{" "}
				{attachedOn(x.outdated)}
			</span>
		</p>
	);
	return (
		<div
			data-testid="artifact-outdated-notes"
			className={`grid gap-2 border-b border-line bg-canvas p-2 ${
				props.sideBySide ? "md:grid-cols-2" : ""
			}`}
		>
			{props.sideBySide ? (
				<>
					{/* Over its own half (an empty cell keeps the other where it is). */}
					<div className="min-w-0 empty:hidden md:empty:block">
						{(() => {
							const x = place("left");
							return x ? note(x) : null;
						})()}
					</div>
					<div className="min-w-0 empty:hidden md:empty:block">
						{(() => {
							const x = place("right");
							return x ? note(x) : null;
						})()}
					</div>
				</>
			) : (
				slots.map(note)
			)}
		</div>
	);
}

/** A review artifact's icons in its file header (FileDiff's `extra`). */
export function ArtifactIcons(props: {
	file: ArtifactFileView;
	/** The PR's page on GitHub (ArtifactsResponse.github.url): the artifact's is under it. */
	githubUrl?: string | null;
	/** This path's sync with GitHub (ArtifactsResponse.sync); none: not the viewer's. */
	sync?: ArtifactSync;
	/** ArtifactsResponse.writable: false as of a cutoff or as someone else. */
	writable?: boolean;
}) {
	const { file } = props;
	const { artifact } = file;
	const { since } = artifact;
	const sides = shownSides(file);
	const attachers = [
		...new Map(
			sides.map(({ version }) => [attacherName(version), version]),
		).values(),
	];
	return (
		<span
			data-testid="artifact-icons"
			className="inline-flex items-center gap-2"
		>
			{attachers.map((v) => (
				<Attacher
					key={attacherName(v)}
					version={v}
					githubUrl={props.githubUrl ?? null}
				/>
			))}
			{sides.some(({ version }) => version.origin?.removed) && (
				<span data-testid="artifact-removed-on-github" className="inline-flex">
					<LabeledIcon
						icon={TrashIcon}
						label="Removed on GitHub"
						className="text-warn"
					/>
				</span>
			)}
			{sides.some(({ version }) => version.origin?.replaced) && (
				<span data-testid="artifact-replaced-on-github" className="inline-flex">
					<LabeledIcon
						icon={AlertIcon}
						label="Now text on GitHub"
						className="text-warn"
					/>
				</span>
			)}
			{sides.map(
				({ side, outdated }) =>
					outdated && (
						<span
							key={side}
							data-testid="artifact-outdated"
							data-side={side}
							className="inline-flex"
						>
							<LabeledIcon
								icon={AlertIcon}
								label={outdatedLabel(side, outdated)}
								className="text-warn"
							/>
						</span>
					),
			)}
			{/* The sync toggle's slot (CAR-613): one fixed box, whatever it shows. */}
			<SyncToggle
				sync={props.sync}
				imported={sides.some(({ version }) => version.origin !== undefined)}
				writable={props.writable ?? true}
			/>
			{since?.unchanged && (
				<LabeledIcon
					icon={DashIcon}
					label={`Unchanged since PS ${since.from}`}
					className="text-faint"
				/>
			)}
			{artifact.unreadable && (
				<LabeledIcon
					icon={AlertIcon}
					label="Unreadable: can't be marked"
					className="text-bad"
				/>
			)}
		</span>
	);
}

/**
 * Carried marks on artifacts in the progress bar (the owner, 2026-12-07):
 * counted unreviewed there, and how many apart, yellow, in the unit.
 */
export function InconclusiveCount(props: { count: number; unit: Unit }) {
	const { count, unit } = props;
	if (count === 0) return null;
	return (
		<span data-testid="inconclusive-count" className="inline-flex">
			<LabeledIcon
				icon={QuestionIcon}
				label={`Inconclusive review: ${count} ${unitWord(unit, count)}`}
				text={String(count)}
				className="gap-1 text-sm text-warn tabular-nums"
			/>
		</span>
	);
}
