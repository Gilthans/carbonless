import {
	AlertIcon,
	ArrowRightIcon,
	LockIcon,
	PersonAddIcon,
	XIcon,
} from "@primer/octicons-react";
import { useEffect, useRef, useState } from "react";
import {
	isNextEntry,
	MAX_NEXT,
	type NextPrefill,
	nextPrefill,
	type PrAttention,
	removedFrom,
	sameLogin,
} from "../../shared/attention";
import type { Person } from "../../shared/home";
import { Avatar, Sign } from "../home/PrRow";
import { Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { PersonInput } from "./PersonInput";

/** The locked author's tooltip on a reviewer's review. */
const LOCKED_TIP = "Your review hands the PR to them";
/** The author's chip on a reviewer's Pass: no GitHub act but a review puts them in. */
const DISABLED_TIP = "Hand back with a review";

const has = (list: readonly string[], login: string) =>
	list.some((x) => sameLogin(x, login));

/**
 * The Next line's value: the pre-fill for `attention` (nextPrefill), and
 * again whenever `attention` changes, until the reviewer edits it; their
 * edits stay. `reset()` takes the pre-fill again (after a send).
 */
export function useNextLine(
	attention: PrAttention | undefined,
	viewer: string,
	mode: "review" | "pass",
): {
	value: string[];
	onChange: (next: string[]) => void;
	prefill: NextPrefill | undefined;
	/** Chips taken off the line, against the pre-fill it was built from. */
	removed: string[];
	reset: () => void;
} {
	const prefill = attention ? nextPrefill(attention, viewer, mode) : undefined;
	// Unedited, the line follows the pre-fill of whatever set came last.
	const [edited, setEdited] = useState<{
		value: string[];
		built: string[];
	} | null>(null);
	const value = edited?.value ?? prefill?.logins ?? [];
	return {
		value,
		// An edit freezes the line and the pre-fill it was built from: what
		// it removed is against that, never a set that came after.
		onChange: (next) =>
			setEdited((e) => ({
				value: next,
				built: e?.built ?? prefill?.logins ?? [],
			})),
		prefill,
		removed: edited ? removedFrom(edited.built, edited.value) : [],
		reset: () => setEdited(null),
	};
}

const chipClass =
	"inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-full border border-line-strong bg-raised py-0.5 pr-0.5 pl-1 text-sm text-ink any-pointer-coarse:min-h-10";
const iconButton =
	"flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-muted hover:bg-pressed hover:text-ink focus-visible:outline-2 focus-visible:outline-accent any-pointer-coarse:h-10 any-pointer-coarse:w-10";

/**
 * Who holds the attention set after this send (CAR-47): their avatars as
 * chips, each removable but the locked ones (the author after a
 * reviewer's review), the greyed ones offered but not on it (the author
 * on a reviewer's Pass), and Add (the people picker). A spinner while the
 * set loads, never an empty line; an error says so. Logins come from
 * GitHub: React text only.
 */
export function NextLine(props: {
	attention: PrAttention | undefined;
	viewer: string;
	mode: "review" | "pass";
	value: string[];
	onChange: (next: string[]) => void;
	people: Record<string, Person>;
	/** The set couldn't be read: said, distinct from loading and from empty. */
	error?: string | null;
}) {
	const { attention, value } = props;
	const [adding, setAdding] = useState(false);
	const [typed, setTyped] = useState("");
	const addButton = useRef<HTMLButtonElement>(null);
	const wasAdding = useRef(false);
	useEffect(() => {
		if (wasAdding.current && !adding) addButton.current?.focus();
		wasAdding.current = adding;
	}, [adding]);
	const prefill = attention
		? nextPrefill(attention, props.viewer, props.mode)
		: undefined;
	const locked = prefill?.locked ?? [];
	const disabled = (prefill?.disabled ?? []).filter((d) => !has(value, d));
	const personOf = (login: string): Person =>
		props.people[login] ??
		Object.entries(props.people).find(([k]) => sameLogin(k, login))?.[1] ?? {
			login,
			avatarUrl: "",
		};
	const add = (login: string) => {
		const who = login.trim().replace(/^@/, "");
		// Never the author for a reviewer (disabled: only a review hands
		// back to them), never twice, never what can't be a login.
		const offered =
			isNextEntry(who) &&
			!has(value, who) &&
			!has(prefill?.disabled ?? [], who) &&
			!has(locked, who);
		if (offered && value.length < MAX_NEXT) {
			props.onChange([...value, who]);
		}
		setTyped("");
		setAdding(false);
	};
	const loading = !attention && !props.error;
	return (
		<fieldset
			aria-label="Next"
			aria-busy={loading || undefined}
			data-testid="next-line"
			className="m-0 min-w-0 space-y-1.5 border-0 p-0"
		>
			<div className="flex min-h-10 flex-wrap items-center gap-1.5">
				<Sign
					focusable
					label="Next"
					tip="Next: who has the turn after this"
					className="h-8 pr-1 text-label"
				>
					<ArrowRightIcon size={16} aria-hidden />
				</Sign>
				{loading && (
					<Spinner label="Loading who's next" testId="next-loading" />
				)}
				{props.error && (
					<span
						role="alert"
						className="flex min-w-0 items-center gap-1.5 text-sm text-warn"
					>
						<AlertIcon size={16} aria-hidden className="shrink-0" />
						<span className="min-w-0 break-words">{props.error}</span>
					</span>
				)}
				{attention &&
					value.map((login) => {
						const isLocked = has(locked, login);
						return (
							<span
								key={login}
								data-testid={`next-${login}`}
								className={`${chipClass} ${isLocked ? "pr-2" : ""}`}
							>
								<Avatar
									person={personOf(login)}
									size={20}
									// Plain in a chip: its frame would crowd the name.
									halo={false}
								/>
								<span className="min-w-0 truncate">{login}</span>
								{isLocked ? (
									<Sign
										focusable
										label={`${login}: ${LOCKED_TIP}`}
										tip={LOCKED_TIP}
										className="text-faint"
									>
										<LockIcon size={12} aria-hidden />
									</Sign>
								) : (
									<Tooltip content={`Remove ${login}`} describe={false}>
										{(trigger) => (
											<button
												type="button"
												{...trigger}
												aria-label={`Remove ${login}`}
												onClick={() =>
													props.onChange(
														value.filter((v) => !sameLogin(v, login)),
													)
												}
												className={iconButton}
											>
												<XIcon size={14} aria-hidden />
											</button>
										)}
									</Tooltip>
								)}
							</span>
						);
					})}
				{attention &&
					disabled.map((login) => (
						<Sign
							key={login}
							focusable
							label={`${login}: ${DISABLED_TIP}`}
							tip={DISABLED_TIP}
							testId={`next-disabled-${login}`}
							className={`${chipClass} pr-2 opacity-50`}
						>
							<Avatar
								person={personOf(login)}
								size={20}
								// Plain in a chip: its frame would crowd the name.
								halo={false}
							/>
							<span className="min-w-0 truncate">{login}</span>
						</Sign>
					))}
				{attention && value.length < MAX_NEXT && (
					<Tooltip content="Add someone" describe={false}>
						{(trigger) => (
							<button
								type="button"
								{...trigger}
								ref={(el) => {
									trigger.ref(el);
									addButton.current = el;
								}}
								aria-label="Add someone"
								aria-expanded={adding}
								onClick={() => setAdding((a) => !a)}
								className={`${iconButton} h-8 w-8 border border-dashed border-line-strong`}
							>
								<PersonAddIcon size={16} aria-hidden />
							</button>
						)}
					</Tooltip>
				)}
			</div>
			{adding && (
				<PersonInput
					value={typed}
					onChange={setTyped}
					onPick={add}
					onSubmit={add}
					onCancel={() => setAdding(false)}
					autoFocus
				/>
			)}
		</fieldset>
	);
}
