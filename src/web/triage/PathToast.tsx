import { CheckIcon, XIcon } from "@primer/octicons-react";
import {
	type ReactNode,
	useEffect,
	useState,
	useSyncExternalStore,
} from "react";
import { ErrorToast, ToastSlot } from "../Toasts";
import { Tooltip } from "../Tooltip";
import { safeHref } from "../ui";
import { type PathNote, pathToast } from "./pathNote";

/** How long "Sent back" shows; not while the pointer or the keyboard is on it. */
export const SENT_BACK_MS = 10_000;

const dismiss = () => pathToast.show(null);

/**
 * What came of a path once its page is left (CAR-604): "Sent back #482 to
 * maya-k" with its review on GitHub, over Home, or what a Prepare couldn't
 * do, over Files changed. Mounted once, over every page.
 */
export function PathToast(): ReactNode {
	const note = useSyncExternalStore(
		pathToast.subscribe,
		pathToast.get,
		pathToast.get,
	);
	if (!note) return null;
	if (note.kind === "problem") {
		return (
			<ErrorToast testId="path-problem" text={note.text} onDismiss={dismiss} />
		);
	}
	return <SentBackToast note={note} />;
}

function SentBackToast({
	note,
}: {
	note: Extract<PathNote, { kind: "sent-back" }>;
}): ReactNode {
	const [held, setHeld] = useState(false);
	useEffect(() => {
		if (held) return;
		const timer = setTimeout(() => {
			if (pathToast.get() === note) dismiss();
		}, SENT_BACK_MS);
		return () => clearTimeout(timer);
	}, [note, held]);
	const url = safeHref(note.url);
	return (
		<ToastSlot>
			<div
				role="status"
				data-testid="sent-back-toast"
				onPointerEnter={() => setHeld(true)}
				onPointerLeave={() => setHeld(false)}
				onFocus={() => setHeld(true)}
				onBlur={() => setHeld(false)}
				className="pointer-events-auto flex min-h-12 w-full items-center gap-2 rounded-lg border border-edge bg-overlay py-1 pr-1 pl-3 text-sm text-ink shadow-float"
			>
				<CheckIcon size={16} aria-hidden className="shrink-0 text-ok" />
				<span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
					<b className="min-w-0 font-semibold break-words">
						Sent back #{note.number} to {note.author}
					</b>
					{url && (
						<a
							href={url}
							target="_blank"
							rel="noreferrer"
							className="inline-flex min-h-10 items-center text-link underline focus-visible:outline-2 focus-visible:outline-accent"
						>
							View on GitHub
						</a>
					)}
				</span>
				<Tooltip content="Dismiss" describe={false}>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label="Dismiss"
							onClick={dismiss}
							className="flex size-10 shrink-0 items-center justify-center rounded-md text-faint hover:bg-pressed hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
						>
							<XIcon size={16} aria-hidden />
						</button>
					)}
				</Tooltip>
			</div>
		</ToastSlot>
	);
}
