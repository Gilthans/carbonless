import type { Icon } from "@primer/octicons-react";
import { SparkleFillIcon } from "@primer/octicons-react";
import type { ReactNode } from "react";
import { SpinnerIcon } from "../Spinner";
import { Tooltip, type TooltipTriggerProps } from "../Tooltip";

/** One of the Overview's large buttons: 64px tall at least, the recommended one in the brand's gradient while it can be pressed. */
export const bigButton = (suggested: boolean): string =>
	`flex min-h-16 w-full min-w-0 items-center gap-3 rounded-xl border px-4 py-2.5 text-left text-ink transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent motion-reduce:transition-none aria-disabled:cursor-not-allowed aria-disabled:border-line aria-disabled:*:opacity-50 ${
		suggested
			? "cta border-transparent hover:brightness-110"
			: "border-line-strong bg-surface hover:bg-overlay aria-disabled:hover:bg-surface"
	}`;

/** What one says: its icon (a spinner in its place while `busy`), its name, and a second line. */
export function BigFace(props: {
	icon: Icon;
	name: string;
	/** What it is waiting for, in place of its second line. */
	busy?: string | null | undefined;
	suggested?: boolean;
	children: ReactNode;
}): ReactNode {
	const { icon: IconEl, busy, suggested = false } = props;
	return (
		<>
			<span
				className={`flex w-5 shrink-0 justify-center ${suggested ? "" : "text-ink-soft"}`}
			>
				{/* The second line says what it waits for. */}
				{busy ? <SpinnerIcon size={20} /> : <IconEl size={20} aria-hidden />}
			</span>
			<span className="flex min-w-0 flex-col">
				<span className="font-semibold">{props.name}</span>{" "}
				<span
					className={`min-w-0 text-sm break-words ${suggested ? "" : "text-muted"}`}
				>
					{busy ? `${busy}…` : props.children}
				</span>
			</span>
		</>
	);
}

/** A large button's place, with the agent's "Suggested" on its edge: the mark's tooltip is why (decision 14). */
export function BigSlot(props: {
	/** The agent's reason, when it recommends this one. */
	why: string | null;
	children: ReactNode;
}): ReactNode {
	const { why } = props;
	return (
		<div className="relative flex min-w-0 flex-1">
			{props.children}
			{why !== null && (
				<Tooltip content={why}>
					{(trigger) => (
						<span
							{...trigger}
							role="note"
							// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus, and on a tap.
							tabIndex={0}
							// Reachable with a finger: more of it above the button than on it.
							className="absolute -top-2.5 right-3 inline-flex cursor-help items-center gap-1 rounded-full bg-ink px-2 text-[0.6875rem] leading-5 font-bold tracking-wider text-canvas uppercase before:absolute before:-inset-x-1 before:-top-3.5 before:-bottom-1.5 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
						>
							<SparkleFillIcon size={12} aria-hidden />
							Suggested
						</span>
					)}
				</Tooltip>
			)}
		</div>
	);
}

/** A large button that does something here. `off`: why it can't now; it stays focusable, so its tooltip can say so. */
export function BigButton(props: {
	icon: Icon;
	name: string;
	off?: string | null;
	busy?: string | null | undefined;
	why?: string | null;
	popup?: { open: boolean };
	onPress: () => void;
	buttonRef?: (el: HTMLButtonElement | null) => void;
	children: ReactNode;
}): ReactNode {
	const { off = null, why = null, popup } = props;
	const marked = why !== null && off === null;
	const button = (trigger?: TooltipTriggerProps) => (
		<button
			type="button"
			{...trigger}
			ref={(el) => {
				trigger?.ref(el);
				props.buttonRef?.(el);
			}}
			aria-disabled={off !== null || undefined}
			aria-busy={Boolean(props.busy) || undefined}
			aria-haspopup={popup ? "dialog" : undefined}
			aria-expanded={popup?.open}
			onClick={() => {
				if (off === null) props.onPress();
			}}
			className={`${bigButton(marked)} aria-expanded:border-accent aria-expanded:ring-1 aria-expanded:ring-accent`}
		>
			<BigFace
				icon={props.icon}
				name={props.name}
				busy={props.busy}
				suggested={marked}
			>
				{props.children}
			</BigFace>
		</button>
	);
	return (
		<BigSlot why={why}>
			{/* One element on or off, so the keyboard stays on it as it is pressed. */}
			<Tooltip content={off ?? ""} describe={off !== null} lazy={off === null}>
				{(trigger) => button(off === null ? undefined : trigger)}
			</Tooltip>
		</BigSlot>
	);
}
