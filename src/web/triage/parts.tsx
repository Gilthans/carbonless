import {
	CommentDiscussionIcon,
	type Icon,
	SyncIcon,
} from "@primer/octicons-react";
import type { ReactNode } from "react";
import { Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";

/** The mark of what an analysis of an earlier push says. */
export const OLDER = "Older push";

/** An item's small button: 40px, an icon alone. */
export const ICON_BUTTON =
	"flex size-10 shrink-0 items-center justify-center rounded-md text-muted hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent";

/** A title cut for a name: the controls say which item they are for. */
export const clip = (text: string, max = 48): string => {
	const one = text.replace(/\s+/g, " ").trim();
	return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

const LINE_BUTTON =
	"inline-flex h-10 min-w-10 shrink-0 items-center justify-center gap-1.5 rounded-md px-2 text-sm font-semibold text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:text-faint";

/** A button about the analysis, 40px: an icon and its words, the words left out where there is little room (`words`). */
export function LineButton(props: {
	label: string;
	icon: Icon;
	onPress: () => void;
	/** What the press waits for: a spinner in the icon's place. */
	waiting?: string | null;
	disabled?: boolean;
	/** The words' classes. */
	words?: string | undefined;
	className?: string;
}): ReactNode {
	const { label, icon: IconEl, waiting = null } = props;
	return (
		<Tooltip content={label} describe={false} lazy>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					aria-label={label}
					aria-busy={waiting !== null || undefined}
					disabled={props.disabled}
					onClick={props.onPress}
					className={`${LINE_BUTTON} ${props.className ?? ""}`}
				>
					{waiting === null ? (
						<IconEl size={16} aria-hidden />
					) : (
						<Spinner label={waiting} size={16} />
					)}
					<span className={props.words}>{label}</span>
				</button>
			)}
		</Tooltip>
	);
}

/** Fills the conversation's box with the triage prompt, as Triage does. */
export const AnalyzeAgain = (props: {
	analyze: () => void;
	waiting: string | null;
	words?: string;
}) => (
	<LineButton
		label="Analyze again"
		icon={SyncIcon}
		onPress={props.analyze}
		waiting={props.waiting}
		words={props.words}
	/>
);

/** Opens the review conversation. */
export const AskAgent = (props: { ask: () => void; words?: string }) => (
	<LineButton
		label="Ask"
		icon={CommentDiscussionIcon}
		onPress={props.ask}
		words={props.words}
	/>
);

/**
 * The Overview's one panel where there is no analysis: not triaged,
 * waiting, a run that came to nothing, and the read before them. One
 * height for all, so none moves what is under it.
 */
export function Panel(props: { busy?: boolean; children: ReactNode }) {
	return (
		<div
			aria-busy={props.busy || undefined}
			className="flex min-h-44 flex-col items-center justify-center gap-4 rounded-xl border border-line bg-surface px-4 py-6 text-center"
		>
			{props.children}
		</div>
	);
}
