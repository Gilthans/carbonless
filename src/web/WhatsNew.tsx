import {
	AlertIcon,
	ArrowUpIcon,
	ChevronDownIcon,
	LinkExternalIcon,
	PlusCircleIcon,
	PlusIcon,
	ToolsIcon,
	XIcon,
} from "@primer/octicons-react";
import {
	keepPreviousData,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import {
	type KeyboardEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import type { NoteKind, ReleaseNote } from "../shared/releaseNotes";
import { releaseUrl, type UpdateInfo } from "../shared/update";
import {
	compareUrl,
	type NotesSection,
	noteParts,
	prUrl,
	RELEASES_URL,
	splitNote,
	type UpdateNotes,
} from "../shared/whatsNew";
import { fetchJson } from "./api";
import { SkullGlyph } from "./brand/Calavera";
import { FiligreeLabel, TITLE_FLOURISH } from "./brand/Filigree";
import { fetchUpdate, UPDATE_KEY, useOfferCheck } from "./offerCheck";
import { RelativeTime, useNow } from "./RelativeTime";
import { SkeletonBar, Spinner } from "./Spinner";
import { Tooltip, TooltipLayer } from "./Tooltip";
import { ByHandWhy, byHandWhy } from "./UpdateByHand";
import { Command } from "./UpdateCommand";
import { NOT_PHONE, useMedia } from "./useMedia";

/** The notes of the version on offer (`/api/update/notes`), by version. */
const notesKey = (version: string) => ["update", "notes", version] as const;
/** The notes up to the auto-installed version (`/api/update/installed-notes`). */
const installedKey = (version: string) =>
	["update", "installed-notes", version] as const;

const KIND: Record<NoteKind, { label: string; Icon: typeof PlusCircleIcon }> = {
	new: { label: "New", Icon: PlusCircleIcon },
	improved: { label: "Improved", Icon: ArrowUpIcon },
	fixed: { label: "Fixed", Icon: ToolsIcon },
};

const ICON_LINK =
	"flex size-10 shrink-0 items-center justify-center rounded-md text-faint hover:bg-pressed hover:text-ink focus-visible:outline-2 focus-visible:outline-accent";
const TEXT_BUTTON =
	"flex h-10 shrink-0 items-center gap-1 rounded-md px-3 text-sm font-semibold text-ink hover:bg-pressed focus-visible:outline-2 focus-visible:outline-accent";

/** A note's text: plain text and `code` spans, as React text (never HTML). */
function NoteText(props: { text: string }) {
	let at = 0;
	const parts = noteParts(props.text).map((part) => {
		const key = at;
		at += part.text.length + 1;
		return { ...part, key };
	});
	return (
		<>
			{parts.map((part) =>
				part.code ? (
					<code
						key={part.key}
						className="rounded bg-code px-1 font-mono text-[0.9em] text-code-ink"
					>
						{part.text}
					</code>
				) : (
					<span key={part.key}>{part.text}</span>
				),
			)}
		</>
	);
}

/** Show more / Show less, in place: a 40px toggle with a chevron that turns. */
export function MoreToggle(props: {
	open: boolean;
	onToggle: () => void;
	className?: string;
	testId?: string;
}) {
	return (
		<button
			type="button"
			data-testid={props.testId}
			aria-expanded={props.open}
			onClick={props.onToggle}
			className={`inline-flex min-h-10 shrink-0 items-center gap-1 rounded-md text-sm font-semibold text-link hover:underline focus-visible:outline-2 focus-visible:outline-accent ${props.className ?? ""}`}
		>
			{props.open ? "Show less" : "Show more"}
			<ChevronDownIcon
				size={16}
				aria-hidden
				className={`transition-transform motion-reduce:transition-none ${props.open ? "rotate-180" : ""}`}
			/>
		</button>
	);
}

/**
 * A note's details toggle: a 40px chevron, its name and tooltip "Details"
 * or "Hide details" (CAR-350: the summary shows, details on expand).
 */
function DetailsToggle(props: { open: boolean; onToggle: () => void }) {
	const label = props.open ? "Hide details" : "Details";
	return (
		<Tooltip content={label} describe={false}>
			{(trigger) => (
				<button
					{...trigger}
					type="button"
					data-testid="release-note-details"
					aria-label={label}
					aria-expanded={props.open}
					onClick={props.onToggle}
					className="-my-2.5 ml-1 inline-flex size-10 items-center justify-center rounded-md align-middle text-faint hover:bg-pressed hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
				>
					<ChevronDownIcon
						size={16}
						aria-hidden
						className={`transition-transform motion-reduce:transition-none ${props.open ? "rotate-180" : ""}`}
					/>
				</button>
			)}
		</Tooltip>
	);
}

/**
 * One note: its kind's icon (neutral: a kind is no review state), its
 * summary (the first sentence) with its details behind a chevron, and the
 * PRs that shipped it.
 */
export function NoteRow(props: { note: ReleaseNote }) {
	const { note } = props;
	const [open, setOpen] = useState(false);
	const { first, rest } = splitNote(note.text);
	const { label, Icon } = KIND[note.kind];
	return (
		<li
			data-testid="release-note"
			data-kind={note.kind}
			className="flex gap-2.5 py-0.5 pl-3"
		>
			<Tooltip content={label} describe={false}>
				{(trigger) => (
					<span
						{...trigger}
						role="img"
						aria-label={label}
						// Focusable so a tap or a key opens its name, as RelativeTime.
						// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
						tabIndex={0}
						className="-mx-3 flex size-10 shrink-0 items-center justify-center rounded-md text-muted focus-visible:outline-2 focus-visible:outline-accent"
					>
						<Icon size={16} aria-hidden />
					</span>
				)}
			</Tooltip>
			<div className="min-w-0 flex-1 py-2.5 [overflow-wrap:anywhere]">
				<span data-testid="release-note-text">
					<NoteText text={open ? note.text : first} />
				</span>
				{rest !== "" && (
					<DetailsToggle open={open} onToggle={() => setOpen((o) => !o)} />
				)}
			</div>
			{note.prs.length > 0 && (
				<span className="flex shrink-0 flex-wrap justify-end gap-x-1">
					{note.prs.map((pr) => {
						const href = prUrl(pr);
						return href ? (
							<a
								key={pr}
								href={href}
								target="_blank"
								rel="noreferrer"
								className="-mr-1 inline-flex min-h-10 min-w-10 items-center justify-end rounded-md px-1 text-xs text-faint underline hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
							>
								#{pr}
							</a>
						) : null;
					})}
				</span>
			)}
		</li>
	);
}

/** "N more changes, no notes yet": an RC's merged PRs without a note, linking the compare view. */
export function Uncovered(props: { count: number; href: string }) {
	if (props.count === 0) return null;
	return (
		<a
			data-testid="notes-uncovered"
			href={props.href}
			target="_blank"
			rel="noreferrer"
			className="flex min-h-10 items-center gap-2.5 text-sm text-muted underline hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
		>
			<PlusIcon size={16} aria-hidden className="shrink-0" />
			{props.count} more {props.count === 1 ? "change" : "changes"}, no notes
			yet
		</a>
	);
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * A release's date: a calendar day (`YYYY-MM-DD`), so short relative text
 * in days ("3 days ago", "yesterday", "today") and the day itself on hover
 * or focus ("2026 Nov 15"), never a clock time it doesn't have. A full
 * timestamp falls back to RelativeTime.
 */
function ReleaseDate(props: { date: string; className?: string }) {
	const now = useNow();
	const m = DAY.exec(props.date);
	if (!m) return <RelativeTime iso={props.date} className={props.className} />;
	const day = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
	const today = new Date(now);
	const todayUtc = Date.UTC(
		today.getFullYear(),
		today.getMonth(),
		today.getDate(),
	);
	// A day ahead of this clock (another zone, skew) is today.
	const days = Math.max(0, Math.round((todayUtc - day) / 86_400_000));
	const rel = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
	const text =
		days < 26
			? rel.format(-days, "day")
			: days < 335
				? rel.format(-Math.max(1, Math.round(days / 30.44)), "month")
				: rel.format(-Math.max(1, Math.round(days / 365.25)), "year");
	const parts = new Intl.DateTimeFormat("en", {
		year: "numeric",
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	}).formatToParts(day);
	const part = (t: Intl.DateTimeFormatPartTypes) =>
		parts.find((p) => p.type === t)?.value ?? "";
	const exact = `${part("year")} ${part("month")} ${part("day")}`;
	return (
		<Tooltip content={exact}>
			{(trigger) => (
				<time
					{...trigger}
					dateTime={props.date}
					// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
					tabIndex={0}
					data-testid="release-date"
					className={`cursor-help rounded-sm underline decoration-faint decoration-dotted underline-offset-2 focus-visible:outline-2 focus-visible:outline-accent ${props.className ?? ""}`}
				>
					{text}
				</time>
			)}
		</Tooltip>
	);
}

/** Whether `text` is a version crb links (`0.4.0`, `0.4.0-rc.5`). */
const isVersion = (text: string): boolean =>
	text.length <= 64 &&
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/.test(
		text,
	);

/**
 * A version linking to its release on GitHub (an RC to its tag), with the
 * tooltip "Release on GitHub"; plain text when it isn't a version.
 */
export function VersionLink(props: {
	version: string;
	className?: string;
	testId?: string;
}) {
	if (!isVersion(props.version)) {
		return (
			<span
				data-testid={props.testId}
				className={`font-mono ${props.className ?? ""}`}
			>
				v{props.version}
			</span>
		);
	}
	return (
		<Tooltip content="Release on GitHub" describe={false}>
			{(trigger) => (
				<a
					{...trigger}
					data-testid={props.testId}
					href={releaseUrl(props.version)}
					target="_blank"
					rel="noreferrer"
					aria-label={`Release v${props.version} on GitHub`}
					className={`inline-flex min-h-10 min-w-10 items-center gap-1 rounded-sm font-mono text-link underline hover:text-ink focus-visible:outline-2 focus-visible:outline-accent ${props.className ?? ""}`}
				>
					v{props.version}
					<LinkExternalIcon size={12} aria-hidden />
				</a>
			)}
		</Tooltip>
	);
}

/** A version's heading: the version, its date, and its release on GitHub. */
export function VersionHead(props: {
	section: NotesSection;
	/** The version itself links to its release (Global settings), no ↗. */
	linkVersion?: boolean;
}) {
	const { section } = props;
	const linked = props.linkVersion && section.released;
	return (
		<div className="flex min-h-10 items-center gap-2">
			{linked ? (
				<VersionLink
					version={section.version}
					className="text-[15px] font-bold"
				/>
			) : (
				<span className="font-mono text-[15px] font-bold">
					v{section.version}
				</span>
			)}
			{section.date && (
				<ReleaseDate date={section.date} className="text-xs text-faint" />
			)}
			<span className="flex-1" />
			{section.released && !linked && (
				<Tooltip content="Release on GitHub" describe={false}>
					{(trigger) => (
						<a
							{...trigger}
							href={releaseUrl(section.version)}
							target="_blank"
							rel="noreferrer"
							aria-label="Release on GitHub"
							className={ICON_LINK}
						>
							<LinkExternalIcon size={16} aria-hidden />
						</a>
					)}
				</Tooltip>
			)}
		</div>
	);
}

/** One version's notes in the modal. */
function Section(props: { section: NotesSection; compare: string }) {
	const { section } = props;
	return (
		<section
			data-testid="notes-version"
			data-version={section.version}
			className="py-2 [&+&]:border-t [&+&]:border-line"
		>
			<VersionHead section={section} />
			{section.notes.length > 0 ? (
				<ul className="m-0 list-none p-0">
					{section.notes.map((n) => (
						<NoteRow key={`${n.id}:${n.text}`} note={n} />
					))}
				</ul>
			) : (
				section.uncovered.length === 0 && (
					<p className="py-2 text-sm text-muted">
						<SkullGlyph className="mr-1.5" />
						No user-facing changes
					</p>
				)
			)}
			<Uncovered count={section.uncovered.length} href={props.compare} />
		</section>
	);
}

/** "N notes couldn't be read" (flag uncertainty: a part is missing). */
export function Dropped(props: { count: number }) {
	if (props.count === 0) return null;
	return (
		<p
			data-testid="notes-dropped"
			className="flex min-h-10 items-center gap-2 text-sm text-warn"
		>
			<AlertIcon size={16} aria-hidden className="shrink-0" />
			{props.count === 1
				? "1 note couldn't be read"
				: `${props.count} notes couldn't be read`}
		</p>
	);
}

/**
 * The range: "v0.3.0 → v0.5.0"; from an RC of the same release,
 * "rc.3 → v0.4.0-rc.5"; the version alone when there is no other end.
 */
export function versionRange(current: string, available: string): string {
	if (current === "" || current === available) return `v${available}`;
	const [cur, curPre] = current.split(/-(.*)/s);
	const [av] = available.split("-");
	return `${curPre && cur === av ? curPre : `v${current}`} → v${available}`;
}

/**
 * What's new (CAR-201): every version between the running crb and the one
 * on offer, newest first, from the notes the offered version carries;
 * Update below. On a desktop a dialog anchored near the top (8dvh), so
 * notes arriving grow it downwards and nothing above them moves; on a
 * phone a bottom sheet of a fixed height, for the same reason;
 * Escape, the backdrop and ✕ close it, focus going back where it was.
 * Notes never gate the update: Update works while they load and after
 * they fail.
 */
export function WhatsNewModal(props: {
	open: boolean;
	onClose: () => void;
	info: UpdateInfo | undefined;
	onUpdate: (version: string) => void;
	/**
	 * What an auto-install installed (CAR-423): from the version it left
	 * to the running one, no Update; else the update on offer.
	 */
	installed?: boolean;
}) {
	const { open, onClose, info } = props;
	const installed = props.installed === true;
	const version =
		(installed ? info?.installed?.version : info?.available) ?? null;
	const from = (installed ? info?.installed?.from : info?.current) ?? "";
	const keyOf = installed ? installedKey : notesKey;
	const wide = useMedia(NOT_PHONE);
	const client = useQueryClient();
	// Opening it checked once more (CAR-422): a newer version found
	// replaces the shown one in place, its notes after.
	const offer = useOfferCheck();
	const notes = useQuery({
		queryKey: keyOf(version ?? ""),
		queryFn: async () => {
			// After an auto-install: the notes up to the running version.
			if (installed) {
				return fetchJson<UpdateNotes>("/api/update/installed-notes", {
					cache: "no-store",
				});
			}
			const answer = await fetchJson<UpdateNotes>("/api/update/notes", {
				cache: "no-store",
			});
			// crb's offer moved on before this page heard: the notes are the
			// newer one's. Kept for it, and the offer read again, so What's
			// new (and its Update) shows that version, never mixed.
			if (answer.available !== version) {
				client.setQueryData(notesKey(answer.available), answer);
				await client
					.fetchQuery({ queryKey: UPDATE_KEY, queryFn: fetchUpdate })
					.catch(() => {});
				throw new Error(`v${version} is no longer on offer`);
			}
			return answer;
		},
		enabled: open && version !== null,
		retry: false,
		staleTime: Number.POSITIVE_INFINITY,
		refetchOnWindowFocus: false,
		// A newer version's notes on their way: the older ones stay (theirs
		// are a part of them) under the spinner, nothing flashes empty.
		placeholderData: keepPreviousData,
	});
	// Retry asks crb to load them again; the notes query alone says what
	// shows: the answer goes into it, a failure is read again through it.
	const retry = useMutation({
		mutationFn: () =>
			installed
				? fetchJson<UpdateNotes>("/api/update/installed-notes", {
						cache: "no-store",
					})
				: fetchJson<UpdateNotes>("/api/update/notes", {
						method: "POST",
						cache: "no-store",
					}),
		onSuccess: (answer) => client.setQueryData(keyOf(answer.available), answer),
		onError: () => void notes.refetch(),
	});
	const dialog = useRef<HTMLDialogElement | null>(null);
	const [layer, setLayer] = useState<HTMLDialogElement | null>(null);
	const setDialog = useCallback((el: HTMLDialogElement | null) => {
		dialog.current = el;
		setLayer(el);
	}, []);
	// Focus starts on the title: a button focused by script would open its tooltip.
	const heading = useRef<HTMLHeadingElement | null>(null);
	const returnTo = useRef<Element | null>(null);
	const titleId = useId();
	const shown = open && version !== null;
	useEffect(() => {
		const d = dialog.current;
		if (!d) return;
		if (!shown) {
			if (!d.hasAttribute("open")) return;
			if (typeof d.close === "function") d.close();
			else d.removeAttribute("open");
			const back = returnTo.current;
			returnTo.current = null;
			if (back instanceof HTMLElement && back.isConnected) back.focus();
			return;
		}
		if (d.hasAttribute("open")) return;
		returnTo.current = document.activeElement;
		if (typeof d.showModal === "function") d.showModal();
		else d.setAttribute("open", "");
		heading.current?.focus();
	}, [shown]);
	const trap = (e: KeyboardEvent<HTMLDialogElement>) => {
		if (e.key === "Escape") {
			e.preventDefault();
			onClose();
			return;
		}
		if (e.key !== "Tab") return;
		const d = dialog.current;
		if (!d) return;
		const focusable = [
			...d.querySelectorAll<HTMLElement>(
				'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
			),
		];
		const first = focusable[0];
		const last = focusable.at(-1);
		if (!first || !last) return;
		if (e.shiftKey && document.activeElement === first) {
			e.preventDefault();
			last.focus();
		} else if (!e.shiftKey && document.activeElement === last) {
			e.preventDefault();
			first.focus();
		}
	};
	// An error read again (a reopen, after Retry) is loading, not the old error.
	const loading =
		shown &&
		(notes.isPending || retry.isPending || (notes.isError && notes.isFetching));
	const failure = !loading && notes.isError ? notes.error : null;
	// The shown notes are an older offer's, the newer's on their way.
	const stale = shown && notes.isPlaceholderData;
	const busy = loading || stale || (shown && offer.checking);
	const data = !loading && !failure ? notes.data : undefined;
	let body: ReactNode = null;
	if (shown && version) {
		if (loading) {
			body = (
				<div data-testid="notes-loading">
					<div className="flex min-h-10 items-center font-mono text-[15px] font-bold">
						v{version}
					</div>
					<SkeletonBar className="my-3 w-[85%]" />
					<SkeletonBar className="my-3 w-[70%]" />
					<SkeletonBar className="my-3 w-[78%]" />
				</div>
			);
		} else if (failure) {
			body = (
				<div
					role="alert"
					data-testid="notes-failed"
					className="my-3 flex flex-wrap items-center gap-2 rounded-lg border border-warn bg-warn/10 py-1 pr-1 pl-3"
				>
					<AlertIcon size={16} aria-hidden className="shrink-0 text-warn" />
					<Tooltip content={failure.message} describe={false}>
						{(trigger) => (
							<span
								{...trigger}
								// Focusable so a tap or a key opens the reason on a phone.
								// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
								tabIndex={0}
								className="flex min-h-10 min-w-0 flex-1 items-center rounded-sm [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-accent"
							>
								Notes didn't load
								<span className="max-sm:sr-only">: {failure.message}</span>
							</span>
						)}
					</Tooltip>
					<button
						type="button"
						onClick={() => retry.mutate()}
						className={TEXT_BUTTON}
					>
						Retry
					</button>
					<Tooltip content="Release on GitHub" describe={false}>
						{(trigger) => (
							<a
								{...trigger}
								href={releaseUrl(version)}
								target="_blank"
								rel="noreferrer"
								aria-label="Release on GitHub"
								className={`${ICON_LINK} text-link`}
							>
								<LinkExternalIcon size={16} aria-hidden />
							</a>
						)}
					</Tooltip>
				</div>
			);
		} else if (data) {
			const compare = compareUrl(data.current, data.available);
			body = (
				<>
					<Dropped count={data.dropped} />
					{data.sections.length === 0 ? (
						<p className="py-3 text-sm text-muted">
							<SkullGlyph className="mr-1.5" />
							No user-facing changes
						</p>
					) : (
						data.sections.map((s) => (
							<Section key={s.version} section={s} compare={compare} />
						))
					)}
					{data.older && (
						<a
							href={RELEASES_URL}
							target="_blank"
							rel="noreferrer"
							className="flex min-h-10 items-center gap-1 border-t border-line text-sm text-link underline"
						>
							Older versions
							<LinkExternalIcon size={12} aria-hidden />
						</a>
					)}
				</>
			);
		}
	}
	return (
		<dialog
			ref={setDialog}
			aria-labelledby={titleId}
			data-testid="whats-new"
			data-mode={installed ? "installed" : "offer"}
			data-state={
				!shown
					? undefined
					: loading || stale
						? "loading"
						: failure
							? "failed"
							: "loaded"
			}
			onCancel={(e) => {
				e.preventDefault();
				onClose();
			}}
			onKeyDown={trap}
			onClick={(e) => {
				if (e.target === dialog.current) onClose();
			}}
			className={`max-w-none overflow-hidden border-edge bg-surface p-0 text-ink backdrop:bg-canvas/70 backdrop:backdrop-blur-[2px] open:flex open:flex-col ${
				wide
					? // Top-anchored: notes arriving grow it downwards, the header stays.
						"mx-auto mt-[8dvh] mb-auto max-h-[84dvh] w-[min(34rem,calc(100vw-2rem))] rounded-xl border shadow-float"
					: // A fixed height: notes arriving never move the header.
						"m-0 mt-auto h-[86dvh] max-h-[86dvh] w-full rounded-t-2xl border-t shadow-sheet"
			}`}
		>
			<TooltipLayer.Provider value={layer}>
				{!wide && (
					<div
						aria-hidden
						className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-edge"
					/>
				)}
				<div
					data-testid="whats-new-header"
					className="flex shrink-0 items-center gap-1 border-b border-line px-2 py-2"
				>
					{/* The spinner's slot: kept, so showing it moves nothing; it
					    balances Close, so the title sits in the middle. */}
					<span
						data-testid="whats-new-spinner-slot"
						className="flex size-10 shrink-0 items-center justify-center"
					>
						{busy && (
							<Spinner
								label={
									loading || stale ? "Loading notes" : "Checking for updates"
								}
								className="text-accent"
							/>
						)}
					</span>
					<div className="flex min-w-0 flex-1 flex-col items-center">
						<h2
							id={titleId}
							ref={(el) => {
								heading.current = el;
								// The dialog's own first focus lands here, not on a button.
								el?.setAttribute("autofocus", "");
							}}
							tabIndex={-1}
							className="min-w-0 max-w-full text-xl font-bold text-ink outline-none"
						>
							<FiligreeLabel label="What's new" size={TITLE_FLOURISH} />
						</h2>
						{/* Its own line under the title: whole while it fits the
						    modal, wrapping (never cut) past that. Its line's height
						    is kept even without a version (the dialog shows only
						    once there is one), so the range never moves the header. */}
						<span
							data-testid="whats-new-range"
							className="min-h-[18px] max-w-full text-center font-mono text-[13px] leading-[18px] text-muted [overflow-wrap:anywhere]"
						>
							{info && version ? versionRange(from, version) : null}
						</span>
					</div>
					<Tooltip content="Close" describe={false}>
						{(trigger) => (
							<button
								{...trigger}
								type="button"
								aria-label="Close"
								onClick={onClose}
								className="flex size-10 shrink-0 items-center justify-center rounded-md text-faint hover:bg-pressed hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
							>
								<XIcon size={16} aria-hidden />
							</button>
						)}
					</Tooltip>
				</div>
				<div
					data-testid="whats-new-body"
					aria-busy={busy || undefined}
					className="min-h-0 flex-1 overflow-y-auto px-4 pt-1 pb-2"
				>
					{body}
				</div>
				{shown &&
					!installed &&
					info &&
					version &&
					(info.oneClick || info.command || byHandWhy(info)) && (
						<div
							data-testid="whats-new-footer"
							className={`flex shrink-0 gap-2 border-t border-line ${
								wide
									? "items-center py-2 pr-2 pl-4"
									: "flex-col items-stretch px-3 pt-2 pb-3"
							}`}
						>
							{info.oneClick ? (
								<>
									{wide && <span className="flex-1" />}
									<Tooltip
										content={`Install v${version} and restart crb`}
										describe={false}
									>
										{(trigger) => (
											<button
												{...trigger}
												type="button"
												// Its notes not in yet (an older offer's shown):
												// confirmed only once they are.
												disabled={stale}
												onClick={() => {
													onClose();
													props.onUpdate(version);
												}}
												className={`cta flex shrink-0 items-center justify-center rounded-md px-[18px] text-sm font-semibold text-ink hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:brightness-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${
													wide ? "h-10" : "h-11 w-full"
												}`}
											>
												Update to v{version}
											</button>
										)}
									</Tooltip>
								</>
							) : (
								<div className="min-w-0 flex-1">
									{info.byHand && (
										<ByHandWhy
											info={info}
											prefix="No auto-update"
											className="text-muted"
										/>
									)}
									{info.command && <Command command={info.command} />}
								</div>
							)}
						</div>
					)}
			</TooltipLayer.Provider>
		</dialog>
	);
}
