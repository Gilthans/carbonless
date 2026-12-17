import { BookIcon, GearIcon, ToolsIcon } from "@primer/octicons-react";
import { Link, useRouter } from "@tanstack/react-router";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { FiligreeLabel } from "./brand/Filigree";
import { VIEW_KEYS } from "./files/viewShortcuts";
import { ScissorsIcon } from "./ScissorsIcon";
import { Keys, useOpenShortcutsHelp } from "./shortcuts";
import { Tooltip, TooltipLayer, type TooltipTriggerProps } from "./Tooltip";
import { NOT_PHONE, useMedia } from "./useMedia";
import {
	advanced,
	chaptersOn,
	ignoreWhitespace,
	showInvisibles,
	sideBySide,
} from "./viewSettings";

/**
 * One on/off setting: a switch row, the whole row its 40px+ target. `keys`
 * (its shortcut, desktop only) shows as caps after the label, out of its name.
 */
function SwitchRow(props: {
	label: string;
	keys?: string;
	icon?: ReactNode;
	/** Shown on hover and focus. */
	tooltip?: string;
	checked: boolean;
	onChange: (next: boolean) => void;
}) {
	const row = (trigger: Partial<TooltipTriggerProps>) => (
		<button
			type="button"
			role="switch"
			{...trigger}
			aria-checked={props.checked}
			onClick={() => props.onChange(!props.checked)}
			className="flex min-h-11 w-full items-center justify-between gap-4 rounded-md px-2 text-left text-sm text-ink hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
		>
			<span className="flex min-w-0 items-center gap-2">
				{props.icon}
				{props.label}
				{props.keys && (
					<span aria-hidden>
						<Keys keys={props.keys} />
					</span>
				)}
			</span>
			<span
				aria-hidden
				className={`relative h-5 w-9 shrink-0 rounded-full border transition-colors motion-reduce:transition-none ${
					props.checked
						? "border-accent bg-accent"
						: "border-line-strong bg-pressed"
				}`}
			>
				<span
					className={`absolute top-0.5 h-3.5 w-3.5 rounded-full transition-[left] motion-reduce:transition-none ${
						props.checked ? "left-[1.125rem] bg-canvas" : "left-0.5 bg-muted"
					}`}
				/>
			</span>
		</button>
	);
	return props.tooltip ? (
		<Tooltip content={props.tooltip}>{(trigger) => row(trigger)}</Tooltip>
	) : (
		row({})
	);
}

/** A keyboard, in the octicons' 16px style (they have none). */
function KeyboardIcon() {
	return (
		<svg
			aria-hidden
			viewBox="0 0 16 16"
			width={16}
			height={16}
			fill="currentColor"
			className="shrink-0"
		>
			<path d="M1.75 3h12.5c.966 0 1.75.784 1.75 1.75v6.5A1.75 1.75 0 0 1 14.25 13H1.75A1.75 1.75 0 0 1 0 11.25v-6.5C0 3.784.784 3 1.75 3Zm0 1.5a.25.25 0 0 0-.25.25v6.5c0 .138.112.25.25.25h12.5a.25.25 0 0 0 .25-.25v-6.5a.25.25 0 0 0-.25-.25ZM3 6h1.5v1.5H3Zm2.75 0h1.5v1.5h-1.5ZM8.5 6H10v1.5H8.5Zm2.75 0h1.5v1.5h-1.5ZM4.5 9h7v1.5h-7Z" />
		</svg>
	);
}

/** The settings themselves; more rows go here. The diff rows' keys show on a desktop (a phone has no shortcuts). */
function SettingsList({ phone }: { phone: boolean }) {
	const invisibles = showInvisibles.use();
	const whitespace = ignoreWhitespace.use();
	const split = sideBySide.use();
	const adv = advanced.use();
	const chapters = chaptersOn.use();
	return (
		<div className="space-y-1">
			<SwitchRow
				label="Show hidden characters"
				keys={phone ? undefined : VIEW_KEYS.showInvisibles}
				checked={invisibles}
				onChange={showInvisibles.set}
			/>
			<SwitchRow
				label="Ignore whitespace"
				keys={phone ? undefined : VIEW_KEYS.ignoreWhitespace}
				checked={whitespace}
				onChange={ignoreWhitespace.set}
			/>
			<SwitchRow
				label="Side by side"
				keys={phone ? undefined : VIEW_KEYS.sideBySide}
				checked={split}
				onChange={sideBySide.set}
			/>
			<SwitchRow
				label="Enable Advanced Features"
				icon={<ScissorsIcon />}
				tooltip="This enables features you usually won't use, and clutter the UX, but instead delegate to your AI, e.g. splitting clusters manually"
				checked={adv}
				onChange={advanced.set}
			/>
			<SwitchRow
				label="Chapters"
				icon={<BookIcon />}
				tooltip="Read the PR by the chapters your agent split it into"
				checked={chapters}
				onChange={chaptersOn.set}
			/>
		</div>
	);
}

/** The popover API (the top layer for a non-modal popup); jsdom has none. */
const popoverSupported = () =>
	typeof HTMLElement !== "undefined" &&
	typeof HTMLElement.prototype.showPopover === "function";

/**
 * The row to Global settings (`/settings`): the router's link, or a plain
 * one where no router runs (component tests of the pages around it).
 */
function GlobalSettingsLink(props: { onClick: () => void; className: string }) {
	const router = useRouter({ warn: false }) as ReturnType<
		typeof useRouter
	> | null;
	const content = (
		<>
			<ToolsIcon aria-hidden className="shrink-0" />
			Global settings
		</>
	);
	return router ? (
		<Link to="/settings" onClick={props.onClick} className={props.className}>
			{content}
		</Link>
	) : (
		<a href="/settings" onClick={props.onClick} className={props.className}>
			{content}
		</a>
	);
}

const ROW =
	"flex min-h-11 w-full items-center gap-2 rounded-md px-2 text-left text-sm text-ink hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent";

/**
 * The gear in the app bar's last row (so it stays in the compact sticky
 * header): a popover under it, a bottom sheet on a phone. Closed by the gear,
 * Escape from anywhere, a click or focus outside (the backdrop on a phone).
 * On a review its rows are the diff's switches, Keyboard shortcuts and
 * Global settings; `review={false}` (Home) has Global settings alone.
 */
export function Settings({ review = true }: { review?: boolean } = {}) {
	const [open, setOpen] = useState(false);
	const phone = !useMedia(NOT_PHONE);
	const dialog = useRef<HTMLDialogElement>(null);
	// The dialog as state too: its tooltips render inside it (the top layer).
	const [layer, setLayer] = useState<HTMLDialogElement | null>(null);
	const wrapper = useRef<HTMLDivElement>(null);
	const button = useRef<HTMLButtonElement>(null);
	const titleId = useId();
	const dialogId = useId();
	const openHelp = useOpenShortcutsHelp();
	// The popover is in the top layer (over the header's own stacking, so
	// over anything floating on the page, like the find bar), placed under
	// the gear and following it while the header scrolls.
	const layered = !phone && popoverSupported();
	useEffect(() => {
		const d = dialog.current;
		if (!d) return;
		if (layered && d.matches(":popover-open")) d.hidePopover();
		if (d.open) {
			if (typeof d.close === "function") d.close();
			else d.removeAttribute("open");
		}
		if (!open) return;
		let frame = 0;
		const place = () => {
			frame = 0;
			const gear = button.current?.getBoundingClientRect();
			if (!gear) return;
			d.style.top = `${gear.bottom + 4}px`;
			d.style.right = `${document.documentElement.clientWidth - gear.right}px`;
		};
		const schedule = () => {
			if (!frame) frame = requestAnimationFrame(place);
		};
		if (phone && typeof d.showModal === "function") d.showModal();
		else if (layered) {
			place();
			d.showPopover();
			window.addEventListener("scroll", schedule, { passive: true });
			window.addEventListener("resize", schedule);
		} else if (typeof d.show === "function") d.show();
		else d.setAttribute("open", "");
		d.querySelector<HTMLElement>("[role=switch], a[href]")?.focus();
		return () => {
			cancelAnimationFrame(frame);
			window.removeEventListener("scroll", schedule);
			window.removeEventListener("resize", schedule);
		};
	}, [open, phone, layered]);
	// A popover closes on a click or focus anywhere else, and on Escape
	// wherever focus is (back to the gear). The sheet is modal: its own
	// Escape, backdrop and Close do it.
	useEffect(() => {
		if (!open || phone) return;
		const outside = (event: Event) => {
			if (!wrapper.current?.contains(event.target as Node)) setOpen(false);
		};
		const onEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			setOpen(false);
			button.current?.focus();
		};
		document.addEventListener("pointerdown", outside);
		document.addEventListener("focusin", outside);
		document.addEventListener("keydown", onEscape);
		return () => {
			document.removeEventListener("pointerdown", outside);
			document.removeEventListener("focusin", outside);
			document.removeEventListener("keydown", onEscape);
		};
	}, [open, phone]);
	const close = () => {
		setOpen(false);
		button.current?.focus();
	};
	return (
		<div ref={wrapper} className="relative shrink-0">
			<Tooltip content="Settings" describe={false}>
				{(trigger) => (
					<button
						type="button"
						{...trigger}
						ref={(el) => {
							button.current = el;
							trigger.ref(el);
						}}
						aria-label="Settings"
						aria-haspopup="dialog"
						aria-controls={dialogId}
						aria-expanded={open}
						onClick={() => setOpen((o) => !o)}
						className="flex h-10 w-10 items-center justify-center rounded-md text-ink-soft transition-colors hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent aria-expanded:bg-overlay aria-expanded:text-ink motion-reduce:transition-none"
					>
						<GearIcon aria-hidden />
					</button>
				)}
			</Tooltip>
			<dialog
				ref={(el) => {
					dialog.current = el;
					setLayer(el);
				}}
				id={dialogId}
				popover={layered ? "manual" : undefined}
				aria-labelledby={titleId}
				data-testid="settings"
				onClose={() => setOpen(false)}
				onCancel={(event) => {
					event.preventDefault();
					close();
				}}
				onKeyDown={(event) => {
					// The popover's Escape is the document's (above).
					if (phone && event.key === "Escape") {
						event.preventDefault();
						close();
					}
				}}
				onClick={(event) => {
					// A click on the sheet's backdrop lands on the dialog itself.
					if (phone && event.target === dialog.current) close();
				}}
				className={
					phone
						? "m-0 mt-auto max-h-[85dvh] w-full max-w-none rounded-t-2xl border-t border-edge bg-surface p-0 text-ink shadow-sheet backdrop:bg-canvas/70 backdrop:backdrop-blur-[2px]"
						: layered
							? "fixed bottom-auto left-auto m-0 w-72 rounded-lg border border-edge bg-surface p-0 text-ink shadow-float"
							: "absolute top-full right-0 left-auto z-40 m-0 mt-1 w-72 rounded-lg border border-edge bg-surface p-0 text-ink shadow-float"
				}
			>
				<div className="flex items-center justify-between border-b border-line py-1 pr-1 pl-4">
					<h2
						id={titleId}
						className="min-w-0 flex-1 text-xs font-semibold tracking-[0.18em] text-label uppercase"
					>
						<FiligreeLabel label="Settings" />
					</h2>
					{phone && (
						<button
							type="button"
							onClick={close}
							className="h-10 rounded-md px-3 text-sm font-medium hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
						>
							Close
						</button>
					)}
				</div>
				<TooltipLayer.Provider value={layer}>
					<div className={phone ? "px-2 pt-2 pb-6" : "p-2"}>
						{review && <SettingsList phone={phone} />}
						{review && !phone && (
							<button
								type="button"
								onClick={() => {
									close();
									openHelp();
								}}
								className={`mt-1 ${ROW}`}
							>
								<KeyboardIcon />
								Keyboard shortcuts
							</button>
						)}
						<GlobalSettingsLink
							onClick={() => setOpen(false)}
							className={review ? `mt-1 ${ROW}` : ROW}
						/>
					</div>
				</TooltipLayer.Provider>
			</dialog>
		</div>
	);
}
