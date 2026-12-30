import {
	AlertIcon,
	ArrowLeftIcon,
	CheckCircleIcon,
	ChevronDownIcon,
	CircleSlashIcon,
	DownloadIcon,
	GitCommitIcon,
	PackageIcon,
	SyncIcon,
	ZapIcon,
} from "@primer/octicons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useCanGoBack, useRouter } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import type { ReleaseNote } from "../../shared/releaseNotes";
import type {
	AutoInstallRequest,
	ChannelRequest,
	ChecksOff,
	UpdateInfo,
} from "../../shared/update";
import {
	compareUrl,
	type NotesSection,
	type OwnNotes,
	RELEASES_URL,
} from "../../shared/whatsNew";
import { fetchJson } from "../api";
import { Logo } from "../brand/Brand";
import { SkullGlyph } from "../brand/Calavera";
import { checkingTrigger, useOfferCheck } from "../offerCheck";
import { RelativeTime } from "../RelativeTime";
import { SkeletonBar, Spinner, SpinnerIcon } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { ByHandWhy } from "../UpdateByHand";
import {
	Command,
	fetchUpdate,
	UPDATE_KEY,
	useUpdateFlow,
} from "../UpdateToast";
import {
	Dropped,
	MoreToggle,
	NoteRow,
	Uncovered,
	VersionHead,
	VersionLink,
} from "../WhatsNew";
import { ExtensionSection } from "./ExtensionSection";
import { OneTapQuestionsSection } from "./OneTapQuestionsSection";
import { OverviewSection } from "./OverviewSection";
import { BUTTON, Row, Section } from "./parts";

/** Why crb never checks, in a few words. */
const OFF_REASON: Record<ChecksOff, string> = {
	"local-build": "local build",
	env: "CRB_NO_UPDATE_CHECK",
	config: "updates.check off",
	unavailable: "not on this server",
};

type Channel = UpdateInfo["channel"];
const CHANNELS: readonly Channel[] = ["latest", "rc"];
/** What each channel brings, for its tooltip. */
const CHANNEL_TIP: Record<Channel, string> = {
	latest: "Follow releases",
	rc: "Follow release candidates (and newer releases)",
};

/**
 * The channel crb follows, as a switch (CAR-376): `latest` / `rc`.
 * Choosing one saves it (config.json) and checks it at once; `pending` is
 * the one being switched to, its spinner over it in place. Off (`off`)
 * while checks are off (the row says why) or an update is under way.
 */
function ChannelSwitch(props: {
	channel: Channel;
	pending: Channel | null;
	off: boolean;
	choose: (channel: Channel) => void;
}) {
	const shown = props.pending ?? props.channel;
	return (
		<fieldset
			aria-label="Update channel"
			aria-busy={props.pending ? true : undefined}
			data-testid="channel-switch"
			className="m-0 inline-flex min-w-0 shrink-0 rounded-md border border-line-strong p-0"
		>
			{CHANNELS.map((c) => {
				const on = c === shown;
				return (
					<span key={c} className="relative flex">
						<Tooltip content={CHANNEL_TIP[c]} describe={false}>
							{(trigger) => (
								<button
									type="button"
									{...trigger}
									// Its name while the spinner hides its text.
									aria-label={c}
									aria-pressed={on}
									disabled={props.off || props.pending !== null}
									onClick={() => {
										if (c !== props.channel) props.choose(c);
									}}
									className={`inline-flex h-10 min-w-10 items-center justify-center rounded-md px-3 font-mono text-sm focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-default ${
										on
											? "bg-overlay font-semibold text-ink"
											: "text-muted hover:bg-overlay disabled:hover:bg-transparent"
									} ${props.off ? "opacity-60" : ""}`}
								>
									<span className={props.pending === c ? "invisible" : ""}>
										{c}
									</span>
								</button>
							)}
						</Tooltip>
						{props.pending === c && (
							<span className="pointer-events-none absolute inset-0 flex items-center justify-center">
								<Spinner label={`Switching to ${c}`} />
							</span>
						)}
					</span>
				);
			})}
		</fieldset>
	);
}

/**
 * Auto-install (CAR-423): a switch, off by default. Choosing saves it
 * (config.json) and crb follows at once; `pending` (the value being
 * saved) shows a spinner over the switch, in place. Off, with why beside
 * it, where one-click Update isn't possible (checks off, updates by hand).
 */
function AutoInstallSwitch(props: {
	on: boolean;
	pending: boolean | null;
	why: string | null;
	busy: boolean;
	/** What an auto-install on its way waits for (UpdateInfo.autoWaiting). */
	waiting: UpdateInfo["autoWaiting"];
	/** The version on offer (named when auto-install tried it already). */
	available: string | null;
	choose: (on: boolean) => void;
}) {
	const shown = props.pending ?? props.on;
	const off = props.why !== null || props.busy || props.pending !== null;
	return (
		<>
			<span className="relative flex">
				<Tooltip
					content={
						props.why
							? `Auto-install off: ${props.why}`
							: "Install new versions by itself when idle"
					}
					describe={false}
				>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							role="switch"
							aria-checked={shown}
							aria-label="Auto-install"
							aria-disabled={off || undefined}
							aria-busy={props.pending !== null || undefined}
							data-testid="auto-install"
							onClick={() => {
								if (!off) props.choose(!props.on);
							}}
							className={`flex min-h-10 min-w-10 items-center justify-center rounded-md px-2 text-sm text-ink hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent ${
								off ? "cursor-default opacity-60 hover:bg-transparent" : ""
							}`}
						>
							<span
								aria-hidden
								className={`relative h-5 w-9 shrink-0 rounded-full border transition-colors motion-reduce:transition-none ${props.pending !== null ? "invisible" : ""} ${
									shown
										? "border-accent bg-accent"
										: "border-line-strong bg-pressed"
								}`}
							>
								<span
									className={`absolute top-0.5 h-3.5 w-3.5 rounded-full transition-[left] motion-reduce:transition-none ${
										shown ? "left-[1.125rem] bg-canvas" : "left-0.5 bg-muted"
									}`}
								/>
							</span>
						</button>
					)}
				</Tooltip>
				{props.pending !== null && (
					<span className="pointer-events-none absolute inset-0 flex items-center justify-center">
						<Spinner label="Saving Auto-install" />
					</span>
				)}
			</span>
			{props.why && (
				<span data-testid="auto-install-why" className="text-muted">
					· {props.why}
				</span>
			)}
			{!props.why &&
				props.on &&
				(props.waiting === "unsent" || props.waiting === "busy") && (
					<span data-testid="auto-install-waiting" className="text-warn">
						· waits: {props.waiting === "unsent" ? "unsent text" : "crb busy"}
					</span>
				)}
			{/* Why a version never comes by itself: it failed before. */}
			{!props.why &&
				props.on &&
				props.waiting === "tried" &&
				props.available && (
					<span data-testid="auto-install-tried" className="text-muted">
						· <span className="font-mono">v{props.available}</span> failed, not
						retried
					</span>
				)}
		</>
	);
}

/**
 * The result of the last check: a newer version (whatever happened since:
 * a failed check keeps what an earlier one found), a failure, or up to
 * date. While an update is under way, no failure: Check is off then.
 */
function CheckResult(props: {
	info: UpdateInfo;
	checking: boolean;
	updating: boolean;
	failed: string | null;
	retry: () => void;
}) {
	const { info, updating } = props;
	const flow = useUpdateFlow();
	// Pointing at the offer's buttons checks once more (CAR-422).
	const offer = useOfferCheck();
	if (props.checking) {
		return (
			<Row icon={<SpinnerIcon />} label="Checking" testId="update-result">
				<span className="text-muted">Checking…</span>
			</Row>
		);
	}
	const version = info.available;
	const failure = updating ? null : (props.failed ?? info.checkError);
	if (!version && !failure && !info.lastChecked) return null;
	return (
		<div
			data-testid="update-result"
			data-state={version ? "available" : failure ? "failed" : "current"}
			aria-busy={(version && offer.checking) || undefined}
		>
			{version && (
				<Row
					icon={
						// Checking for a newer one: the spinner in the icon's place.
						offer.checking ? (
							<SpinnerIcon className="text-accent" />
						) : (
							<DownloadIcon className="text-accent" />
						)
					}
					label="Update available"
				>
					<span className="font-mono font-semibold">v{version}</span>
					<span className="text-muted">available</span>
					{flow && (
						<Tooltip content={`What's new in v${version}`} describe={false}>
							{(trigger) => (
								<button
									type="button"
									{...checkingTrigger(trigger, offer.check)}
									onClick={flow.whatsNew}
									className={`${BUTTON} ml-auto`}
								>
									What's new
								</button>
							)}
						</Tooltip>
					)}
					{info.oneClick &&
						flow &&
						(updating ? (
							<Spinner label={`Updating to v${version}`}>Updating…</Spinner>
						) : (
							<Tooltip
								content={`Install v${version} and restart crb`}
								describe={false}
							>
								{(trigger) => (
									<button
										type="button"
										{...checkingTrigger(trigger, offer.check)}
										onClick={() => void flow.update(version)}
										className={BUTTON}
									>
										Update
									</button>
								)}
							</Tooltip>
						))}
				</Row>
			)}
			{version && !info.oneClick && info.command && (
				<div className="pl-6">
					<Command command={info.command} />
				</div>
			)}
			{failure && (
				<Row icon={<AlertIcon className="text-bad" />} label="Check failed">
					<span data-testid="check-failed" className="min-w-0 text-bad">
						Check failed: {failure}
					</span>
					<button type="button" onClick={props.retry} className={BUTTON}>
						Retry
					</button>
				</Row>
			)}
			{!version && !failure && (
				<Row icon={<CheckCircleIcon className="text-ok" />} label="Up to date">
					<span>Up to date</span>
					{/* No downgrade (CAR-376): the channel's version is older. */}
					{info.channelOlder && (
						<span data-testid="channel-older" className="text-muted">
							· {info.channel}{" "}
							<span className="font-mono">v{info.channelOlder}</span> is older
						</span>
					)}
				</Row>
			)}
		</div>
	);
}

/** The running build's own notes (its package's file, no network). */
const ownNotesQuery = {
	queryKey: ["release-notes"],
	queryFn: () => fetchJson<OwnNotes>("/api/release-notes"),
	retry: false,
	staleTime: Number.POSITIVE_INFINITY,
	refetchOnWindowFocus: false,
} as const;

/** How many of a version's notes show before its Show more. */
const NOTES_FOLDED = 3;
/** How many earlier releases Show more opens, and Show more versions adds. */
const OLDER_STEP = 5;

/** Notes that show more once unfolded: past NOTES_FOLDED (each note's details open on its own). */
const foldable = (notes: ReleaseNote[]) => notes.length > NOTES_FOLDED;

/**
 * An earlier release under the running version's notes: its version and
 * day, its first notes folded, its own Show more for all of them.
 */
function OlderVersion(props: { section: NotesSection }) {
	const { section } = props;
	const [open, setOpen] = useState(false);
	const notes = open ? section.notes : section.notes.slice(0, NOTES_FOLDED);
	return (
		<section
			data-testid="notes-version"
			data-version={section.version}
			className="border-t border-line pt-1"
		>
			<VersionHead section={section} linkVersion />
			{notes.length > 0 ? (
				<ul className="m-0 list-none p-0">
					{notes.map((n) => (
						<NoteRow key={`${n.id}:${n.text}`} note={n} />
					))}
				</ul>
			) : (
				<p className="flex min-h-10 items-center gap-1.5 text-muted">
					<SkullGlyph />
					No user-facing changes
				</p>
			)}
			{foldable(section.notes) && (
				<MoreToggle open={open} onToggle={() => setOpen((o) => !o)} />
			)}
		</section>
	);
}

/**
 * The running version's notes, under Version (from its own package, no
 * network): the first NOTES_FOLDED, each its summary with its details on
 * expand; Show more expands in place to every note and the earlier releases. A
 * build without notes (a local build) shows nothing here.
 */
function RunningNotes() {
	const [open, setOpen] = useState(false);
	// How many earlier releases show once open: OLDER_STEP more per press.
	const [shown, setShown] = useState(OLDER_STEP);
	const own = useQuery(ownNotesQuery);
	const box = "pl-6";
	if (own.isPending) {
		return (
			<div
				data-testid="running-notes"
				aria-busy
				className={`${box} space-y-2 py-1`}
			>
				<Spinner label="Loading the release notes" className="sr-only" />
				<SkeletonBar className="w-64 max-w-full" />
				<SkeletonBar className="w-52 max-w-full" />
			</div>
		);
	}
	if (own.isError) {
		return (
			<p
				data-testid="running-notes"
				role="alert"
				className={`${box} flex min-h-10 items-center gap-2 text-warn`}
			>
				<AlertIcon size={16} aria-hidden className="shrink-0" />
				Notes didn't load: {own.error.message}
			</p>
		);
	}
	const data = own.data;
	if (!data.file || !data.running) return null;
	const running = data.running;
	const notes = open ? running.notes : running.notes.slice(0, NOTES_FOLDED);
	const more = foldable(running.notes) || data.earlier.length > 0;
	return (
		<div data-testid="running-notes" className={`${box} min-w-0`}>
			<Dropped count={data.dropped} />
			{notes.length > 0 ? (
				<ul className="m-0 list-none p-0">
					{notes.map((n) => (
						<NoteRow key={`${n.id}:${n.text}`} note={n} />
					))}
				</ul>
			) : (
				running.uncovered.length === 0 && (
					<p className="flex min-h-10 items-center gap-1.5 text-muted">
						<SkullGlyph />
						No user-facing changes
					</p>
				)
			)}
			{/* Folded too: changes without notes are never left out. */}
			<Uncovered
				count={running.uncovered.length}
				href={
					data.earlier[0]
						? compareUrl(data.earlier[0].version, data.current)
						: RELEASES_URL
				}
			/>
			{open && (
				<>
					{data.earlier.slice(0, shown).map((s) => (
						<OlderVersion key={s.version} section={s} />
					))}
				</>
			)}
			{/* One wrapping row: the two never overlap, at any width. */}
			{(more || (open && data.earlier.length > shown)) && (
				<div className="flex flex-wrap items-center gap-x-4 gap-y-1">
					{open && data.earlier.length > shown && (
						<button
							type="button"
							data-testid="more-versions"
							onClick={() => setShown((n) => n + OLDER_STEP)}
							className="inline-flex min-h-10 items-center gap-1 rounded-md text-sm font-semibold text-link hover:underline focus-visible:outline-2 focus-visible:outline-accent"
						>
							<ChevronDownIcon size={16} aria-hidden />
							Show more versions
						</button>
					)}
					{more && (
						<MoreToggle
							testId="running-notes-toggle"
							open={open}
							onToggle={() => {
								setOpen((o) => !o);
								setShown(OLDER_STEP);
							}}
						/>
					)}
				</div>
			)}
		</div>
	);
}

/** The running crb: its version (linking its release), its channel, and updates. */
function VersionSection() {
	const client = useQueryClient();
	const flow = useUpdateFlow();
	// When the last manual check failed: its failure shows until fresher
	// info arrives (the toast's poll, another tab's check).
	const [failedAt, setFailedAt] = useState(0);
	const info = useQuery({
		queryKey: UPDATE_KEY,
		queryFn: fetchUpdate,
		retry: false,
		refetchOnWindowFocus: false,
	});
	const own = useQuery(ownNotesQuery);
	const check = useMutation({
		mutationFn: () =>
			fetchJson<UpdateInfo>("/api/update/check", {
				method: "POST",
				cache: "no-store",
			}),
		onSuccess: (answer) => client.setQueryData(UPDATE_KEY, answer),
		onError: () => setFailedAt(Date.now()),
	});
	// The channel switch: saved, then checked on the new channel; its
	// answer the fresh info. A failure shows until fresher info arrives
	// (a check, the toast's poll, another tab's switch): the info it
	// failed on, by when that was read.
	const [switchFailedOn, setSwitchFailedOn] = useState(-1);
	const channel = useMutation({
		mutationFn: (to: Channel) =>
			fetchJson<UpdateInfo>("/api/update/channel", {
				method: "POST",
				cache: "no-store",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ channel: to } satisfies ChannelRequest),
			}),
		onSuccess: (answer) => client.setQueryData(UPDATE_KEY, answer),
		onError: () =>
			setSwitchFailedOn(client.getQueryState(UPDATE_KEY)?.dataUpdatedAt ?? 0),
	});
	// Auto-install: saved, then followed; a failure shows until fresher
	// info arrives (as the channel switch's).
	const [autoFailedOn, setAutoFailedOn] = useState(-1);
	const auto = useMutation({
		mutationFn: (on: boolean) =>
			fetchJson<UpdateInfo>("/api/update/auto", {
				method: "POST",
				cache: "no-store",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ on } satisfies AutoInstallRequest),
			}),
		onSuccess: (answer) => client.setQueryData(UPDATE_KEY, answer),
		onError: () =>
			setAutoFailedOn(client.getQueryState(UPDATE_KEY)?.dataUpdatedAt ?? 0),
	});
	const data = info.data;
	if (!data) {
		return (
			<Section title="Version" busy={info.isPending}>
				{info.isError ? (
					<p role="alert" className="py-2 text-bad">
						{info.error.message}
					</p>
				) : (
					<>
						<Spinner label="Loading the version" className="min-h-10" />
						<SkeletonBar className="w-40" />
						<SkeletonBar className="w-56" />
					</>
				)}
			</Section>
		);
	}
	const updating = flow?.phase.kind === "updating" || data.state !== "idle";
	const failed =
		check.isError && info.dataUpdatedAt <= failedAt
			? check.error.message
			: null;
	// A build npm served (or one with its notes: CI's) has a release on
	// GitHub; a local build has none: its version is plain text.
	const released =
		data.checksOff === null ||
		data.checksOff === "env" ||
		data.checksOff === "config" ||
		own.data?.file === true;
	const how = data.install ? `${data.install} global` : null;
	const switching = channel.isPending ? channel.variables : null;
	const checking = check.isPending || switching !== null;
	const autoWhy = data.checksOff
		? "updates off"
		: data.byHand
			? "updates by hand"
			: null;
	return (
		<Section title="Version" busy={checking || auto.isPending}>
			<Row icon={<GitCommitIcon />} label="Running" testId="version-current">
				{released ? (
					<VersionLink
						version={data.current}
						testId="version-link"
						className="font-semibold"
					/>
				) : (
					<span className="font-mono font-semibold">{data.current}</span>
				)}
			</Row>
			<RunningNotes />
			<Row icon={<PackageIcon />} label="Install" testId="version-install">
				<ChannelSwitch
					channel={data.channel}
					pending={switching}
					off={data.checksOff !== null || updating}
					choose={(to) => channel.mutate(to)}
				/>
				{data.checksOff ? (
					<span
						data-testid="updates-off"
						className="inline-flex items-center gap-1 text-muted"
					>
						<span aria-hidden>·</span>
						<CircleSlashIcon size={12} aria-hidden className="shrink-0" />
						updates off: {OFF_REASON[data.checksOff]}
					</span>
				) : (
					<>
						{how && <span className="text-muted">· {how}</span>}
						{/* Its own line, under the text (past the icon's w-4 and gap-2). */}
						{data.byHand && (
							<ByHandWhy
								info={data}
								prefix="No auto-update"
								className="basis-full pl-6 text-muted"
							/>
						)}
					</>
				)}
			</Row>
			{channel.isError &&
				info.dataUpdatedAt === switchFailedOn &&
				!data.checksOff && (
					<p
						role="alert"
						data-testid="channel-failed"
						className="flex min-h-10 items-center gap-2 pl-6 text-bad"
					>
						<AlertIcon size={16} aria-hidden className="shrink-0" />
						Not switched: {channel.error.message}
					</p>
				)}
			<Row icon={<ZapIcon />} label="Auto-install" testId="version-auto">
				<AutoInstallSwitch
					on={data.autoInstall}
					pending={auto.isPending ? auto.variables : null}
					why={autoWhy}
					busy={updating}
					waiting={data.autoWaiting}
					available={data.available}
					choose={(on) => auto.mutate(on)}
				/>
			</Row>
			{auto.isError && info.dataUpdatedAt === autoFailedOn && (
				<p
					role="alert"
					data-testid="auto-install-failed"
					className="flex min-h-10 items-center gap-2 pl-6 text-bad"
				>
					<AlertIcon size={16} aria-hidden className="shrink-0" />
					Not saved: {auto.error.message}
				</p>
			)}
			{!data.checksOff && (
				<>
					<Row icon={<SyncIcon />} label="Last check" testId="version-checked">
						<span className="text-muted">
							{data.lastChecked ? (
								<>
									checked <RelativeTime iso={data.lastChecked} />
								</>
							) : (
								"never checked"
							)}
						</span>
						<button
							type="button"
							onClick={() => check.mutate()}
							disabled={checking || updating}
							aria-busy={check.isPending || undefined}
							className={`${BUTTON} ml-auto`}
						>
							{check.isPending ? <SpinnerIcon /> : <SyncIcon aria-hidden />}
							Check for updates
						</button>
					</Row>
					<CheckResult
						info={data}
						checking={checking}
						updating={updating}
						failed={failed}
						retry={() => check.mutate()}
					/>
				</>
			)}
		</Section>
	);
}

/** Global settings (`/settings`): crb's own, not a review's. More sections go here. */
export function GlobalSettingsPage() {
	useEffect(() => {
		document.title = "Global settings · carbonless";
	}, []);
	// Back to the page it came from (a review's pen), when there is one.
	const router = useRouter();
	const canGoBack = useCanGoBack();
	return (
		<div className="min-h-screen font-sans text-ink">
			<header className="border-b border-line bg-surface header-glow">
				<div className="mx-auto flex max-w-3xl items-center gap-2 px-4 py-3 sm:gap-3 sm:px-6">
					{canGoBack && (
						<Tooltip content="Back" describe={false}>
							{(trigger) => (
								<button
									type="button"
									{...trigger}
									data-testid="settings-back"
									aria-label="Back"
									onClick={() => router.history.back()}
									className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-muted hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
								>
									<ArrowLeftIcon size={20} aria-hidden />
								</button>
							)}
						</Tooltip>
					)}
					<Tooltip content="Home" describe={false}>
						{(trigger) => (
							<Link
								{...trigger}
								to="/"
								aria-label="Home"
								className="shrink-0 rounded-full focus-visible:outline-2 focus-visible:outline-accent"
							>
								<Logo className="h-10 w-10" />
							</Link>
						)}
					</Tooltip>
					<h1 className="font-display text-xl font-bold tracking-tight sm:text-2xl">
						Global settings
					</h1>
				</div>
			</header>
			{/* Its end clears the toasts (--toast-clear): the last buttons scroll out from under them. */}
			<main className="mx-auto max-w-3xl space-y-4 px-4 pt-6 pb-[calc(1.5rem+var(--toast-clear,0px))] sm:px-6">
				<ExtensionSection />
				<VersionSection />
				<OneTapQuestionsSection />
				<OverviewSection />
			</main>
		</div>
	);
}
