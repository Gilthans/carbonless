import { ClockIcon } from "@primer/octicons-react";
import {
	type QueryClient,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { AnnotationOp } from "../../shared/home";
import type { SessionInfo } from "../../shared/types";
import { sessionQuery } from "../api";
import {
	ensureRepo,
	isOnHome,
	postAnnotation,
	repoKey,
	setRow,
} from "../home/homeApi";
import {
	Popover,
	Sheet,
	SnoozePanel,
	usePopoverClose,
} from "../home/RowActions";
import { useReviewId } from "../reviewId";
import { Spinner } from "../Spinner";
import { ErrorMessage } from "../ui";
import { useMedia } from "../useMedia";
import { BigButton } from "./BigButton";
import { pathToast, pressProblem } from "./pathNote";

/** Snoozes the PR as its Home row does, and puts the answer in Home's rows. */
async function snooze(
	client: QueryClient,
	pr: SessionInfo["pr"],
	op: AnnotationOp,
): Promise<void> {
	const name = `${pr.owner}/${pr.repo}`;
	// Only a PR on Home can be snoozed, and crb may not have read its repo
	// since it started.
	if (!(await isOnHome(client, name))) {
		throw new Error(`${name} isn't on your Home`);
	}
	const key = repoKey(name);
	// One already under way would put the row back as it was.
	await client.cancelQueries({ queryKey: key });
	await ensureRepo(client, name);
	setRow(client, await postAnnotation(pr, op));
	void client.invalidateQueries({ queryKey: key });
}

/**
 * Snooze (CAR-604, decision 19): Home's own choices, over the button, or in
 * a sheet on a phone; then back to Home. The agent never recommends it.
 */
export function SnoozeButton(): ReactNode {
	const client = useQueryClient();
	const router = useRouter();
	const id = useReviewId();
	const hover = useMedia("(hover: hover)");
	const wrapper = useRef<HTMLDivElement>(null);
	const button = useRef<HTMLButtonElement | null>(null);
	const [open, setOpen] = useState(false);
	const here = () =>
		router.state.location.pathname.startsWith(`/r/${id}/overview`);
	/** Whether the panel is there to say what failed. */
	const shown = useRef(false);
	useEffect(() => {
		shown.current = open;
		return () => {
			shown.current = false;
		};
	}, [open]);
	const save = useMutation({
		mutationFn: async (op: AnnotationOp) => {
			// Another path starts: what became of the last press is over.
			pressProblem.show(null);
			const told = pathToast.get();
			if (told?.kind === "problem" && told.of === "snooze") {
				pathToast.show(null);
			}
			const { pr } = await client.ensureQueryData(sessionQuery);
			await snooze(client, pr, op).catch((error: Error) => {
				const why = `Not snoozed: ${error.message}`;
				if (!shown.current || !here()) {
					pathToast.show({
						kind: "problem",
						text: `#${pr.number} · ${why}`,
						of: "snooze",
						...(here() ? {} : { back: id }),
					});
				}
				throw new Error(why);
			});
		},
		// Offline, it fails now and says so, never later by itself.
		networkMode: "always",
		onSuccess: () => {
			setOpen(false);
			// They may have gone on to another page meanwhile.
			if (here()) void router.navigate({ to: "/" });
		},
	});
	const close = () => {
		setOpen(false);
		if (!save.isPending) save.reset();
	};
	usePopoverClose(wrapper, open && hover, (byKey) => {
		if (byKey) button.current?.focus();
		close();
	});
	const panel = (
		<>
			<div
				inert={save.isPending}
				className={save.isPending ? "opacity-50" : ""}
			>
				<SnoozePanel onPick={(op) => save.mutate(op)} />
			</div>
			{save.isError && <ErrorMessage error={save.error} />}
		</>
	);
	return (
		<div ref={wrapper} className="relative flex min-w-0">
			<BigButton
				icon={ClockIcon}
				name="Snooze"
				busy={save.isPending ? "Snoozing" : null}
				popup={{ open }}
				buttonRef={(el) => {
					button.current = el;
				}}
				onPress={() => (open ? close() : setOpen(true))}
			>
				Defer for later
			</BigButton>
			{hover ? (
				open && (
					<Popover label="Snooze" above>
						{panel}
					</Popover>
				)
			) : (
				<Sheet open={open} title="Snooze" onClose={close}>
					{panel}
					{save.isPending && (
						<p className="flex justify-center py-2">
							<Spinner label="Snoozing" size={16} />
						</p>
					)}
				</Sheet>
			)}
		</div>
	);
}
