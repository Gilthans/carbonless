import {
	AlertIcon,
	ArrowUpIcon,
	CheckCircleIcon,
	ClockIcon,
	DeviceDesktopIcon,
	DownloadIcon,
	GiftIcon,
	LinkIcon,
	PlugIcon,
	SyncIcon,
	XIcon,
} from "@primer/octicons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import {
	type ConnectMsg,
	type ExtensionStatus,
	MSG,
	STORE_URL,
	type UpdateOutcome,
} from "../../shared/extension";
import {
	compareReleaseVersions,
	type ReleaseNotesFile,
} from "../../shared/releaseNotes";
import { fetchJson } from "../api";
import { SkeletonBar, Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { NOT_PHONE, useMedia } from "../useMedia";
import { NoteRow } from "../WhatsNew";
import { askExtension, EXTENSION_ORIGIN } from "./extensionBridge";
import { BUTTON, Row, Section } from "./parts";

/** localStorage: the extension version whose What's new this browser dismissed. */
export const WHATS_NEW_SEEN = "crb.extension.whatsNewSeen";

/** An update can wait on Chrome's download: this long before "No answer". */
const UPDATE_TIMEOUT_MS = 60_000;
/** While the extension reloads into its update, its status is re-asked this often... */
const RELOAD_POLL_MS = 1000;
/** ...this many times, before "No answer". */
const RELOAD_POLLS = 60;

const BRIDGE_KEY = ["extension", "bridge"] as const;
const DIGEST_KEY = ["extension", "digest"] as const;
const NOTES_KEY = ["extension", "notes"] as const;

const ICON_BUTTON =
	"inline-flex size-10 shrink-0 items-center justify-center rounded-md text-muted hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent";

const VERSION = /^\d+\.\d+\.\d+$/;

let asks = 0;
const askId = () => `${Date.now().toString(36)}-${++asks}`;

/** The extension's status, or null when no extension answers. */
async function askStatus(): Promise<ExtensionStatus | null> {
	const reply = await askExtension({ ns: MSG, type: "status", id: askId() });
	return reply?.type === "status" ? reply.status : null;
}

function readSeen(): string | null {
	try {
		return localStorage.getItem(WHATS_NEW_SEEN);
	} catch {
		return null;
	}
}

function writeSeen(version: string) {
	try {
		localStorage.setItem(WHATS_NEW_SEEN, version);
	} catch {
		// Private window or blocked storage: dismissed for this page only.
	}
}

type UpdatePhase =
	| { kind: "idle" }
	| { kind: "asking"; check: boolean }
	| { kind: "reloading"; from: string; polls: number }
	| { kind: "done"; outcome: Exclude<UpdateOutcome, "reloading"> | "silent" };

const OUTCOME: Record<
	Extract<UpdatePhase, { kind: "done" }>["outcome"],
	{ text: string; icon: ReactNode; tone: string }
> = {
	up_to_date: {
		text: "Up to date",
		icon: <CheckCircleIcon className="text-ok" />,
		tone: "",
	},
	throttled: {
		text: "Try again later",
		icon: <ClockIcon className="text-warn" />,
		tone: "text-warn",
	},
	refused: {
		text: "Update refused",
		icon: <AlertIcon className="text-bad" />,
		tone: "text-bad",
	},
	error: {
		text: "Update failed",
		icon: <AlertIcon className="text-bad" />,
		tone: "text-bad",
	},
	silent: {
		text: "No answer",
		icon: <AlertIcon className="text-bad" />,
		tone: "text-bad",
	},
};

/**
 * The bundled notes of the versions in (`from`, `to`], newest first, each
 * a NoteRow (its summary, details on expand; text, never HTML).
 */
function ExtensionNotes(props: { from: string; to: string; empty?: string }) {
	const notes = useQuery({
		queryKey: NOTES_KEY,
		queryFn: () => fetchJson<ReleaseNotesFile[]>("/api/extension/notes"),
		staleTime: Number.POSITIVE_INFINITY,
		refetchOnWindowFocus: false,
	});
	if (notes.isPending) {
		return (
			<div aria-busy className="space-y-2 py-1 pl-6">
				<Spinner label="Loading the extension's notes" className="sr-only" />
				<SkeletonBar className="w-56 max-w-full" />
			</div>
		);
	}
	if (notes.isError) {
		return (
			<p
				role="alert"
				className="flex min-h-10 items-center gap-2 pl-6 text-warn"
			>
				<AlertIcon size={16} aria-hidden className="shrink-0" />
				Notes didn't load: {notes.error.message}
			</p>
		);
	}
	const { from, to } = props;
	const shown =
		VERSION.test(from) && VERSION.test(to)
			? notes.data.filter(
					(f) =>
						compareReleaseVersions(f.version, from) > 0 &&
						compareReleaseVersions(f.version, to) <= 0,
				)
			: [];
	const list = shown.flatMap((f) => f.notes);
	if (list.length === 0) {
		return props.empty ? (
			<p className="flex min-h-10 items-center pl-6 text-muted">
				{props.empty}
			</p>
		) : null;
	}
	return (
		<ul className="m-0 min-w-0 list-none p-0 pl-6">
			{list.map((n) => (
				<NoteRow key={`${n.id}:${n.text}`} note={n} />
			))}
		</ul>
	);
}

/** What's new after an update (`previous` → `version`), until dismissed in this browser. */
function WhatsNew(props: { status: ExtensionStatus }) {
	const { version, previous } = props.status;
	const [seen, setSeen] = useState(readSeen);
	if (!previous || seen === version) return null;
	return (
		<div data-testid="ext-whats-new" className="min-w-0">
			<Row icon={<GiftIcon />} label="What's new">
				<span className="font-semibold">What's new</span>
				<span className="font-mono text-muted">v{version}</span>
				<Tooltip content="Dismiss" describe={false}>
					{(trigger) => (
						<button
							{...trigger}
							type="button"
							aria-label="Dismiss"
							onClick={() => {
								writeSeen(version);
								setSeen(version);
							}}
							className={`${ICON_BUTTON} ml-auto`}
						>
							<XIcon size={16} aria-hidden />
						</button>
					)}
				</Tooltip>
			</Row>
			<ExtensionNotes from={previous} to={version} empty="No notes" />
		</div>
	);
}

/**
 * Connect: opens the extension's confirm page (no key in its URL), and
 * once that page says it's ready, fetches the key and posts it to that
 * window only, targeted at the extension's origin. The page saves it on
 * the reviewer's click and says `connected`; settings then re-asks.
 */
function useConnect(onDone: () => void) {
	const stop = useRef<(() => void) | null>(null);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => () => stop.current?.(), []);
	const connect = useCallback(() => {
		stop.current?.();
		setError(null);
		const tab = window.open(`${EXTENSION_ORIGIN}/connect.html`, "_blank");
		if (!tab) {
			setError("Popup blocked");
			return;
		}
		const onMessage = (event: MessageEvent) => {
			if (event.source !== tab || event.origin !== EXTENSION_ORIGIN) return;
			const data = event.data as Partial<ConnectMsg> | null;
			if (typeof data !== "object" || data === null || data.ns !== MSG) return;
			if (data.type === "connect-ready") {
				fetchJson<{ key: string | null }>("/api/extension/connect", {
					method: "POST",
					headers: { "x-crb-extension": "1" },
					cache: "no-store",
				}).then(
					({ key }) => {
						const msg: ConnectMsg = { ns: MSG, type: "connect", key };
						tab.postMessage(msg, EXTENSION_ORIGIN);
					},
					(e: unknown) => setError((e as Error).message),
				);
			} else if (
				data.type === "connected" ||
				data.type === "connect-cancelled"
			) {
				stop.current?.();
				onDone();
			}
		};
		window.addEventListener("message", onMessage);
		stop.current = () => {
			window.removeEventListener("message", onMessage);
			stop.current = null;
		};
	}, [onDone]);
	return { connect, error };
}

/** Global settings' "Browser extension": install, connect, version, update, what's new. */
export function ExtensionSection() {
	const client = useQueryClient();
	const desktop = useMedia(NOT_PHONE);
	const [phase, setPhase] = useState<UpdatePhase>({ kind: "idle" });
	const bridge = useQuery({
		queryKey: BRIDGE_KEY,
		queryFn: askStatus,
		retry: false,
		staleTime: Number.POSITIVE_INFINITY,
		refetchOnWindowFocus: false,
		refetchInterval: phase.kind === "reloading" ? RELOAD_POLL_MS : false,
	});
	const digest = useQuery({
		queryKey: DIGEST_KEY,
		queryFn: () =>
			fetchJson<{ keyDigest: string | null }>("/api/extension/status"),
		retry: false,
		refetchOnWindowFocus: false,
	});
	const reask = useCallback(() => {
		void client.invalidateQueries({ queryKey: BRIDGE_KEY });
		void client.invalidateQueries({ queryKey: DIGEST_KEY });
	}, [client]);
	// Back from the store or the connect tab: Install turns into Connect,
	// Connect into connected, with no reload.
	useEffect(() => {
		window.addEventListener("focus", reask);
		return () => window.removeEventListener("focus", reask);
	}, [reask]);
	const { connect, error: connectError } = useConnect(reask);

	// Reloading into the update: done once the extension answers with
	// another version; "No answer" after RELOAD_POLLS asks.
	const status = bridge.data;
	const polledAt = bridge.dataUpdatedAt;
	useEffect(() => {
		if (polledAt === 0) return;
		setPhase((p) => {
			if (p.kind !== "reloading") return p;
			if (status && status.version !== p.from) return { kind: "idle" };
			if (p.polls + 1 >= RELOAD_POLLS)
				return { kind: "done", outcome: "silent" };
			return { ...p, polls: p.polls + 1 };
		});
	}, [polledAt, status]);

	const update = async (check: boolean, from: string) => {
		setPhase({ kind: "asking", check });
		const reply = await askExtension(
			{ ns: MSG, type: "update", id: askId() },
			{ timeoutMs: UPDATE_TIMEOUT_MS },
		);
		const outcome = reply?.type === "update" ? reply.outcome : null;
		if (outcome === "reloading") {
			setPhase({ kind: "reloading", from, polls: 0 });
		} else {
			setPhase({ kind: "done", outcome: outcome ?? "silent" });
		}
	};

	if (bridge.isPending || digest.isPending) {
		return (
			<Section title="Browser extension" busy>
				<Spinner label="Asking the extension" className="min-h-10" />
				<SkeletonBar className="w-48" />
			</Section>
		);
	}
	if (digest.isError) {
		return (
			<Section title="Browser extension">
				<p role="alert" className="py-2 text-bad">
					{digest.error.message}
				</p>
			</Section>
		);
	}
	if (!status && phase.kind === "reloading") {
		// Mid-reload, the extension doesn't answer: not "not installed".
		return (
			<Section title="Browser extension" busy>
				<Spinner label="Updating the extension" className="min-h-10">
					Updating…
				</Spinner>
			</Section>
		);
	}
	if (!status) {
		return (
			<Section title="Browser extension">
				{!desktop ? (
					<Row
						icon={<DeviceDesktopIcon />}
						label="Desktop Chrome only"
						testId="ext-desktop-only"
					>
						<span className="text-muted">Desktop only</span>
					</Row>
				) : (
					<Row
						icon={<PlugIcon />}
						label="Browser extension"
						testId="ext-not-installed"
					>
						<span className="text-muted">Not installed</span>
						{STORE_URL && (
							<a
								data-testid="ext-install"
								href={STORE_URL}
								target="_blank"
								rel="noopener noreferrer"
								className={`${BUTTON} ml-auto`}
							>
								<DownloadIcon aria-hidden />
								Install
							</a>
						)}
					</Row>
				)}
			</Section>
		);
	}

	const here = status.connectedOrigin;
	const keyMatches = status.keyDigest === digest.data.keyDigest;
	const busy = phase.kind === "asking" || phase.kind === "reloading";
	const updatingNow =
		(phase.kind === "asking" && !phase.check) || phase.kind === "reloading";
	const version = (
		<span className="font-mono font-semibold">v{status.version}</span>
	);
	const connectButton = (label: string, testId?: string) => (
		<button
			type="button"
			data-testid={testId}
			onClick={connect}
			className={`${BUTTON} ml-auto`}
		>
			<LinkIcon aria-hidden />
			{label}
		</button>
	);

	return (
		<Section title="Browser extension" busy={busy}>
			{!here ? (
				<Row icon={<PlugIcon />} label="Installed, not connected">
					{version}
					{connectButton("Connect", "ext-connect")}
				</Row>
			) : !keyMatches ? (
				<Row
					icon={<AlertIcon className="text-warn" />}
					label="crb's key changed"
					testId="ext-reconnect"
				>
					{version}
					<span className="text-warn">key changed</span>
					{connectButton("Reconnect")}
				</Row>
			) : (
				<Row
					icon={<CheckCircleIcon className="text-ok" />}
					label="Connected"
					testId="ext-connected"
				>
					{version}
					<span className="text-muted">connected</span>
					{!status.waiting &&
						(phase.kind === "asking" && phase.check ? (
							<Spinner
								label="Checking for an update"
								className="ml-auto size-10 justify-center"
							/>
						) : updatingNow ? (
							<Spinner
								label="Updating the extension"
								className="ml-auto size-10 justify-center"
							/>
						) : (
							<Tooltip content="Check for update" describe={false}>
								{(trigger) => (
									<button
										{...trigger}
										type="button"
										aria-label="Check for update"
										onClick={() => void update(true, status.version)}
										className={`${ICON_BUTTON} ml-auto`}
									>
										<SyncIcon size={16} aria-hidden />
									</button>
								)}
							</Tooltip>
						))}
				</Row>
			)}
			{connectError && (
				<p role="alert" className="flex min-h-10 items-center gap-2 text-bad">
					<AlertIcon size={16} aria-hidden className="shrink-0" />
					{connectError}
				</p>
			)}
			{here && status.waiting && (
				<>
					<Row
						icon={<ArrowUpIcon className="text-accent" />}
						label="Update ready"
						testId="ext-update"
					>
						<span className="font-mono font-semibold">{status.waiting}</span>
						<span className="text-muted">ready</span>
						{updatingNow ? (
							<Spinner
								label="Updating the extension"
								className="ml-auto min-h-10"
							>
								Updating…
							</Spinner>
						) : (
							<Tooltip
								content={`Install ${status.waiting} now`}
								describe={false}
							>
								{(trigger) => (
									<button
										{...trigger}
										type="button"
										onClick={() => void update(false, status.version)}
										disabled={busy}
										className={`${BUTTON} ml-auto`}
									>
										Update
									</button>
								)}
							</Tooltip>
						)}
					</Row>
					<ExtensionNotes from={status.version} to={status.waiting} />
				</>
			)}
			{phase.kind === "done" && (
				<Row
					icon={OUTCOME[phase.outcome].icon}
					label={OUTCOME[phase.outcome].text}
					testId="ext-outcome"
				>
					<span className={OUTCOME[phase.outcome].tone}>
						{OUTCOME[phase.outcome].text}
					</span>
				</Row>
			)}
			<WhatsNew status={status} />
		</Section>
	);
}
