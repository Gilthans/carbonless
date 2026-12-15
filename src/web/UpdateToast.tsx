import {
	AlertIcon,
	CheckCircleIcon,
	ChevronRightIcon,
	DownloadIcon,
	XIcon,
} from "@primer/octicons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useRef,
	useState,
} from "react";
import type { BusyReport, UpdateInfo } from "../shared/update";
import { ApiError, fetchJson } from "./api";
import { useTypedUnsent, useUnsaved } from "./files/useSetStates";
import {
	checkingTrigger,
	checkOffer,
	fetchUpdate,
	OFFER_CHECK_KEY,
	UPDATE_KEY,
	useOfferCheck,
} from "./offerCheck";
import { SpinnerIcon } from "./Spinner";
import { onPageStale } from "./stalePage";
import { ToastSlot } from "./Toasts";
import { Tooltip } from "./Tooltip";
import {
	recheckTypedFields,
	typedFieldsDirty,
	watchTypedFields,
} from "./typedFields";
import { Command, IconButton } from "./UpdateCommand";
import { WhatsNewModal } from "./WhatsNew";

export { Command, fetchUpdate, UPDATE_KEY };

/** How often the page asks whether an update is on offer, when none is. */
const UPDATE_POLL_MS = 10 * 60_000;
/**
 * How often, while one is on offer: often enough to see another tab's (or
 * device's) Update while crb still answers (the server waits
 * RESTART_GRACE_MS before it stops).
 */
const UPDATE_WATCH_MS = 5_000;
/**
 * How often, while auto-install is on and nothing is on offer (CAR-423):
 * crb may install a version this page hasn't seen offered, and the page
 * must see it came back on another version.
 */
const UPDATE_AUTO_POLL_MS = 15_000;
/** How often, while crb hasn't finished its first check (it just started). */
const UPDATE_FIRST_CHECK_MS = 3_000;
/** How often an updating page asks whether crb is back. */
export const BACK_POLL_MS = 1_000;
/** How long crb may take to install and come back before the page calls it failed. */
export const BACK_LIMIT_MS = 5 * 60_000;

/** The server build a stale page last reloaded for (sessionStorage, CAR-544). */
const STALE_RELOAD = "crb:stale-reload";

function reloadedFor(server: string): boolean {
	try {
		return window.sessionStorage.getItem(STALE_RELOAD) === server;
	} catch {
		// Unreadable: never reload by itself, Reload is offered.
		return true;
	}
}

function markReloadedFor(server: string): void {
	try {
		window.sessionStorage.setItem(STALE_RELOAD, server);
	} catch {
		// Blocked: reloadedFor says so already.
	}
}

const DISMISSED = "crb:update-dismissed";
/** The auto-installed version whose toast was opened or dismissed. */
const INSTALLED_SEEN = "crb:update-installed-seen";

/**
 * How often a tab with something typed and unsent says so again (the
 * server forgets a tab's "busy" after BUSY_TTL_MS,
 * src/server/update/idle.ts).
 */
export const BUSY_REPORT_MS = 30_000;

/** This page's id in its busy reports. */
const TAB = (() => {
	try {
		return globalThis.crypto.randomUUID();
	} catch {
		return `tab-${Math.random().toString(36).slice(2)}`;
	}
})();

function readDismissed(key = DISMISSED): string | null {
	try {
		return globalThis.localStorage?.getItem(key) ?? null;
	} catch {
		return null;
	}
}

function writeDismissed(version: string, key = DISMISSED): void {
	try {
		globalThis.localStorage?.setItem(key, version);
	} catch {
		// Dismissed for this page only.
	}
}

const sendBusy = (busy: boolean) =>
	fetchJson<null>("/api/update/busy", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ tab: TAB, busy } satisfies BusyReport),
	}).catch(() => null);

/**
 * Where auto-install can be on (CAR-423): tells crb whether this page has
 * anything typed and unsent (useTypedUnsent), again every BUSY_REPORT_MS
 * while it has, so an auto-install waits for it. Says "not busy" once it
 * clears (or updates turn out to be by hand).
 */
function BusyReporter() {
	const busy = useTypedUnsent();
	const said = useRef(false);
	const busyNow = useRef(busy);
	busyNow.current = busy;
	useEffect(() => {
		if (!busy) {
			if (said.current) void sendBusy(false);
			said.current = false;
			return;
		}
		said.current = true;
		void sendBusy(true);
		// Each re-report looks at the fields again first: a pane that
		// closed with no event after it stops counting (and "not busy" goes
		// out from the render that follows).
		const timer = window.setInterval(() => {
			recheckTypedFields();
			window.setTimeout(() => {
				if (busyNow.current) void sendBusy(true);
			}, 0);
		}, BUSY_REPORT_MS);
		return () => window.clearInterval(timer);
	}, [busy]);
	useEffect(
		() => () => {
			if (said.current) void sendBusy(false);
		},
		[],
	);
	return null;
}

type Phase =
	| { kind: "idle" }
	| { kind: "updating"; version: string; since: number }
	/** crb is back on `version`, but this page has unsaved work: Reload asks. */
	| { kind: "back"; version: string }
	| { kind: "failed"; version: string; tail: string; command: string };

const CARD =
	"pointer-events-auto flex w-full flex-col rounded-lg border border-edge bg-overlay py-1 pr-1 pl-3 text-sm text-ink shadow-float";
const TEXT_BUTTON =
	"flex h-10 shrink-0 items-center rounded-md px-3 text-sm font-semibold text-ink hover:bg-pressed focus-visible:outline-2 focus-visible:outline-accent";
/** What a page shares with the update toast: its phase, and Update itself. */
export interface UpdateFlow {
	phase: Phase;
	/** The toast's Update: asks about unsaved work, installs, restarts, reloads. */
	update: (version: string) => Promise<void>;
	/** Opens What's new (the modal with the notes, and Update below). */
	whatsNew: () => void;
}

type WhatsNewOpen = false | "offer" | "installed";

const FlowContext = createContext<UpdateFlow | null>(null);

/** The update flow of the page's UpdateToast (null outside one). */
export const useUpdateFlow = (): UpdateFlow | null => useContext(FlowContext);

/**
 * "Update available" (CAR-108): on every page, when npm has a newer crb on
 * its channel. Update installs it and restarts crb (asking first when the
 * page has unsaved work, as leaving does); the page shows it updating and
 * reloads once crb answers with the new version. When crb can't update
 * itself, the command to run instead. Dismissed per version. `children`
 * (the pages) share its Update (useUpdateFlow: Global settings' button).
 */
export function UpdateToast(props: { children?: ReactNode }) {
	const [phase, setPhase] = useState<Phase>({ kind: "idle" });
	const [whatsNewOpen, setWhatsNewOpen] = useState<WhatsNewOpen>(false);
	const update = useRef<UpdateFlow["update"]>(async () => {});
	// One stable function for the pages: the latest Update behind it.
	const [flowUpdate] = useState(
		() => (version: string) => update.current(version),
	);
	const client = useQueryClient();
	// Opening it checks once more (CAR-422): a tap (no hover) or a quick
	// click still gets the newest version, replacing the shown one in place.
	const [whatsNew] = useState(() => () => {
		checkOffer(client);
		setWhatsNewOpen("offer");
	});
	// What an auto-install installed (CAR-423): its notes, nothing to check.
	const [whatsNewInstalled] = useState(
		() => () => setWhatsNewOpen("installed"),
	);
	// Updating (or back, waiting for a reload): no notes to read, and an
	// ask made then never opens later by itself.
	const busy = phase.kind === "updating" || phase.kind === "back";
	useEffect(() => {
		if (busy) setWhatsNewOpen(false);
	}, [busy]);
	const info = useQuery({
		queryKey: UPDATE_KEY,
		queryFn: fetchUpdate,
		enabled: false,
	});
	const data = info.data;
	return (
		<FlowContext.Provider value={{ phase, update: flowUpdate, whatsNew }}>
			{props.children}
			{/* Wherever auto-install could be on (not only while it is: a tab
			    must have said so before another tab turns it on). */}
			{data && data.checksOff === null && !data.byHand && <BusyReporter />}
			<Toast
				phase={phase}
				setPhase={setPhase}
				updateRef={update}
				whatsNew={whatsNew}
				whatsNewInstalled={whatsNewInstalled}
			/>
			<WhatsNewModal
				open={whatsNewOpen !== false && !busy}
				onClose={() => setWhatsNewOpen(false)}
				info={data}
				onUpdate={(version) => void flowUpdate(version)}
				installed={whatsNewOpen === "installed"}
			/>
		</FlowContext.Provider>
	);
}

function Toast(props: {
	phase: Phase;
	setPhase: (phase: Phase) => void;
	updateRef: { current: UpdateFlow["update"] };
	whatsNew: () => void;
	whatsNewInstalled: () => void;
}) {
	const { phase, setPhase } = props;
	const client = useQueryClient();
	const [dismissed, setDismissed] = useState<string | null>(() =>
		readDismissed(),
	);
	const [installedSeen, setInstalledSeen] = useState<string | null>(() =>
		readDismissed(INSTALLED_SEEN),
	);
	const [failureDismissed, setFailureDismissed] = useState<string | null>(null);
	const unsaved = useUnsaved();
	// Pointing at the offer checks once more (CAR-422).
	const offer = useOfferCheck();
	const unsavedNow = useRef(unsaved);
	unsavedNow.current = unsaved;
	// crb runs `version` now: this page's code is the old one. Reloads at
	// once with nothing unsaved; else offers Reload, and leaving asks as
	// always (an ask the reviewer answered at Update covered only what was
	// unsaved then, and another tab's Update asked nothing here).
	// Typed text no store keeps (typedFields.ts) asks too: a restart the
	// reviewer didn't start (an auto-install) never reloads it away.
	useEffect(() => watchTypedFields(), []);
	const back = useCallback(
		(version: string) => {
			if (unsavedNow.current || typedFieldsDirty()) {
				setPhase({ kind: "back", version });
			} else window.location.reload();
		},
		[setPhase],
	);
	// An API answer came from another build than this page's (CAR-544): a
	// tab left open across an update another tab (or auto-install) made,
	// before this one's poll saw it. The same as crb coming back on a new
	// version, once per server build: a page still stale after its reload
	// (a dist rebuilt under a running server) offers Reload, never loops.
	const phaseNow = useRef(phase);
	phaseNow.current = phase;
	useEffect(
		() =>
			onPageStale((server) => {
				void fetchJson<{ version: string }>("/api/version", {
					cache: "no-store",
				})
					.then(
						(v) => v.version,
						() => "",
					)
					.then((version) => {
						// This page's own Update reloads by itself.
						if (phaseNow.current.kind === "updating") return;
						if (reloadedFor(server)) {
							setPhase({ kind: "back", version });
							return;
						}
						markReloadedFor(server);
						back(version);
					});
			}),
		[back, setPhase],
	);
	const info = useQuery({
		queryKey: UPDATE_KEY,
		queryFn: fetchUpdate,
		retry: false,
		refetchOnWindowFocus: false,
		refetchInterval: (q) =>
			phase.kind === "updating"
				? false
				: q.state.data?.available
					? UPDATE_WATCH_MS
					: // crb's first check still under way (just started): soon,
						// so a Withdrawn banner doesn't wait for the usual poll.
						q.state.data &&
							q.state.data.checksOff === null &&
							q.state.data.lastChecked === null
						? UPDATE_FIRST_CHECK_MS
						: q.state.data?.autoInstall
							? UPDATE_AUTO_POLL_MS
							: UPDATE_POLL_MS,
	});
	const data = info.data;

	// Another tab (or device) started it, or a failure crb reports.
	useEffect(() => {
		if (!data || phase.kind !== "idle") return;
		if (data.state !== "idle" && data.available) {
			setPhase({
				kind: "updating",
				version: data.available,
				since: Date.now(),
			});
		}
	}, [data, phase.kind, setPhase]);

	// crb now runs the version that was on offer (another tab's update this
	// page didn't see start): this page's code is the old one, reload.
	const offered = useRef<string | null>(null);
	// The version crb ran when this page last looked.
	const running = useRef<string | null>(null);
	useEffect(() => {
		if (!data) return;
		if (offered.current !== null && data.current === offered.current) {
			offered.current = null;
			running.current = data.current;
			back(data.current);
			return;
		}
		if (data.available) offered.current = data.available;
	}, [data, back]);
	// crb came back on another version this page never saw offered (an
	// auto-install, CAR-423, between two polls): the same as above.
	useEffect(() => {
		if (!data) return;
		if (running.current !== null && data.current !== running.current) {
			back(data.current);
		}
		running.current = data.current;
	}, [data, back]);

	// Updating: wait for crb to answer with the new version, then reload.
	const target = phase.kind === "updating" ? phase.version : null;
	const since = phase.kind === "updating" ? phase.since : 0;
	const latest = useRef(data);
	latest.current = data;
	useEffect(() => {
		if (target === null) return;
		let stopped = false;
		const tick = async () => {
			if (stopped) return;
			try {
				const v = await fetchJson<{ version: string; boot?: string }>(
					"/api/version",
					{ cache: "no-store" },
				);
				if (stopped) return;
				if (v.version === target) {
					back(target);
					return;
				}
				// The crb that announced its restart, in its grace: it stops
				// any moment, cutting off whatever is in flight (CAR-177), so
				// only /api/version (which waits for the new one anyway)
				// crosses that moment. Another crb (back after a failed
				// install), one still installing, or one too old to say which
				// it is: /api/update tells.
				const known = latest.current;
				const inGrace =
					known?.state === "restarting" &&
					known.boot !== undefined &&
					v.boot === known.boot;
				if (!inGrace) {
					const now = await fetchUpdate();
					if (stopped) return;
					client.setQueryData(UPDATE_KEY, now);
					if (now.state === "idle" && now.failed?.version === target) {
						setPhase({
							kind: "failed",
							version: target,
							tail: now.failed.tail,
							command: now.failed.command,
						});
						return;
					}
				}
			} catch {
				// Down while it installs: ask again.
			}
			if (Date.now() - since > BACK_LIMIT_MS) {
				setPhase({
					kind: "failed",
					version: target,
					tail: `crb did not come back with ${target} within ${BACK_LIMIT_MS / 60_000} minutes`,
					command: latest.current?.command ?? "",
				});
				return;
			}
			timer = window.setTimeout(tick, BACK_POLL_MS);
		};
		let timer = window.setTimeout(tick, BACK_POLL_MS);
		return () => {
			stopped = true;
			window.clearTimeout(timer);
		};
	}, [target, since, client, back, setPhase]);

	const dismiss = (version: string) => {
		writeDismissed(version);
		setDismissed(version);
		setPhase({ kind: "idle" });
	};
	// A failure's dismiss leaves the offer (and its Update) in place.
	const dismissFailure = (version: string) => {
		setFailureDismissed(version);
		setPhase({ kind: "idle" });
	};

	const update = async (version: string) => {
		if (
			unsaved &&
			!window.confirm(
				"This page has unsaved changes. Restart crb for the update and lose them?",
			)
		) {
			return;
		}
		setPhase({ kind: "updating", version, since: Date.now() });
		// A poll (or a soft check) still out must not land after the
		// POST's answer, over it.
		await client.cancelQueries({ queryKey: UPDATE_KEY });
		await client.cancelQueries({ queryKey: OFFER_CHECK_KEY });
		try {
			const answer = await fetchJson<UpdateInfo>("/api/update", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ version }),
			});
			client.setQueryData(UPDATE_KEY, answer);
		} catch (error) {
			// Refused because the offer moved on since it was shown (a newer
			// one found meanwhile, CAR-422): never that one silently; What's
			// new shows it, for the reviewer to confirm.
			if (error instanceof ApiError && error.status === 409) {
				const now = await fetchUpdate().catch(() => null);
				if (
					now?.state === "idle" &&
					now.available !== null &&
					now.available !== version
				) {
					client.setQueryData(UPDATE_KEY, now);
					setPhase({ kind: "idle" });
					props.whatsNew();
					return;
				}
			}
			// Unreachable: it may be stopping already; the wait tells.
			if (error instanceof ApiError && error.status !== 0) {
				setPhase({
					kind: "failed",
					version,
					tail: error.message,
					command: data?.command ?? "",
				});
			}
		}
	};
	props.updateRef.current = update;

	if (phase.kind === "updating") {
		return (
			<ToastSlot>
				<div
					role="status"
					data-testid="update-toast"
					data-state="updating"
					className={`${CARD} min-h-12 justify-center`}
				>
					<span className="flex items-center gap-2 py-2 pr-2">
						<SpinnerIcon />
						<span className="min-w-0 truncate">
							Updating to <b className="font-semibold">v{phase.version}</b>…
						</span>
					</span>
				</div>
			</ToastSlot>
		);
	}

	if (phase.kind === "back") {
		return (
			<ToastSlot>
				<div
					role="status"
					data-testid="update-toast"
					data-state="back"
					className={`${CARD} min-h-12 justify-center`}
				>
					<div className="flex items-center gap-2">
						<CheckCircleIcon
							size={16}
							aria-hidden
							className="shrink-0 text-ok"
						/>
						<span className="min-w-0 flex-1 truncate">
							{phase.version ? (
								<>
									Updated to <b className="font-semibold">v{phase.version}</b>
								</>
							) : (
								"Updated"
							)}
						</span>
						<Tooltip content="Load the new version" describe={false}>
							{(trigger) => (
								<button
									type="button"
									{...trigger}
									onClick={() => window.location.reload()}
									className={TEXT_BUTTON}
								>
									Reload
								</button>
							)}
						</Tooltip>
					</div>
				</div>
			</ToastSlot>
		);
	}

	const failure =
		phase.kind === "failed"
			? phase
			: data?.failed && data.failed.version !== failureDismissed
				? data.failed
				: null;
	if (failure) {
		return (
			<ToastSlot>
				<div
					role="alert"
					data-testid="update-toast"
					data-state="failed"
					className={`${CARD} gap-1 pb-2`}
				>
					<div className="flex items-center gap-2">
						<AlertIcon size={16} aria-hidden className="shrink-0 text-bad" />
						<span className="min-w-0 flex-1 truncate font-semibold">
							Update to v{failure.version} failed
						</span>
						{data?.oneClick && data.available === failure.version && (
							<Tooltip content="Try again" describe={false}>
								{(trigger) => (
									<button
										type="button"
										{...trigger}
										onClick={() => void update(failure.version)}
										className={TEXT_BUTTON}
									>
										Retry
									</button>
								)}
							</Tooltip>
						)}
						<IconButton
							label="Dismiss"
							onClick={() => dismissFailure(failure.version)}
						>
							<XIcon size={16} aria-hidden />
						</IconButton>
					</div>
					<pre
						data-testid="update-output"
						className="max-h-32 overflow-auto rounded bg-code px-2 py-1 font-mono text-xs whitespace-pre-wrap break-all text-code-ink mr-2"
					>
						{failure.tail}
					</pre>
					{failure.command && <Command command={failure.command} />}
				</div>
			</ToastSlot>
		);
	}

	// Auto-installed (CAR-423): what it installed, until opened or dismissed.
	const installed = data?.installed;
	if (installed && installed.version !== installedSeen) {
		const seen = () => {
			writeDismissed(installed.version, INSTALLED_SEEN);
			setInstalledSeen(installed.version);
		};
		return (
			<ToastSlot>
				<div
					role="status"
					data-testid="update-toast"
					data-state="installed"
					className={`${CARD} min-h-12 justify-center`}
				>
					<div className="flex items-center gap-1">
						<Tooltip
							content={`What's new in v${installed.version}`}
							describe={false}
						>
							{(trigger) => (
								<button
									type="button"
									{...trigger}
									data-testid="update-open"
									onClick={() => {
										seen();
										props.whatsNewInstalled();
									}}
									className="-ml-2 flex min-h-10 min-w-0 flex-1 items-center gap-2 rounded-md px-3 text-left hover:bg-pressed focus-visible:outline-2 focus-visible:outline-accent"
								>
									<CheckCircleIcon
										size={16}
										aria-hidden
										className="shrink-0 text-ok"
									/>
									<span className="min-w-0 truncate">
										<b className="font-semibold">Updated</b>{" "}
										<span className="font-mono text-ink-soft">
											v{installed.version}
										</span>
									</span>
									<ChevronRightIcon
										size={16}
										aria-hidden
										className="ml-auto shrink-0 text-muted"
									/>
								</button>
							)}
						</Tooltip>
						<IconButton label="Dismiss" onClick={seen}>
							<XIcon size={16} aria-hidden />
						</IconButton>
					</div>
				</div>
			</ToastSlot>
		);
	}

	// Running a withdrawn version: the Withdrawn banner offers it (one offer).
	if (!data?.available || data.available === dismissed || data.withdrawn) {
		return null;
	}
	const version = data.available;
	return (
		<ToastSlot>
			<div
				role="status"
				data-testid="update-toast"
				data-state="available"
				className={`${CARD} min-h-12 justify-center`}
			>
				<div className="flex items-center gap-1">
					{/* The whole offer is the one button: it opens What's new. */}
					<Tooltip content={`What's new in v${version}`} describe={false}>
						{(trigger) => (
							<button
								type="button"
								{...checkingTrigger(trigger, offer.check)}
								data-testid="update-open"
								aria-busy={offer.checking || undefined}
								onClick={props.whatsNew}
								className="-ml-2 flex min-h-10 min-w-0 flex-1 items-center gap-2 rounded-md border border-line-strong bg-pressed px-3 text-left hover:border-accent hover:brightness-125 focus-visible:outline-2 focus-visible:outline-accent active:translate-y-px active:brightness-100 motion-reduce:active:translate-y-0"
							>
								{/* Checking for a newer one: the spinner in the icon's place. */}
								{offer.checking ? (
									<SpinnerIcon className="shrink-0 text-accent" />
								) : (
									<DownloadIcon
										size={16}
										aria-hidden
										className="shrink-0 text-accent"
									/>
								)}
								<span className="min-w-0 truncate">
									<b className="font-semibold">Update available</b>{" "}
									<span className="font-mono text-ink-soft">v{version}</span>
								</span>
								<ChevronRightIcon
									size={16}
									aria-hidden
									className="ml-auto shrink-0 text-muted"
								/>
							</button>
						)}
					</Tooltip>
					<IconButton label="Dismiss" onClick={() => dismiss(version)}>
						<XIcon size={16} aria-hidden />
					</IconButton>
				</div>
			</div>
		</ToastSlot>
	);
}
