import { AlertIcon, CheckIcon, GitCommitIcon } from "@primer/octicons-react";
import { useQueries, useQuery } from "@tanstack/react-query";
import {
	type ReactNode,
	type PointerEvent as ReactPointerEvent,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { openedOn } from "../../shared/rereview/openedOn";
import type { RereviewAnswer, SessionInfo, Shape } from "../../shared/types";
import {
	overviewQuery,
	patchsetCommitsQuery,
	type RereviewTo,
	rereviewError,
	rereviewQuery,
	snapshotKey,
} from "../api";
import { SkullGlyph } from "../brand/Calavera";
import { RelativeTime } from "../RelativeTime";
import { SkeletonBar, Spinner } from "../Spinner";
import { useShortcut } from "../shortcuts";
import { placeNear, Tooltip, type TooltipTriggerProps } from "../Tooltip";
import { useThreads } from "../threads/useThreads";
import { NOT_PHONE, useMedia } from "../useMedia";
import { ignoreWhitespace } from "../viewSettings";
import {
	type Comparison,
	type ComparisonBase,
	moveMarker,
	positionOf,
	type Viewing,
} from "./comparison";
import {
	commitsLabel,
	connectorLine,
	connectorTone,
	type ToRead,
	toReadCounts,
} from "./graphCards";
import { goneCount } from "./since";

/** A dot of the rail. */
interface Dot {
	id: string;
	kind: "branch" | "patchset" | "snapshot" | "head";
	/** Under the dot. */
	label: string;
	/** Its place on the rail (positionOf): 0 the branch, n patch set n, the head after. */
	position: number;
	/** What viewing it stands for (none for the branch). */
	viewing?: Viewing;
	/** What comparison base it stands for (none for the head). */
	base?: ComparisonBase;
	/** The commit it is at (a patch set's head; the branch's merge base). */
	oid: string;
	/** The merge base it was against (its card's "Against"), and its branch. */
	mergeBase?: string;
	baseBranch?: string;
	patchset?: SessionInfo["patchsets"][number];
}

const short = (oid: string) => oid.slice(0, 7);

const why = (move: { disabled: string } | object): string | null =>
	"disabled" in move ? move.disabled : null;

const sameViewing = (a: Viewing | undefined, b: Viewing | null) =>
	!!a &&
	!!b &&
	a.kind === b.kind &&
	(a.kind === "patchset"
		? a.number === (b as { number: number }).number
		: a.oid === (b as { oid: string }).oid);

const sameBase = (a: ComparisonBase | undefined, b: ComparisonBase) =>
	!!a &&
	a.kind === b.kind &&
	(a.kind !== "patchset" || a.number === (b as { number: number }).number);

/** The PR's head is newer than the newest dot the reviewer has. */
export function headIsNewer(session: SessionInfo): boolean {
	const head = session.head;
	if (!head) return false;
	const newest = session.patchsets.at(-1)?.head ?? session.snapshotHead;
	return head.oid !== newest;
}

/** The rail's dots, left to right, and whether the last slot holds the head. */
export function railDots(
	session: SessionInfo,
	viewing: Viewing | null,
): { dots: Dot[]; head: Dot | null } {
	const latest = session.patchsets.at(-1);
	const mergeBase =
		latest?.mergeBase ?? session.head?.mergeBase ?? session.snapshotHead;
	// The branch dot is a virtual pointer (owner, 2026-11-09): the comparison
	// target's base branch at the target's merge base, so it follows the
	// target (a retarget, a rebase or a merge-in moves it).
	const target =
		viewing?.kind === "patchset"
			? session.patchsets.find((p) => p.number === viewing.number)
			: undefined;
	const onHead =
		viewing?.kind === "head" &&
		session.head &&
		viewing.oid === session.head.oid;
	const branchOf = target
		? { label: target.baseBranch, oid: target.mergeBase }
		: onHead && session.head
			? { label: session.head.baseBranch, oid: session.head.mergeBase }
			: {
					label: latest?.baseBranch ?? session.head?.baseBranch ?? "base",
					oid: mergeBase,
				};
	const dots: Dot[] = [
		{
			id: "branch",
			kind: "branch",
			label: branchOf.label,
			position: 0,
			base: { kind: "branch" },
			oid: branchOf.oid,
		},
		...session.patchsets.map(
			(p): Dot => ({
				id: `ps${p.number}`,
				kind: "patchset",
				label: `PS${p.number}`,
				position: p.number,
				viewing: { kind: "patchset", number: p.number },
				base: { kind: "patchset", number: p.number },
				oid: p.head,
				patchset: p,
			}),
		),
	];
	const numbers = session.patchsets.map((p) => p.number);
	// Before any patch set, the snapshot being reviewed is a dot of its
	// own, even when it is the PR's head (owner, 2026-11-16: the rail
	// always shows where the PR is, with no patch set made for it); so is
	// a viewed head that is neither it nor the PR's head.
	const snapshotOid =
		viewing?.kind === "head" && viewing.oid !== session.head?.oid
			? viewing.oid
			: session.patchsets.length === 0
				? session.snapshotHead
				: null;
	if (snapshotOid !== null) {
		dots.push({
			id: "snapshot",
			kind: "snapshot",
			label: short(snapshotOid),
			position: positionOf({ kind: "head", oid: snapshotOid }, numbers),
			viewing: { kind: "head", oid: snapshotOid },
			oid: snapshotOid,
			mergeBase,
			...(latest ? { baseBranch: latest.baseBranch } : {}),
		});
	}
	// Newer than every dot: than the newest one the reviewer has, or, with an
	// older commit viewed in the snapshot's place, on none of them (CAR-267).
	const head =
		session.head &&
		(headIsNewer(session) || !dots.some((d) => d.oid === session.head?.oid))
			? {
					id: "head",
					kind: "head" as const,
					label: "head",
					position: positionOf(
						{ kind: "head", oid: session.head.oid },
						numbers,
					),
					viewing: { kind: "head" as const, oid: session.head.oid },
					oid: session.head.oid,
				}
			: null;
	return { dots, head };
}

const DOT_TONE: Record<Dot["kind"], string> = {
	branch: "border-line-strong bg-line-strong",
	patchset: "border-ok-fill bg-ok-fill",
	snapshot: "border-line-strong bg-surface",
	head: "border-dashed border-warn bg-transparent",
};

/** The dot itself: 14px, in its kind's color, ringed by the marker on it. */
function DotGlyph(props: { dot: Dot; viewing: boolean; base: boolean }) {
	const ring = props.viewing
		? "border-accent bg-accent shadow-[0_0_0_4px_color-mix(in_srgb,var(--color-accent)_35%,transparent)]"
		: props.base
			? "border-done shadow-[0_0_0_4px_color-mix(in_srgb,var(--color-done)_35%,transparent)]"
			: "";
	return (
		<span
			aria-hidden
			className={`block h-3.5 w-3.5 rounded-full border-2 ${DOT_TONE[props.dot.kind]} ${ring}`}
		/>
	);
}

/** A marker on the rail: comparison target (accent) or comparison base (violet). */
function Marker(props: {
	kind: "viewing" | "base";
	phone: boolean;
	onPointerDown: (e: ReactPointerEvent<HTMLButtonElement>) => void;
	dragging: boolean;
	/** While dragged: how far it follows the pointer, kept inside the rail. */
	dx?: number;
}) {
	const base = props.kind === "base";
	const label = base ? "comparison base" : "comparison target";
	return (
		<Tooltip
			content={
				base
					? "Comparison base: the diff shown starts here. Drag to move it."
					: "Comparison target: the diff shown ends here. Drag to move it."
			}
			describe={false}
		>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					aria-label={label}
					data-testid={base ? "marker-base" : "marker-viewing"}
					data-dragging={props.dragging || undefined}
					onPointerDown={props.onPointerDown}
					// The rail scrolls sideways on a phone; a drag on a marker must not.
					style={{
						touchAction: "none",
						...(props.dragging && props.dx !== undefined
							? { transform: `translateX(${props.dx}px)`, zIndex: 10 }
							: {}),
					}}
					className={`relative inline-flex min-h-10 cursor-grab items-center rounded-full px-1.5 text-[10.5px] tracking-[0.04em] uppercase select-none focus-visible:outline-2 focus-visible:outline-accent active:cursor-grabbing sm:min-h-[18px] ${
						base
							? "border-[1.5px] border-done text-done"
							: "border-[1.5px] border-accent text-accent"
					} ${props.dragging ? "cursor-grabbing opacity-80 shadow-float" : ""}`}
				>
					{props.phone ? (base ? "comp. base" : "comp. target") : label}
				</button>
			)}
		</Tooltip>
	);
}

/** "PS2" for the newest patch set, else what the head is compared with. */
const latestLabel = (session: SessionInfo) => {
	const latest = session.patchsets.at(-1);
	return latest ? `PS${latest.number}` : "your snapshot";
};

/** The card's two lines: a heading and the rest. */
function Card(props: { head: ReactNode; body?: ReactNode }) {
	return (
		<span className="block max-w-72 text-left">
			<span className="block text-ink">{props.head}</span>
			{props.body !== undefined && (
				<span className="block text-muted">{props.body}</span>
			)}
		</span>
	);
}

const Sha = ({ oid }: { oid: string }) => (
	<code className="font-mono text-ink-soft">{short(oid)}</code>
);

/** A dot's card: a title, a subtitle, then one row per fact. */
function DotCardLayout(props: {
	title: string;
	subtitle: ReactNode;
	rows: ReactNode[];
}) {
	return (
		<span className="block max-w-72 text-left">
			<span className="block font-semibold text-ink">{props.title}</span>
			<span className="block text-muted">{props.subtitle}</span>
			<span className="mt-1 block text-ink-soft">
				{props.rows.map((row, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: fixed rows, in a fixed order.
					<span key={i} className="flex min-h-5 items-center gap-1.5">
						{row}
					</span>
				))}
			</span>
		</span>
	);
}

const plural = (n: number, word: string) =>
	`${n} ${n === 1 ? word : `${word}s`}`;

/**
 * "8 threads created (6 resolved)": the PR's threads opened while patch
 * set `number` was the newest (openedOn), from the threads the page reads
 * anyway; a spinner until they are in.
 */
function ThreadsRow(props: { number: number; session: SessionInfo }) {
	const overview = useQuery(overviewQuery);
	const { view, error } = useThreads(overview.data?.readId);
	if (!view) {
		if (error || overview.error) {
			return <span className="text-bad">Couldn't read threads</span>;
		}
		return (
			<Spinner label="Counting threads" size={12} testId="threads-pending" />
		);
	}
	const opened = view.threads.filter(
		(t) => openedOn(t.createdAt, props.session.patchsets) === props.number,
	);
	if (opened.length === 0) {
		return (
			<>
				<SkullGlyph className="mr-1.5" />
				No threads created
			</>
		);
	}
	const resolved = opened.filter((t) => t.resolved).length;
	return (
		<>
			{plural(opened.length, "thread")} created ({resolved} resolved)
		</>
	);
}

/** "Against main at 1a2b3c4" (the merge base alone when no branch is known). */
const Against = (props: { branch?: string; oid: string }) => (
	<span>
		Against {props.branch ? `${props.branch} at ` : ""}
		<Sha oid={props.oid} />
	</span>
);

const Commit = ({ oid }: { oid: string }) => (
	<span>
		Commit <Sha oid={oid} />
	</span>
);

/** A dot's details, for a reader who doesn't know the data model. */
function DotCard(props: { dot: Dot; session: SessionInfo }) {
	const { dot, session } = props;
	// The PR's current base: the head's (each patch set has its own).
	const branch = session.head?.baseBranch;
	switch (dot.kind) {
		case "branch":
			return (
				<DotCardLayout
					title={dot.label}
					subtitle="Base branch"
					rows={[
						<span key="mb">
							Merge base <Sha oid={dot.oid} />
						</span>,
					]}
				/>
			);
		case "patchset": {
			const p = dot.patchset as SessionInfo["patchsets"][number];
			return (
				<DotCardLayout
					title={`Patch Set ${p.number}`}
					subtitle={
						<>
							Reviewed starting{" "}
							<RelativeTime iso={new Date(p.startedAt).toISOString()} />
						</>
					}
					rows={[
						<Commit key="c" oid={p.head} />,
						<Against key="a" branch={p.baseBranch} oid={p.mergeBase} />,
						<ThreadsRow key="t" number={p.number} session={session} />,
					]}
				/>
			);
		}
		case "snapshot":
			return (
				<DotCardLayout
					title="Snapshot"
					subtitle={
						dot.oid === session.head?.oid
							? "PR head · not reviewed yet"
							: "Not reviewed yet"
					}
					rows={[
						<Commit key="c" oid={dot.oid} />,
						<Against
							key="a"
							branch={dot.baseBranch ?? branch}
							oid={dot.mergeBase ?? dot.oid}
						/>,
					]}
				/>
			);
		case "head":
			return (
				<DotCardLayout
					title="Head"
					subtitle="Not reviewed yet"
					rows={[
						<Commit key="c" oid={dot.oid} />,
						...(session.head
							? [
									<Against
										key="a"
										branch={branch}
										oid={session.head.mergeBase}
									/>,
									<span key="n">
										{commitsLabel(session.head.commits, false)} since{" "}
										{latestLabel(session)}
									</span>,
								]
							: []),
					]}
				/>
			);
	}
}

/** One shape per connector between two consecutive dots. */
interface Connector {
	from: Dot;
	to: Dot;
	/**
	 * The engine's answer for the pair when one is asked for: pending until
	 * it is in (also before the first read lands), or why it failed.
	 */
	answer: RereviewAnswer | { pending: true } | { error: string } | undefined;
	/**
	 * The commit count known from the session (the head's; the first patch
	 * set's over the branch), else from the answer.
	 */
	commits: number | null;
	/** The session's count is still being counted (a spinner in its slot). */
	counting: boolean;
	/** Why the session's count couldn't be made (an error in its slot). */
	countError: string | null;
	/** The shape code known from the session (a patch set's record). */
	shape: Shape["code"] | null;
	dashed: boolean;
	/** The comparison on screen: what is left there (live), over the engine's count. */
	live?: ToRead;
}

/** The answer once it is in; null while pending, failed or never asked. */
const settled = (a: Connector["answer"]): RereviewAnswer | null =>
	a && !("pending" in a) && !("error" in a) ? a : null;

const stubShape = (code: Shape["code"], commits: number): Shape => ({
	code,
	commits,
	identical: false,
	conflicts: [],
	virtualRebase: "ok",
	virtualHead: null,
});

/** How much the engine found to read, and the reviewed clusters gone. */
function toReadOf(answer: RereviewAnswer, ignoreWs: boolean): ToRead {
	return {
		...toReadCounts(answer.toRead, ignoreWs),
		gone: goneCount(answer),
	};
}

/** The connector's card: what happened between its dots, and what is to read. */
function ConnectorCard(props: { c: Connector; baseBranch?: string }) {
	const { c } = props;
	const ignoreWs = ignoreWhitespace.use();
	const head = `${c.from.label} → ${c.to.label}`;
	const answer = settled(c.answer);
	if (answer) {
		return (
			<Card
				head={head}
				body={connectorLine(
					answer.shape,
					c.live ?? toReadOf(answer, ignoreWs),
					props.baseBranch,
				)}
			/>
		);
	}
	if (c.answer && "error" in c.answer) {
		return (
			<Card
				head={head}
				body={
					<span className="text-bad">Couldn't compute: {c.answer.error}</span>
				}
			/>
		);
	}
	// Nothing to compute (the first patch set over the branch): the count alone.
	if (!c.answer) {
		return (
			<Card
				head={head}
				body={
					c.commits !== null ? (
						commitsLabel(c.commits, false)
					) : c.countError !== null ? (
						<span className="text-bad">
							Couldn't count the commits: {c.countError}
						</span>
					) : c.counting ? (
						<Spinner label="Counting commits" size={12} />
					) : undefined
				}
			/>
		);
	}
	const words =
		c.shape !== null
			? connectorLine(stubShape(c.shape, c.commits ?? 0), null)
			: c.commits !== null
				? connectorLine(stubShape("S1", c.commits), null)
				: null;
	return (
		<Card
			head={head}
			body={
				// The to-read slot: a spinner until the engine answers (principle 8).
				<span className="inline-flex items-center gap-1.5">
					{words}
					{words && " ·"}
					<Spinner
						label="Computing what changed"
						size={12}
						testId="rereview-pending"
					/>
				</span>
			}
		/>
	);
}

/** The line between two dots, its count on it, and its card on hover or focus. */
function ConnectorLine(props: {
	c: Connector;
	phone: boolean;
	baseBranch?: string;
	className?: string;
}) {
	const { c } = props;
	const ignoreWs = ignoreWhitespace.use();
	const answer = settled(c.answer);
	const count = c.commits ?? answer?.shape.commits ?? null;
	const tone = !c.dashed
		? "border-line-strong"
		: answer
			? {
					warn: "border-warn",
					ok: "border-ok",
					bad: "border-bad",
				}[connectorTone(answer.shape, c.live ?? toReadOf(answer, ignoreWs))]
			: "border-warn";
	// The count's slot keeps its height while it loads (nothing moves).
	const label =
		count !== null ? (
			commitsLabel(count, props.phone)
		) : c.countError !== null ? (
			// Failed for good: not loading, not 0 (its card says why).
			<AlertIcon
				size={10}
				aria-hidden
				data-testid="ps-conn-count-error"
				className="text-bad"
			/>
		) : c.answer || c.counting ? (
			<Spinner label="Counting commits" size={10} testId="ps-conn-counting" />
		) : null;
	return (
		<Tooltip
			content={<ConnectorCard c={c} baseBranch={props.baseBranch} />}
			describe={false}
			lazy
		>
			{(trigger) => (
				<span
					{...trigger}
					role="img"
					aria-label={`${c.from.label} to ${c.to.label}${count !== null ? `: ${commitsLabel(count, false)}` : c.countError !== null ? ": couldn't count the commits" : ""}`}
					data-testid={`ps-conn-${c.to.id}`}
					data-tone={c.dashed ? tone.replace("border-", "") : undefined}
					// biome-ignore lint/a11y/noNoninteractiveTabindex: the card opens on focus.
					tabIndex={0}
					className={`relative mt-5 block h-3.5 min-w-0 flex-1 rounded-sm border-t-2 focus-visible:outline-2 focus-visible:outline-accent ${
						c.dashed ? "border-dashed" : ""
					} ${tone} ${props.className ?? ""}`}
				>
					{/* No slot at all without a count (the branch's connector): an
					    empty one would notch the line. */}
					{label !== null && (
						<span
							data-testid="ps-conn-label"
							className="absolute top-1.5 left-1/2 inline-flex h-4 -translate-x-1/2 items-center bg-surface px-1 text-[10.5px] whitespace-nowrap text-faint"
						>
							{label}
						</span>
					)}
				</span>
			)}
		</Tooltip>
	);
}

/**
 * A dot's sticky card: opened by a click, a tap, or Enter / Space on the
 * dot; its details and the two buttons that give the dot a role. Escape,
 * a click outside, the dot again or focus leaving it closes it. Focus
 * moves into it on open (the first enabled button) and back to the dot on
 * close by Escape or a button. Fixed, kept inside the viewport.
 */
function DotPopover(props: {
	id: string;
	dot: Dot;
	session: SessionInfo;
	anchor: HTMLElement | null;
	/** Why each button is disabled (moveMarker), or null. */
	base: string | null;
	target: string | null;
	onBase: () => void;
	onTarget: () => void;
	/** `refocus`: give focus back to the dot. */
	onClose: (refocus: boolean) => void;
}) {
	const box = useRef<HTMLDivElement>(null);
	const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
	const { anchor, onClose } = props;
	useLayoutEffect(() => {
		const place = () => {
			const t = anchor?.getBoundingClientRect();
			const b = box.current?.getBoundingClientRect();
			if (t && b) setPos(placeNear(t, b));
		};
		place();
		window.addEventListener("scroll", place, true);
		window.addEventListener("resize", place);
		// Its content can change size (the threads line after its spinner).
		const resized =
			typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
		if (box.current) resized?.observe(box.current);
		return () => {
			window.removeEventListener("scroll", place, true);
			window.removeEventListener("resize", place);
			resized?.disconnect();
		};
	}, [anchor]);
	useEffect(() => {
		const first = box.current?.querySelector<HTMLButtonElement>(
			"button:not([aria-disabled])",
		);
		(first ?? box.current)?.focus();
	}, []);
	useEffect(() => {
		const onKey = (e: globalThis.KeyboardEvent) => {
			if (e.key === "Escape") onClose(true);
		};
		const onDown = (e: PointerEvent) => {
			const target = e.target as Node | null;
			if (!target) return;
			if (box.current?.contains(target) || anchor?.contains(target)) return;
			onClose(false);
		};
		window.addEventListener("keydown", onKey);
		window.addEventListener("pointerdown", onDown, true);
		return () => {
			window.removeEventListener("keydown", onKey);
			window.removeEventListener("pointerdown", onDown, true);
		};
	}, [anchor, onClose]);
	const button =
		"flex min-h-10 flex-1 items-center justify-center rounded-md border border-line-strong px-2 text-xs font-semibold whitespace-nowrap text-ink hover:bg-surface focus-visible:outline-2 focus-visible:outline-accent aria-disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:hover:bg-transparent sm:min-h-8";
	// An enabled one is its label alone (a tooltip would only repeat it);
	// a disabled one stays focusable, its reason its tooltip and description.
	const action = (label: string, why: string | null, onPress: () => void) =>
		why === null ? (
			<button type="button" className={button} onClick={onPress}>
				{label}
			</button>
		) : (
			<Tooltip content={why}>
				{(trigger) => (
					<button type="button" {...trigger} className={button} aria-disabled>
						{label}
					</button>
				)}
			</Tooltip>
		);
	return createPortal(
		<div
			ref={box}
			id={props.id}
			role="dialog"
			aria-label={`${props.dot.label} details`}
			data-testid="dot-popover"
			// Clicks on its text keep focus inside (a blur to nowhere would close it).
			tabIndex={-1}
			onKeyDown={(e) => {
				// Tab or Shift+Tab out of it closes it, focus back on the dot
				// (it sits at the end of the page, far from the dot otherwise).
				if (e.key !== "Tab" || !box.current) return;
				const stops = [
					...box.current.querySelectorAll<HTMLElement>(
						// Disabled ones too: their reason is read on focus.
						'button, a[href], [tabindex="0"]',
					),
				];
				const at = document.activeElement;
				const leaving = e.shiftKey
					? at === box.current || at === stops[0]
					: stops.length === 0 || at === stops.at(-1);
				if (!leaving) return;
				e.preventDefault();
				onClose(true);
			}}
			onBlur={(e) => {
				const next = e.relatedTarget as Node | null;
				if (next && (box.current?.contains(next) || anchor?.contains(next)))
					return;
				// Focus left for somewhere else on the page (Tab past the end).
				if (next) onClose(false);
			}}
			style={{
				left: pos?.left ?? 0,
				top: pos?.top ?? 0,
				visibility: pos ? "visible" : "hidden",
			}}
			className="fixed z-[999] w-max max-w-[min(20rem,calc(100vw-1rem))] rounded-md border border-edge bg-overlay px-2.5 py-2 text-xs leading-5 text-ink shadow-float focus:outline-none"
		>
			<DotCard dot={props.dot} session={props.session} />
			<div className="mt-2 flex gap-2">
				{action("Comparison Base", props.base, props.onBase)}
				{action("Comparison Target", props.target, props.onTarget)}
			</div>
		</div>,
		document.body,
	);
}

/**
 * The session with each patch set's commit count filled in once the
 * server has counted it (patchsetCommitsQuery, polled only while one is
 * missing).
 */
function useWithCommits(session: SessionInfo): SessionInfo {
	const snapshot = snapshotKey(session);
	const missing = [
		...session.patchsets
			.filter((p) => p.commits === null)
			.map((p) => `${p.number} ${p.head}`),
		...(session.snapshotCommits === null ? [snapshot] : []),
	];
	const counted = useQuery({
		...patchsetCommitsQuery(missing),
		enabled: missing.length > 0,
	}).data;
	if (missing.length === 0 || !counted) return session;
	return {
		...session,
		patchsets: session.patchsets.map((p) => ({
			...p,
			commits: p.commits ?? counted[`${p.number} ${p.head}`] ?? null,
		})),
		...(session.snapshotCommits === null
			? { snapshotCommits: counted[snapshot] ?? null }
			: {}),
	};
}

/**
 * A dot's commits over its merge base, for its connector from the branch:
 * a patch set's, or the snapshot's before any patch set; undefined for
 * one with none to show.
 */
function countOf(
	dot: Dot,
	session: SessionInfo,
): number | null | { error: string } | undefined {
	if (dot.patchset) return dot.patchset.commits;
	if (dot.kind === "snapshot" && dot.oid === session.snapshotHead)
		return session.snapshotCommits;
	return undefined;
}

/**
 * The rail's frame while the session loads (CAR-600): the rail's own box
 * and a dot's (its label's line, the dot, the markers' row), so the graph
 * takes its place and moves nothing under it.
 */
export function PatchsetGraphLoading() {
	const node = (label: string) => (
		<div className="grid min-w-11 shrink-0 justify-items-center gap-0.5 sm:min-w-14">
			<span className="grid min-w-10 justify-items-center gap-0.5">
				<span className="text-[11px] text-transparent">{label}</span>
				<span className="flex h-10 w-10 items-center justify-center">
					<span className="block h-3.5 w-3.5 rounded-full bg-overlay" />
				</span>
			</span>
			<span className="flex min-h-10 items-start sm:min-h-[18px]" />
		</div>
	);
	return (
		<div
			aria-busy="true"
			data-testid="psrail-loading"
			className="flex items-start px-2 pt-3 pb-1 sm:px-4"
		>
			<span aria-hidden className="contents">
				{node("main")}
			</span>
			<div className="flex h-[58px] min-w-[26px] basis-[26px] items-center justify-center pt-4 sm:min-w-[60px] sm:basis-[60px]">
				<Spinner label="Loading the patch sets" size={14} />
			</div>
			<span aria-hidden className="contents">
				{node("PS1")}
			</span>
			<div aria-hidden className="flex flex-1 items-center pt-[37px]">
				<SkeletonBar className="h-0.5 w-16" />
			</div>
		</div>
	);
}

/**
 * The patch set graph (design doc, "Patch set graph"): one rail with the
 * base branch dot, one dot per patch set of the reviewer (before any patch
 * set, a dot for the snapshot being reviewed, even when it is the PR's
 * head: where the PR is, nothing stored for it), and a last slot
 * that is always rendered at one width (150px, 84px on a phone): "up to date" when the
 * PR's head is the newest dot, else a dashed connector with its commit
 * count and the hollow head dot (nothing below the rail moves when a push
 * arrives). Two markers set the comparison: viewing and comparison base,
 * dragged (pointer events, touch too) or moved with Ctrl+[ / Ctrl+] and
 * Ctrl+Shift+[ / Ctrl+Shift+] (qualified keys only, owner 2026-11-07).
 * Dots (the label and the dot, one element) and connectors show a card on
 * hover or focus. A click, a tap or Enter / Space on a dot moves nothing:
 * it makes the dot's card sticky, with Comparison Base and Comparison
 * Target, which give the dot that role (owner, 2026-11-08). Viewing the
 * head stores nothing (the first mark starts the patch set).
 */
export function PatchsetGraph(props: {
	session: SessionInfo;
	comparison: Comparison;
	/** The comparison's own answer (the connectors read theirs, cached alike). */
	rereview?: RereviewAnswer | { pending: true } | undefined;
	/**
	 * What is left to read in the comparison on screen (the since view's
	 * units, as marked): its connector says that, not the engine's count.
	 */
	live?: { from: number; to: Viewing; toRead: ToRead };
	/** The commit viewed has a newer push after it, as the server knows (ReviewView.commit). */
	older?: boolean;
	onViewHead?: () => void;
}) {
	const { comparison } = props;
	const session = useWithCommits(props.session);
	const phone = !useMedia(NOT_PHONE);
	const { dots, head } = railDots(session, comparison.viewing);
	const all = head ? [...dots, head] : dots;
	// The engine's answer for each connector between two patch sets (its
	// commit count is only there) and for the head's (its line and to-read
	// count; its count comes from git at once).
	const pairs = all.flatMap((to, i) => {
		const from = all[i - 1];
		if (from?.kind !== "patchset") return [];
		if (to.kind === "patchset" || to.kind === "head") return [{ from, to }];
		return [];
	});
	const targetOf = (to: Dot): RereviewTo =>
		to.kind === "head" ? { head: to.oid } : { patchset: to.position };
	const answers = useQueries({
		queries: pairs.map(({ from, to }) =>
			rereviewQuery(from.position, targetOf(to)),
		),
	});
	// A failure stays shown while it is asked again (CAR-504).
	const failures = answers.map((a, i) => {
		const pair = pairs[i];
		return pair
			? rereviewError(pair.from.position, targetOf(pair.to), a)
			: null;
	});
	const connectors: Connector[] = all.slice(1).map((to, i) => {
		const from = all[i] as Dot;
		const at = pairs.findIndex((p) => p.from === from && p.to === to);
		// From the branch: the dot's own commit count (a patch set's, or the
		// snapshot's before any patch set).
		const count = from.kind === "branch" ? countOf(to, session) : undefined;
		return {
			from,
			to,
			answer:
				at === -1
					? undefined
					: failures[at]
						? { error: failures[at].message }
						: (answers[at]?.data ?? { pending: true }),
			commits:
				to.kind === "head" && session.head
					? // Counted over the reviewer's newest dot, never over an older
						// commit viewed (CAR-267): no count then, not a wrong one.
						from.kind === "snapshot" && from.oid !== session.snapshotHead
						? null
						: session.head.commits
					: typeof count === "number"
						? count
						: null,
			counting: count === null,
			countError:
				count !== null && typeof count === "object" ? count.error : null,
			shape: to.patchset?.shape ?? null,
			dashed: to.kind === "head",
			...(props.live &&
			from.base?.kind === "patchset" &&
			from.base.number === props.live.from &&
			sameViewing(to.viewing, props.live.to)
				? { live: props.live.toRead }
				: {}),
		};
	});
	const headConnector = connectors.find((c) => c.to.kind === "head") ?? null;
	/** A dot's Comparison Base or Target: the move, or why not (moveMarker). */
	const pressed = (role: "base" | "target", dot: Dot) =>
		comparison.viewing
			? moveMarker(role, all.indexOf(dot), all, {
					viewing: comparison.viewing,
					base: comparison.base,
					baseChosen: comparison.baseChosen,
				})
			: { disabled: "Loading" };
	const press = (role: "base" | "target", dot: Dot) => {
		const move = pressed(role, dot);
		if ("disabled" in move) return;
		comparison.set(move.viewing, move.base);
		if (move.viewing.kind === "head" && move.viewing.oid === head?.oid)
			props.onViewHead?.();
	};

	// Dragging a marker: which one, and the dot under the pointer.
	const [drag, setDrag] = useState<{
		kind: "viewing" | "base";
		over: string | null;
		/** The label's shift with the pointer (inside the rail). */
		dx: number;
	} | null>(null);
	const rail = useRef<HTMLDivElement>(null);
	const canView = (dot: Dot) => dot.viewing !== undefined;
	const view = (dot: Dot) => {
		if (!dot.viewing) return;
		comparison.setViewing(dot.viewing);
		if (dot.kind === "head") props.onViewHead?.();
	};
	/** The dot nearest to `x` among the rail's dots (as they are now). */
	const dotAt = (x: number): Dot | null => {
		const all = now.current.all;
		const root = rail.current;
		if (!root) return null;
		let best: { dot: Dot; d: number } | null = null;
		for (const el of root.querySelectorAll<HTMLElement>("[data-dot]")) {
			const r = el.getBoundingClientRect();
			const d = Math.abs(r.left + r.width / 2 - x);
			const dot = all.find((o) => o.id === el.dataset.dot);
			if (dot && (!best || d < best.d)) best = { dot, d };
		}
		return best?.dot ?? null;
	};
	// What a drag in progress reads at each event (this render's graph).
	const now = useRef({ all, canView, pressed, press, view, dotAt });
	now.current = { all, canView, pressed, press, view, dotAt };
	// The drag in progress' end: unmounting mid-drag removes its listeners.
	const endDrag = useRef<(() => void) | null>(null);
	useEffect(() => () => endDrag.current?.(), []);
	const startDrag =
		(kind: "viewing" | "base") => (e: ReactPointerEvent<HTMLButtonElement>) => {
			e.preventDefault();
			// A drag runs across renders: it reads the graph as it is at each
			// event (a key move or a new head mid-drag), never as it was here.
			const at = () => now.current;
			const target = e.currentTarget;
			target.setPointerCapture(e.pointerId);
			// The label follows the pointer, its box never leaving the rail.
			const startX = e.clientX;
			const box = target.getBoundingClientRect();
			const bounds = rail.current?.getBoundingClientRect();
			const shift = (x: number) =>
				bounds
					? Math.min(
							bounds.right - box.right,
							Math.max(bounds.left - box.left, x - startX),
						)
					: 0;
			setDrag({ kind, over: null, dx: 0 });
			// The base goes where moveMarker lets it, pushing the target past it.
			const allowed = (dot: Dot | null) =>
				dot &&
				(kind === "viewing"
					? at().canView(dot)
					: !("disabled" in at().pressed("base", dot)))
					? dot
					: null;
			const move = (ev: PointerEvent) => {
				setDrag({
					kind,
					over: allowed(at().dotAt(ev.clientX))?.id ?? null,
					dx: shift(ev.clientX),
				});
			};
			const done = () => {
				target.removeEventListener("pointermove", move);
				target.removeEventListener("pointerup", up);
				target.removeEventListener("pointercancel", cancel);
				target.removeEventListener("lostpointercapture", cancel);
				window.removeEventListener("keydown", onEscape, true);
				if (endDrag.current === done) endDrag.current = null;
				setDrag(null);
			};
			const up = (ev: PointerEvent) => {
				done();
				const dot = allowed(at().dotAt(ev.clientX));
				if (!dot) return;
				if (kind === "viewing") at().view(dot);
				else at().press("base", dot);
			};
			// A cancelled pointer, or capture lost (the browser took it): no drop.
			const cancel = () => done();
			// Escape drops it back on its dot, nothing moved.
			const onEscape = (ev: KeyboardEvent) => {
				if (ev.key !== "Escape") return;
				ev.stopPropagation();
				if (target.hasPointerCapture?.(e.pointerId))
					target.releasePointerCapture(e.pointerId);
				done();
			};
			endDrag.current?.();
			endDrag.current = done;
			window.addEventListener("keydown", onEscape, true);
			target.addEventListener("pointermove", move);
			target.addEventListener("pointerup", up);
			target.addEventListener("pointercancel", cancel);
			target.addEventListener("lostpointercapture", cancel);
		};

	// Qualified keys only (owner, 2026-11-07): nothing moves by accident.
	const step = (kind: "viewing" | "base", dir: 1 | -1) => {
		const current =
			kind === "viewing"
				? all.find((d) => sameViewing(d.viewing, comparison.viewing))
				: all.find((d) => sameBase(d.base, comparison.base));
		if (!current) return;
		const i = all.indexOf(current);
		const next = all[i + dir];
		if (!next) return;
		if (kind === "viewing") {
			if (canView(next)) view(next);
		} else press("base", next);
	};
	const group = "Files changed";
	useShortcut({
		keys: "Ctrl+]",
		label: "Move the comparison target right (the head past the newest)",
		group,
		run: () => step("viewing", 1),
	});
	useShortcut({
		keys: "Ctrl+[",
		label: "Move the comparison target left",
		group,
		run: () => step("viewing", -1),
	});
	useShortcut({
		keys: "Ctrl+Shift+]",
		label: "Move the comparison base right",
		group,
		run: () => step("base", 1),
	});
	useShortcut({
		keys: "Ctrl+Shift+[",
		label: "Move the comparison base left",
		group,
		run: () => step("base", -1),
	});

	// The dot whose card is sticky (a click opened it), and its element.
	const [sticky, setSticky] = useState<string | null>(null);
	const stickyNow = useRef(sticky);
	stickyNow.current = sticky;
	const dotEls = useRef(new Map<string, HTMLButtonElement>());
	// Focus going back to a dot after its card closed shows no hover card.
	const refocusing = useRef(false);
	const closeSticky = useCallback((refocus: boolean) => {
		const el = stickyNow.current
			? dotEls.current.get(stickyNow.current)
			: undefined;
		setSticky(null);
		if (refocus && el) {
			refocusing.current = true;
			el.focus();
			refocusing.current = false;
		}
	}, []);
	const popoverId = useId();
	// Another commit than the head as last read: up to date is never said
	// of it, and "newer push" only once the server knows (`commit.older`).
	const elsewhere =
		comparison.viewing?.kind === "head" &&
		session.asOf === null &&
		session.pinnedHead === null &&
		comparison.viewing.oid !== session.currentHead;
	const older = elsewhere && props.older === true;
	const upToDate = session.head !== null && !head && !elsewhere;

	const node = (dot: Dot) => {
		const isViewing = sameViewing(dot.viewing, comparison.viewing);
		const isBase = sameBase(dot.base, comparison.base);
		const over = drag?.over === dot.id;
		const open = sticky === dot.id;
		const name =
			dot.kind === "branch"
				? `${dot.label} (base branch)`
				: dot.kind === "head" || dot.kind === "snapshot"
					? `${dot.kind} ${short(dot.oid)}`
					: dot.label;
		// The label and the dot are one element: one hover target, one
		// focus ring, one card, one click.
		const button = (trigger: TooltipTriggerProps) => (
			<button
				type="button"
				{...trigger}
				ref={(el) => {
					trigger.ref(el);
					if (el) dotEls.current.set(dot.id, el);
					else dotEls.current.delete(dot.id);
				}}
				onMouseEnter={open ? undefined : trigger.onMouseEnter}
				onFocus={(e) => {
					if (!open && !refocusing.current) trigger.onFocus(e);
				}}
				aria-label={name}
				aria-expanded={open}
				aria-haspopup="dialog"
				aria-controls={open ? popoverId : undefined}
				data-dot={dot.id}
				data-testid={`ps-dot-${dot.id}`}
				data-viewing={isViewing || undefined}
				data-base={isBase || undefined}
				data-drop={over || undefined}
				onClick={() => {
					if (open) closeSticky(false);
					else setSticky(dot.id);
				}}
				className={`grid min-w-10 justify-items-center gap-0.5 rounded-md focus-visible:outline-2 focus-visible:outline-accent ${
					over ? "bg-accent/20" : ""
				}`}
			>
				<span
					data-testid="ps-dot-label"
					className={`text-[11px] ${isViewing ? "font-semibold text-ink" : "text-muted"}`}
				>
					{dot.label}
				</span>
				<span className="flex h-10 w-10 items-center justify-center">
					<DotGlyph dot={dot} viewing={isViewing} base={isBase} />
				</span>
			</button>
		);
		return (
			<div
				key={dot.id}
				data-testid={`ps-node-${dot.id}`}
				data-kind={dot.kind}
				className="relative grid min-w-11 shrink-0 justify-items-center gap-0.5 sm:min-w-14"
			>
				<Tooltip
					content={<DotCard dot={dot} session={session} />}
					describe={false}
					lazy
					dismissKey={open}
				>
					{(trigger) => button(trigger)}
				</Tooltip>
				{open && (
					<DotPopover
						id={popoverId}
						dot={dot}
						session={session}
						anchor={dotEls.current.get(dot.id) ?? null}
						base={why(pressed("base", dot))}
						target={why(pressed("target", dot))}
						onBase={() => {
							press("base", dot);
							closeSticky(true);
						}}
						onTarget={() => {
							press("target", dot);
							closeSticky(true);
						}}
						onClose={closeSticky}
					/>
				)}
				{/* The markers' row keeps its height on every dot: none jumps. */}
				<span className="flex min-h-10 items-start gap-1 sm:min-h-[18px]">
					{isBase && (
						<Marker
							kind="base"
							phone={phone}
							dragging={drag?.kind === "base"}
							dx={drag?.kind === "base" ? drag.dx : undefined}
							onPointerDown={startDrag("base")}
						/>
					)}
					{isViewing && (
						<Marker
							kind="viewing"
							phone={phone}
							dragging={drag?.kind === "viewing"}
							dx={drag?.kind === "viewing" ? drag.dx : undefined}
							onPointerDown={startDrag("viewing")}
						/>
					)}
				</span>
			</div>
		);
	};

	return (
		// biome-ignore lint/a11y/useSemanticElements: a named group of dots and markers; a fieldset is for form controls.
		<div
			ref={rail}
			role="group"
			aria-label="Patch sets"
			data-testid="psrail"
			className="flex items-start overflow-x-auto px-2 pt-3 pb-1 sm:px-4"
		>
			{dots.map((dot, i) => (
				<div key={dot.id} className="contents">
					{i > 0 && (
						<ConnectorLine
							c={connectors[i - 1] as Connector}
							phone={phone}
							baseBranch={session.head?.baseBranch}
							className="min-w-[26px] basis-[26px] sm:min-w-[60px] sm:basis-[60px]"
						/>
					)}
					{node(dot)}
				</div>
			))}
			<div
				data-testid="ps-tail"
				data-state={
					head ? "head" : older ? "older" : upToDate ? "up-to-date" : "none"
				}
				// On a phone the head dot's "comp. target" marker is wider than
				// the slot leaves it: the slot widens while the head is the
				// target, so its connector keeps a line to hover or tap (CAR-266).
				className={`flex shrink-0 items-start sm:w-[150px] ${
					head && sameViewing(head.viewing, comparison.viewing)
						? "w-[124px]"
						: "w-[84px]"
				}`}
			>
				{head && headConnector ? (
					<>
						<ConnectorLine
							c={headConnector}
							phone={phone}
							baseBranch={session.head?.baseBranch}
							className="min-w-[26px]"
						/>
						{node(head)}
					</>
				) : older ? (
					<Tooltip
						content="An earlier commit of the PR: a newer push exists"
						describe={false}
					>
						{(trigger) => (
							<span
								{...trigger}
								role="img"
								aria-label="newer push"
								data-testid="ps-newer"
								// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
								tabIndex={0}
								className="mt-4 inline-flex items-center gap-1 rounded-sm pl-2 text-[11px] whitespace-nowrap text-warn focus-visible:outline-2 focus-visible:outline-accent"
							>
								<GitCommitIcon size={12} aria-hidden />
								newer push
							</span>
						)}
					</Tooltip>
				) : upToDate ? (
					<Tooltip
						content={`The PR's head is this ${session.patchsets.length ? "patch set" : "snapshot"}: nothing new was pushed`}
						describe={false}
					>
						{(trigger) => (
							<span
								{...trigger}
								role="img"
								aria-label="up to date"
								data-testid="ps-upto"
								// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
								tabIndex={0}
								className="mt-4 inline-flex items-center gap-1 rounded-sm pl-2 text-[11px] whitespace-nowrap text-ok focus-visible:outline-2 focus-visible:outline-accent"
							>
								<CheckIcon size={12} aria-hidden />
								up to date
							</span>
						)}
					</Tooltip>
				) : session.pinnedHead ? (
					<span className="mt-4 pl-2 text-[11px] text-faint">pinned</span>
				) : null}
			</div>
		</div>
	);
}
