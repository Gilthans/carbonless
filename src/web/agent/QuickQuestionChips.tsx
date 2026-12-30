import {
	AlertIcon,
	ChevronDownIcon,
	ChevronUpIcon,
	PencilIcon,
} from "@primer/octicons-react";
import { useQuery } from "@tanstack/react-query";
import { Link, useRouter } from "@tanstack/react-router";
import { useId, useLayoutEffect, useRef, useState } from "react";
import {
	type QuestionList,
	questionListAnchor,
} from "../../shared/quickQuestions";
import { SkeletonBar, Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { questionsQuery } from "./questionsApi";
import { chipText } from "./quickQuestions";
import { splitCall } from "./skills";

/**
 * The chip row with its data (CAR-204): `list`'s questions as crb has
 * them (null: which list applies isn't known yet), and the pen to Global
 * settings at the row's end, shown at once, whatever the list's state
 * (an emptied list leaves only the pen, so the way back is never lost).
 */
export function OneTapQuestions(props: {
	list: QuestionList | null;
	onPick: (question: string) => void;
}) {
	const read = useQuery(questionsQuery);
	const questions =
		props.list === null || !read.data ? null : read.data.lists[props.list];
	return (
		<div
			data-testid="agent-one-tap"
			className="flex min-w-0 items-start gap-1.5"
		>
			<div className="min-w-0 flex-1">
				{/* Only a read that never answered: a failed refetch keeps the chips. */}
				{read.isError && !read.data && props.list !== null ? (
					<p
						role="alert"
						data-testid="agent-quick-questions-error"
						className="flex min-h-10 flex-wrap items-center gap-x-2 text-xs text-bad"
					>
						<AlertIcon size={14} aria-hidden className="shrink-0" />
						Questions didn't load
						<button
							type="button"
							onClick={() => void read.refetch()}
							onMouseDown={(e) => e.preventDefault()}
							className="flex h-10 items-center rounded-md px-2 font-semibold text-link hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
						>
							Retry
						</button>
					</p>
				) : (
					<QuickQuestionChips questions={questions} onPick={props.onPick} />
				)}
			</div>
			<EditQuestionsPen list={props.list} />
		</div>
	);
}

const PEN_LABEL = "Edit one-tap questions";

/**
 * The pen to Global settings at `list`'s block (the section, while which
 * list applies isn't known): the router's link, or a plain one where no
 * router runs (component tests). 32px to see, 40px to tap.
 */
function EditQuestionsPen(props: { list: QuestionList | null }) {
	const router = useRouter({ warn: false }) as ReturnType<
		typeof useRouter
	> | null;
	const hash = props.list ? questionListAnchor(props.list) : "one-tap";
	const className =
		"group flex h-10 w-10 shrink-0 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-accent";
	const icon = (
		<span className="flex h-8 w-8 items-center justify-center rounded-full text-muted group-hover:bg-overlay group-hover:text-ink">
			<PencilIcon size={16} aria-hidden />
		</span>
	);
	return (
		<Tooltip content={PEN_LABEL} describe={false}>
			{(trigger) =>
				router ? (
					<Link
						{...trigger}
						to="/settings"
						hash={hash}
						data-testid="agent-quick-questions-edit"
						aria-label={PEN_LABEL}
						className={className}
					>
						{icon}
					</Link>
				) : (
					<a
						{...trigger}
						href={`/settings#${hash}`}
						data-testid="agent-quick-questions-edit"
						aria-label={PEN_LABEL}
						className={className}
					>
						{icon}
					</a>
				)
			}
		</Tooltip>
	);
}

/**
 * A question's text: a leading `/name` (a skill call, CAR-251's name
 * pattern) as the skill pill, as a sent message shows it; the rest plain.
 * React text only: a question is the reviewer's text, never HTML.
 */
export function QuestionText(props: { text: string }) {
	const call = splitCall(props.text);
	if (!call) return props.text;
	const head = `/${call.command}`;
	return (
		<>
			<span
				data-testid="skill-pill"
				className="rounded-full bg-accent/15 px-1.5 py-px font-mono text-accent"
			>
				{head}
			</span>
			{props.text.slice(head.length)}
		</>
	);
}

/**
 * One-tap questions above an Ask agent box (quickQuestions.ts): a tap puts
 * the question in the box (`onPick`), never sends. A question too long for
 * one line shows one line with an ellipsis and a chevron (Show more) that
 * unfolds it, without picking it (the owner, 2026-11-18: "You don't have to
 * click it to select the prompt, but you should be able to, to see what it
 * is exactly before picking"). The chip's name is the whole question,
 * truncated or not. While it isn't known which questions apply
 * (`questions` null), a spinner and chip-shaped skeletons hold their
 * place, never the wrong list.
 */
/** Skeleton chips: four, the drawer's default lists' length (CAR-540). */
const SKELETON_WIDTHS = ["w-40", "w-64", "w-56", "w-48"];

export function QuickQuestionChips(props: {
	questions: readonly string[] | null;
	onPick: (question: string) => void;
}) {
	if (props.questions?.length === 0) return null;
	if (props.questions === null) {
		// As tall as the list it stands for (a one-line chip per row at
		// most, 40px: the chip's edge is a ring, no border), so nothing
		// moves when it arrives.
		return (
			<div
				data-testid="agent-quick-questions-loading"
				aria-busy="true"
				className="relative flex flex-col gap-1.5"
			>
				{SKELETON_WIDTHS.map((w) => (
					<div key={w} className="flex min-h-10 items-center">
						<SkeletonBar className={`h-8 ${w} max-w-full rounded-full`} />
					</div>
				))}
				<Spinner
					label="Loading suggested questions"
					size={14}
					className="absolute top-3 right-1"
				/>
			</div>
		);
	}
	return (
		<ul
			data-testid="agent-quick-questions"
			aria-label="Suggested questions"
			className="flex min-w-0 flex-wrap gap-1.5"
		>
			{props.questions.map((q) => (
				<QuestionChip key={q} question={q} onPick={props.onPick} />
			))}
		</ul>
	);
}

/**
 * What the chevron takes from the text while it shows: its 40px less the
 * 12px end padding the text gives up for it.
 */
const CHEVRON_ROOM = 28;

/**
 * Whether `el`'s one line cuts its text off, measured as if the chevron
 * weren't there (`withChevron`: it is, so its room counts as free), so a
 * chip that fits once unfolded and resized never stays cut. A pixel's
 * rounding is no cut. Tests stand in for the widths: jsdom has no layout.
 */
function overflows(el: HTMLElement, withChevron: boolean): boolean {
	const free = el.clientWidth + (withChevron ? CHEVRON_ROOM : 0);
	return el.scrollWidth - free > 1;
}

function QuestionChip(props: {
	question: string;
	onPick: (question: string) => void;
}) {
	const text = useRef<HTMLSpanElement>(null);
	const textId = useId();
	const [cut, setCut] = useState(false);
	const cutNow = useRef(false);
	const [expanded, setExpanded] = useState(false);
	// Measured on one line only (unfolded, it wraps and never overflows), on
	// every resize: a chip can be cut on a phone and fit on a desktop.
	useLayoutEffect(() => {
		const el = text.current;
		if (!el || expanded) return;
		const measure = () => {
			cutNow.current = overflows(el, cutNow.current);
			setCut(cutNow.current);
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	}, [expanded]);
	const label = expanded ? "Show less" : "Show more";
	// One line: newlines show as spaces; a tap puts the question in whole.
	const shown = chipText(props.question);
	return (
		<li
			className={`flex min-w-0 max-w-full items-start rounded-[20px] bg-agent/60 text-xs leading-snug text-ink-soft ring-1 ring-agent-edge ring-inset hover:bg-agent hover:ring-agent-ink ${expanded ? "" : "min-h-10"}`}
		>
			<button
				type="button"
				data-testid="agent-quick-question"
				onClick={() => props.onPick(props.question)}
				// The box keeps focus (no phone keyboard bounce), as Ask and Send do.
				onMouseDown={(e) => e.preventDefault()}
				className={`flex min-h-10 min-w-0 flex-1 items-center rounded-[20px] py-1.5 pl-3 text-left hover:text-ink focus-visible:outline-2 focus-visible:outline-accent ${cut || expanded ? "pr-0" : "pr-3"}`}
			>
				<span
					ref={text}
					id={textId}
					data-testid="agent-quick-question-text"
					className={`min-w-0 ${expanded ? "break-words" : "truncate"}`}
				>
					<QuestionText text={shown} />
				</span>
			</button>
			{(cut || expanded) && (
				<Tooltip content={label} describe={false} dismissKey={expanded}>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							data-testid="agent-quick-question-more"
							aria-label={label}
							aria-expanded={expanded}
							aria-controls={textId}
							onClick={() => setExpanded(!expanded)}
							// Unfolding only reads: the box keeps focus, as a pick does.
							onMouseDown={(e) => e.preventDefault()}
							className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-ink-soft hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
						>
							{expanded ? (
								<ChevronUpIcon size={16} aria-hidden />
							) : (
								<ChevronDownIcon size={16} aria-hidden />
							)}
						</button>
					)}
				</Tooltip>
			)}
		</li>
	);
}
