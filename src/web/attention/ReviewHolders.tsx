import { AlertIcon, PeopleIcon } from "@primer/octicons-react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { PrAttention } from "../../shared/attention";
import { Sign } from "../home/PrRow";
import { Popover, Sheet } from "../home/RowActions";
import { Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { useMedia } from "../useMedia";
import { attentionKey, useAttention } from "./attentionApi";
import { HolderAvatars } from "./HolderAvatars";
import { PassTo } from "./PassTo";

/**
 * The review page header's attention set (CAR-47): who holds the PR's
 * turn (HolderAvatars) and Pass to…, a popover with a mouse, the phone's
 * sheet on touch. A spinner while the set loads, a warning sign when it
 * can't be read; nothing for a closed PR (no one holds it). As of a
 * cutoff there is no set of then to show: nothing.
 */
export function ReviewHolders(props: {
	owner: string;
	repo: string;
	number: number;
	viewer: string;
	asOf: boolean;
}) {
	const { owner, repo, number } = props;
	const attention = useAttention(owner, repo, number, !props.asOf);
	const client = useQueryClient();
	const hover = useMedia("(hover: hover)");
	const [open, setOpen] = useState(false);
	const wrapper = useRef<HTMLSpanElement>(null);
	const button = useRef<HTMLButtonElement>(null);
	// The popover closes on Escape and on a press or focus elsewhere.
	useEffect(() => {
		if (!open || !hover) return;
		const outside = (e: Event) => {
			if (!wrapper.current?.contains(e.target as Node)) setOpen(false);
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				button.current?.focus();
				setOpen(false);
			}
		};
		document.addEventListener("pointerdown", outside);
		document.addEventListener("focusin", outside);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("pointerdown", outside);
			document.removeEventListener("focusin", outside);
			document.removeEventListener("keydown", onKey);
		};
	}, [open, hover]);
	if (props.asOf) return null;
	const set = (a: PrAttention) =>
		client.setQueryData(attentionKey(owner, repo, number), a);
	const a = attention.data;
	if (!a) {
		return (
			<span
				data-testid="review-holders"
				aria-busy={attention.isPending || undefined}
				className="flex h-5 items-center"
			>
				{attention.isError ? (
					<Sign
						focusable
						label="Couldn't read who has the turn"
						className="text-warn"
					>
						<AlertIcon size={16} aria-hidden />
					</Sign>
				) : (
					<Spinner label="Loading who has the turn" size={14} />
				)}
			</span>
		);
	}
	if (a.state !== "OPEN") return null;
	const pass = (
		<PassTo
			owner={owner}
			repo={repo}
			number={number}
			attention={a}
			people={{}}
			viewer={props.viewer}
			onAnswer={set}
			onDone={() => setOpen(false)}
		/>
	);
	return (
		<span
			ref={wrapper}
			data-testid="review-holders"
			// The 40px taps overflow the text line (negative margins): the
			// header keeps its height, so nothing under it moves.
			className="relative -my-2.5 flex min-w-0 items-center gap-1.5"
		>
			<HolderAvatars holders={a.holders} people={{}} viewer={props.viewer} />
			<Tooltip content="Pass to…" describe={false}>
				{(trigger) => (
					<button
						type="button"
						{...trigger}
						ref={(el) => {
							trigger.ref(el);
							button.current = el;
						}}
						aria-label="Pass to…"
						aria-haspopup="dialog"
						aria-expanded={open}
						onClick={() => setOpen((o) => !o)}
						className="flex h-7 w-7 items-center justify-center rounded-md text-muted any-pointer-coarse:h-10 any-pointer-coarse:w-10 hover:bg-pressed hover:text-ink focus-visible:outline-2 focus-visible:outline-accent aria-expanded:bg-pressed aria-expanded:text-ink"
					>
						<PeopleIcon size={16} aria-hidden />
					</button>
				)}
			</Tooltip>
			{hover ? (
				open && <Popover label="Pass to…">{pass}</Popover>
			) : (
				<Sheet full open={open} title="Pass to…" onClose={() => setOpen(false)}>
					{pass}
				</Sheet>
			)}
		</span>
	);
}
