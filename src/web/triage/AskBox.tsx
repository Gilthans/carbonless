import { CommentIcon, PlusIcon } from "@primer/octicons-react";
import { useQuery } from "@tanstack/react-query";
import {
	type KeyboardEvent,
	type ReactNode,
	useEffect,
	useLayoutEffect,
	useRef,
} from "react";
import type { TriageView } from "../../shared/triage";
import { overviewQuery, sessionQuery } from "../api";
import { useAttention } from "../attention/attentionApi";
import { isPreviewKey, PreviewToggle } from "../CommentPreview";
import { SkeletonBar } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { Avatar, ViewerAvatar } from "../threads/people";
import { NOT_PHONE, useMedia } from "../useMedia";
import { AddBack } from "./AddBack";
import { AskBubble, NewAskBubble } from "./AskBubble";
import { AsksPreview } from "./AsksPreview";
import {
	ASK_BOX,
	addTyped,
	asksToPost,
	askTarget,
	COMPOSER,
	pageAsks,
} from "./asks";
import { CARD, SECTION_LABEL } from "./Dimensions";
import { fieldKey, useFieldEdits } from "./fieldEdits";
import { useFocusAfterRemoval } from "./removal";
import { triageHead } from "./triageHead";
import type { Triage } from "./useTriage";

const TITLE = "Ask the author";
/** As tall as the empty box that adds an ask. */
const COMPOSER_HEIGHT = "min-h-15";

/** Who the asks go to, once the PR is read. */
function useAuthor(): {
	login?: string;
	avatarUrl?: string;
	you: boolean;
	/** The PR couldn't be read (the page says so): nobody to name. */
	failed: boolean;
} {
	const { data: overview, isError: failed } = useQuery({
		...overviewQuery,
		enabled: false,
	});
	const pr = useQuery({ ...sessionQuery, enabled: false }).data?.pr;
	// The page header asks: here only what it knows.
	const people = useAttention(
		pr?.owner ?? "",
		pr?.repo ?? "",
		pr?.number ?? 0,
		false,
	).data?.people;
	const login = overview?.author;
	if (!login) return { you: false, failed };
	const url = people?.[login.toLowerCase()]?.avatarUrl;
	return {
		login,
		...(url ? { avatarUrl: url } : {}),
		you: overview.youAuthor,
		failed,
	};
}

function SentTo({ author }: { author: ReturnType<typeof useAuthor> }) {
	return (
		<p className="flex min-h-7 flex-wrap items-center gap-x-1.5 gap-y-1 text-sm text-muted">
			<CommentIcon size={16} aria-hidden className="shrink-0" />
			Will be sent to
			{author.login ? (
				<span className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-line bg-raised py-0.5 pr-2.5 pl-1 font-semibold text-ink">
					<Avatar
						login={author.login}
						{...(author.avatarUrl ? { url: author.avatarUrl } : {})}
					/>
					<span className="min-w-0 truncate">{author.login}</span>
				</span>
			) : author.failed ? (
				<span className="font-semibold text-ink">the author</span>
			) : (
				<span aria-busy="true" className="inline-flex">
					<span className="sr-only">the author, loading</span>
					<SkeletonBar className="w-24" />
				</span>
			)}
			<span className="max-sm:hidden">as comments</span>
		</p>
	);
}

/**
 * Ask the author (CAR-604, decisions 16 to 18): what Send Back and Prepare
 * For Review post, as the reviewer's own comments. Each is edited and
 * removed in place, the box at the end adds one, and Preview shows the
 * review as GitHub will. Nothing here posts.
 */
export function AskBox(props: {
	view: TriageView;
	triage: Triage | null;
}): ReactNode {
	const { view, triage } = props;
	const { asks, analysis } = view;
	const store = useFieldEdits();
	const session = useQuery({ ...sessionQuery, enabled: false }).data;
	const author = useAuthor();
	const root = useRef<HTMLElement>(null);
	const write = useRef<HTMLDivElement>(null);
	const preview = useRef<HTMLElement>(null);
	useEffect(() => {
		for (const k of asks) if (!k.addBack) store.seenAsks.set(k.id, k);
	}, [asks, store]);
	const shown = pageAsks(store, asks);
	const added = store.newAsks.waiting(asks);
	const toPost = asksToPost(store, asks);
	const back = asks.filter((k) => k.addBack);
	const previewing = store.previewing && toPost.length > 0;
	const focus = useFocusAfterRemoval(
		new Set(asks.map((k) => k.id)),
		root,
		(el, { index }) => {
			const rows = [...el.querySelectorAll<HTMLElement>("[data-ask]")];
			return (
				rows[Math.min(index, rows.length - 1)]?.querySelector<HTMLElement>(
					"[data-ask-remove]",
				) ?? el.querySelector<HTMLElement>("[data-ask-composer]")
			);
		},
	);
	const choose = (mode: "write" | "preview") => {
		const on = document.activeElement;
		// What is being typed is saved first, as by any press elsewhere.
		if (on instanceof HTMLElement && write.current?.contains(on)) on.blur();
		store.preview(mode === "preview");
	};
	const onKeyDown = (e: KeyboardEvent) => {
		if (toPost.length === 0 || !isPreviewKey(e)) return;
		e.preventDefault();
		e.stopPropagation();
		choose(previewing ? "write" : "preview");
		setTimeout(() => {
			if (previewing) {
				root.current
					?.querySelector<HTMLElement>("[data-ask-composer]")
					?.focus();
			} else preview.current?.focus();
		}, 0);
	};
	// Nothing to read, and nothing can be written.
	if (!triage && shown.length === 0) return null;
	return (
		<section
			ref={root}
			aria-label={TITLE}
			data-ask-box=""
			tabIndex={-1}
			onKeyDown={onKeyDown}
			className={`${CARD} min-w-0 space-y-3 outline-none focus-visible:outline-2 focus-visible:outline-accent`}
		>
			<div>
				<div className="flex min-h-10 items-center gap-2">
					<h3 className={`min-w-0 flex-1 ${SECTION_LABEL}`}>
						{TITLE}
						{toPost.length > 0 && (
							<span className="ml-2 font-semibold tracking-normal text-muted">
								{toPost.length}
							</span>
						)}
					</h3>
					<PreviewToggle
						mode={previewing ? "preview" : "write"}
						onChange={choose}
						words
						unseen={toPost.length === 0}
					/>
				</div>
				<SentTo author={author} />
			</div>
			<div ref={write} hidden={previewing} className="space-y-2.5">
				{(shown.length > 0 || added.length > 0) && (
					<ul className="space-y-2.5">
						{shown.map((ask, index) => (
							<AskBubble
								key={ask.id}
								ask={ask}
								lowers={analysis?.dimensions.find(
									(d) => d.id === ask.dimension,
								)}
								triage={triage}
								onRemoving={() =>
									focus.onRemoving({
										list: ASK_BOX,
										id: ask.id,
										index,
										kept: ask.older === true,
									})
								}
								onRemoved={() => focus.onRemoved(ask.id)}
								onRemoveFailed={() => focus.onRemoveFailed(ask.id)}
							/>
						))}
						{added.map((ask) => (
							<NewAskBubble
								key={ask.key}
								ask={ask}
								onAgain={() => {
									if (triage) store.newAsks.again(ask.key, asks, triage.edit);
								}}
								onDrop={() => store.newAsks.drop(ask.key)}
							/>
						))}
					</ul>
				)}
				{back.map((k) => (
					<AddBack
						key={k.id}
						target={askTarget(k.id)}
						title={k.text.value}
						why={k.addBack?.why ?? ""}
						triage={triage}
						list={ASK_BOX}
					/>
				))}
				{triage && (
					<Composer author={author.login} view={view} triage={triage} />
				)}
			</div>
			{previewing && (
				<section
					ref={preview}
					aria-label="Preview"
					// biome-ignore lint/a11y/noNoninteractiveTabindex: where the shortcut's focus goes.
					tabIndex={0}
					className="overflow-hidden rounded-lg border border-line outline-none focus-visible:outline-2 focus-visible:outline-accent"
				>
					<p className="flex items-center gap-1.5 border-b border-line bg-raised px-3 py-2 text-sm text-muted">
						<ViewerAvatar />
						<b className="font-semibold text-ink">you</b>
						{author.you ? "commented" : "requested changes"} · now
					</p>
					<AsksPreview asks={toPost} head={triageHead(view, session)} />
				</section>
			)}
		</section>
	);
}

/** The box at the end, which adds an ask: Enter or the + button. */
function Composer(props: {
	author: string | undefined;
	view: TriageView;
	triage: Triage;
}): ReactNode {
	const { view, triage } = props;
	const store = useFieldEdits();
	const wide = useMedia(NOT_PHONE);
	const box = useRef<HTMLTextAreaElement>(null);
	const key = fieldKey(COMPOSER, "text");
	const { draft, error } = store.get(key);
	const typed = String(draft ?? "");
	const who = props.author ?? "the author";
	const add = () => {
		addTyped(store, view.asks, triage);
		box.current?.focus();
	};
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-measured as the text changes.
	useLayoutEffect(() => {
		const el = box.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${el.scrollHeight}px`;
	}, [typed]);
	const blank = typed.trim() === "";
	return (
		<div data-ask="new" className="space-y-1">
			<div
				className={`flex ${COMPOSER_HEIGHT} min-w-0 items-end gap-2 rounded-lg border border-line-strong bg-canvas py-2 pr-2 pl-3 focus-within:border-accent focus-within:ring-1 focus-within:ring-accent`}
			>
				<textarea
					ref={box}
					data-ask-composer=""
					aria-label={`Ask ${who} for something else`}
					aria-invalid={error ? true : undefined}
					placeholder={wide ? `Ask ${who} for something else…` : `Ask ${who}…`}
					rows={1}
					value={typed}
					onChange={(e) =>
						store.set(key, { draft: e.target.value || null, error: null })
					}
					onKeyDown={(e) => {
						if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
						e.preventDefault();
						add();
					}}
					className="block max-h-60 min-h-10 min-w-0 flex-1 resize-none self-start bg-transparent py-1 text-sm leading-5 text-ink outline-none placeholder:text-faint"
				/>
				<Tooltip content="Add to the list" describe={false} lazy>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label="Add to the list"
							aria-disabled={blank || undefined}
							onClick={add}
							className="flex size-10 shrink-0 items-center justify-center rounded-md border border-line-strong text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent aria-disabled:opacity-50"
						>
							<PlusIcon size={16} aria-hidden />
						</button>
					)}
				</Tooltip>
			</div>
			{error && (
				<p role="alert" className="text-sm break-words text-bad">
					{error}
				</p>
			)}
		</div>
	);
}

/** The box's place while the triage is read, as tall as an empty one: the buttons under it stay where they are. */
export function AskBoxSkeleton(): ReactNode {
	const author = useAuthor();
	return (
		<div aria-busy="true" className={`${CARD} space-y-3`}>
			<p className="sr-only">Loading the asks</p>
			<div>
				<div className="flex min-h-10 items-center">
					<p className={SECTION_LABEL}>{TITLE}</p>
				</div>
				<SentTo author={author} />
			</div>
			<div
				className={`flex ${COMPOSER_HEIGHT} items-start rounded-lg border border-line bg-canvas px-3 py-4`}
			>
				<SkeletonBar className="w-1/3" />
			</div>
		</div>
	);
}
