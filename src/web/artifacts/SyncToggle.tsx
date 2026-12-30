import {
	AlertIcon,
	CloudIcon,
	CloudOfflineIcon,
	type Icon,
} from "@primer/octicons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { type ArtifactSync, displayLabel } from "../../shared/artifacts";
import { imageTypeOf } from "../../shared/imageTypes";
import { ARTIFACTS_KEY, postArtifactSync } from "../api";
import { ConfirmPopover } from "../ConfirmPopover";
import { SpinnerIcon } from "../Spinner";
import { Tooltip } from "../Tooltip";

/**
 * A review artifact's sync with the PR's GitHub artifacts (CAR-613), in its
 * file header's icon slot. A toggle in one fixed box, showing exactly one
 * of: off (grey; a click asks first, as the file becomes visible to
 * everyone who can see the PR), on and in sync (full colour), pushing (the
 * shared spinner, in place: nothing moves), failed (an alert, its
 * reason in the tooltip; yellow while it is tried again on its own) and
 * changed on GitHub (an alert: GitHub's newer text, not overwritten). Turning
 * it off asks nothing. An import from GitHub is on and locked; a file that
 * can't sync (not Markdown or an image GitHub takes, as someone else,
 * read-only) says why, disabled.
 */

type Look = {
	icon: Icon | "spinner";
	label: string;
	tone: string;
	/** What a click does: turn on (after the confirm), off, or nothing. */
	click: "on" | "off" | null;
	state: string;
};

/** What the toggle shows and does, from the server's state and the click under way. */
export function syncLook(props: {
	sync: ArtifactSync | undefined;
	imported: boolean;
	writable: boolean;
	/** A toggle under way: true turning on, false off. */
	turning: boolean | null;
	/** The last toggle's refusal (a name GitHub can't take, gone offline). */
	refused: string | null;
}): Look {
	const { sync } = props;
	if (props.imported) {
		return {
			icon: CloudIcon,
			label: "From GitHub: always synced",
			tone: "text-accent",
			click: null,
			state: "locked",
		};
	}
	if (!props.writable) {
		return {
			icon: CloudOfflineIcon,
			label: "Read-only here: can't sync to GitHub",
			tone: "text-faint",
			click: null,
			state: "read-only",
		};
	}
	if (!sync) {
		return {
			icon: CloudOfflineIcon,
			label: "Another reviewer's: not synced",
			tone: "text-faint",
			click: null,
			state: "other",
		};
	}
	const name = sync.name ? ` as "${displayLabel(sync.name)}"` : "";
	if (props.turning !== null) {
		return {
			icon: "spinner",
			label: props.turning
				? "Sync to GitHub: turning on"
				: "Sync to GitHub: turning off",
			tone: "",
			click: null,
			state: "pushing",
		};
	}
	if (props.refused) {
		return {
			icon: AlertIcon,
			label: `Couldn't sync: ${displayLabel(props.refused, 160)}`,
			tone: "text-bad",
			click: sync.state === "off" ? "on" : "off",
			state: "failed",
		};
	}
	switch (sync.state) {
		case "unsupported":
			return {
				icon: CloudOfflineIcon,
				label: `Can't sync: ${displayLabel(sync.reason, 160)}`,
				tone: "text-faint",
				click: null,
				state: "unsupported",
			};
		case "off":
			return {
				icon: CloudOfflineIcon,
				label: "Sync to GitHub: off",
				tone: "text-faint",
				click: "on",
				state: "off",
			};
		case "pushing":
			return {
				icon: "spinner",
				label: `Sync to GitHub: pushing${name}`,
				tone: "",
				click: "off",
				state: "pushing",
			};
		case "ok":
			return {
				icon: CloudIcon,
				label: `Synced to GitHub${name}${sync.agentNewer ? "; your agent's newer version isn't sent" : ""}`,
				tone: "text-accent",
				click: "off",
				state: "on",
			};
		case "changed":
			return {
				icon: AlertIcon,
				label: `Changed on GitHub${name}: kept until your next version`,
				tone: "text-warn",
				click: "off",
				state: "changed",
			};
		case "failed":
			return {
				icon: AlertIcon,
				label: `Sync to GitHub failed: ${displayLabel(sync.reason, 160)}`,
				tone: sync.retrying ? "text-warn" : "text-bad",
				click: "off",
				state: "failed",
			};
	}
}

export function SyncToggle(props: {
	sync: ArtifactSync | undefined;
	/** An import from GitHub: on, and can't be turned off. */
	imported: boolean;
	writable: boolean;
}) {
	const client = useQueryClient();
	const button = useRef<HTMLButtonElement>(null);
	const [asking, setAsking] = useState(false);
	const toggle = useMutation({
		mutationFn: (on: boolean) => {
			const path = props.sync?.path;
			if (!path) throw new Error("No artifact to sync");
			return postArtifactSync(path, on);
		},
		onSettled: () => client.invalidateQueries({ queryKey: ARTIFACTS_KEY }),
	});
	// A refusal is about the state it was clicked in: a new one clears it.
	const { reset } = toggle;
	const state = props.sync?.state;
	useEffect(() => {
		if (state !== undefined) reset();
	}, [state, reset]);
	const look = syncLook({
		...props,
		turning: toggle.isPending ? (toggle.variables ?? null) : null,
		refused: toggle.isError ? toggle.error.message : null,
	});
	const IconEl = look.icon;
	const box = (
		<span className="flex h-4 w-4 items-center justify-center" aria-hidden>
			{IconEl === "spinner" ? <SpinnerIcon size={16} /> : <IconEl size={16} />}
		</span>
	);
	const on =
		props.imported ||
		(props.sync !== undefined &&
			props.sync.state !== "off" &&
			props.sync.state !== "unsupported");
	return (
		<>
			<Tooltip content={look.label} describe={false}>
				{(trigger) => (
					<button
						{...trigger}
						ref={(el) => {
							button.current = el;
							trigger.ref(el);
						}}
						type="button"
						data-testid="artifact-sync"
						data-state={look.state}
						aria-label={look.label}
						aria-pressed={on}
						aria-disabled={look.click === null || undefined}
						aria-busy={look.icon === "spinner" || undefined}
						// On touch the hit area is 40px by 40px (more below than above: the
						// header's icons sit near the top of a card that clips), inside
						// the toggle's own 12px side margins: never over a neighbour.
						onClick={() => {
							if (look.click === "on") setAsking(true);
							else if (look.click === "off") toggle.mutate(false);
						}}
						className={`relative inline-flex shrink-0 items-center rounded-sm pointer-coarse:mx-3 pointer-coarse:after:absolute pointer-coarse:after:-top-2 pointer-coarse:after:left-1/2 pointer-coarse:after:z-[1] pointer-coarse:after:h-10 pointer-coarse:after:w-10 pointer-coarse:after:-translate-x-1/2 pointer-coarse:after:content-[''] focus-visible:outline-2 focus-visible:outline-accent ${look.click === null ? "cursor-default" : "hover:text-ink"} ${look.tone}`}
					>
						{box}
					</button>
				)}
			</Tooltip>
			{asking && (
				<ConfirmPopover
					anchor={button}
					title="Sync to GitHub?"
					note={
						imageTypeOf(props.sync?.path ?? "") === null
							? "Everyone who can see the PR will see this file."
							: "Everyone who can see the PR will see this file. An uploaded image can't be deleted."
					}
					testId="artifact-sync-confirm"
					confirm={{
						label: "Sync",
						icon: CloudIcon,
						tone: "accent",
						testId: "artifact-sync-yes",
					}}
					onCancel={() => setAsking(false)}
					onConfirm={() => {
						setAsking(false);
						toggle.mutate(true);
					}}
				/>
			)}
		</>
	);
}
