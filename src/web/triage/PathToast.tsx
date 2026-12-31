import { CheckIcon, XIcon } from "@primer/octicons-react";
import { Link } from "@tanstack/react-router";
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

/** How long what was done shows; not while the pointer or the keyboard is on it. */
export const SENT_BACK_MS = 10_000;

const dismiss = () => pathToast.show(null);

/**
 * What came of a path once its page is left (CAR-604): "Sent back #482 to
 * maya-k" with its review on GitHub, over Home, or what didn't go as
 * pressed, with the way back. Mounted once, over every page.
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
			<ErrorToast testId="path-problem" text={note.text} onDismiss={dismiss}>
				{note.back !== undefined && (
					<Link
						to="/r/$id/overview"
						params={{ id: note.back }}
						className="flex min-h-10 w-fit items-center text-link underline focus-visible:outline-2 focus-visible:outline-accent"
					>
						Open the Overview
					</Link>
				)}
			</ErrorToast>
		);
	}
	return <DoneToast note={note} />;
}

function DoneToast({
	note,
}: {
	note: Exclude<PathNote, { kind: "problem" }>;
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
				data-testid={`${note.kind}-toast`}
				onPointerEnter={() => setHeld(true)}
				onPointerLeave={() => setHeld(false)}
				onFocus={() => setHeld(true)}
				onBlur={() => setHeld(false)}
				className="pointer-events-auto flex min-h-12 w-full items-center gap-2 rounded-lg border border-edge bg-overlay py-1 pr-1 pl-3 text-sm text-ink shadow-float"
			>
				<CheckIcon size={16} aria-hidden className="shrink-0 text-ok" />
				<span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
					<b className="min-w-0 font-semibold break-words">{note.text}</b>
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
