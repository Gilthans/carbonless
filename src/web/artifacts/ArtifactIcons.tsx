import {
	AlertIcon,
	CloudOfflineIcon,
	DashIcon,
	PersonIcon,
	QuestionIcon,
	SparkleFillIcon,
} from "@primer/octicons-react";
import type {
	ArtifactFileView,
	ArtifactShown,
	ArtifactVersion,
} from "../../shared/artifacts";
import { type Unit, unitWord } from "../files/unit";
import { LabeledIcon } from "../overview/parts";

/**
 * What a review artifact adds to Files changed's file header (CAR-438):
 * small icons, each named in its tooltip, for only what the file view
 * can't say (the owner, 2026-12-09: "an icon saying who uploaded it; if
 * it's outdated, an icon for that, saying which patchset/commit this was
 * created on"): who attached it, a side carried from an earlier commit,
 * a version not shared, an unreadable file, a side unchanged since the
 * since view's patch set. Comparing other versions is the patch set
 * graph's. Every text from an attacher renders as text.
 */

const short = (oid: string) => oid.slice(0, 7);

/** A version's attacher by name: the reviewer or their agent. */
function attacherName(v: ArtifactVersion): string {
	if (v.attacher !== "ai") return v.reviewer;
	return `${v.reviewer}'s agent${v.agent ? ` (${v.agent})` : ""}`;
}

/** Who attached `version`: an icon, named in its tooltip. */
function Attacher({ version }: { version: ArtifactVersion }) {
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

/** "Possibly outdated: the head's version was attached on PS 2 (abc1234)". */
function outdatedLabel(
	side: "base" | "head",
	outdated: NonNullable<ArtifactShown["outdated"]>,
): string {
	const on =
		outdated.patchset === null
			? short(outdated.fromCommit)
			: `PS ${outdated.patchset} (${short(outdated.fromCommit)})`;
	return `Possibly outdated: the ${side}'s version was attached on ${on}, not on this commit`;
}

/** A review artifact's icons in its file header (FileDiff's `extra`). */
export function ArtifactIcons(props: { file: ArtifactFileView }) {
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
				<Attacher key={attacherName(v)} version={v} />
			))}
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
			{sides.some(({ version }) => !version.shared) && (
				<LabeledIcon
					icon={CloudOfflineIcon}
					label="Not shared"
					className="text-faint"
				/>
			)}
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
