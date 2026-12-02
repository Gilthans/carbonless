import type { AttentionHolder } from "../../shared/attention";
import type { Person } from "../../shared/home";
import { Avatar, Sign } from "../home/PrRow";
import { fullDate, relativeTime, useNow } from "../RelativeTime";
import { useMedia } from "../useMedia";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Who holds a PR's turn (CAR-47): their avatars, the viewer first and
 * ringed in accent, "+N" past `max`. Each avatar's tooltip says who, why
 * and since when; its accessible name "login: reason". On touch the
 * avatars are too small and close to tap apart: the cluster is one
 * target, at least 40px, whose tooltip lists every holder. Logins and
 * reasons come from GitHub: React text only, never HTML.
 */
export function HolderAvatars(props: {
	holders: AttentionHolder[];
	people: Record<string, Person>;
	viewer: string;
	max?: number;
}) {
	const { holders, viewer } = props;
	const max = props.max ?? 3;
	const isViewer = (h: AttentionHolder) =>
		!h.team && viewer !== "" && same(h.login, viewer);
	const ordered = [
		...holders.filter(isViewer),
		...holders.filter((h) => !isViewer(h)),
	];
	const shown = ordered.slice(0, max);
	const rest = ordered.slice(max);
	const touch = !useMedia("(hover: hover)");
	if (ordered.length === 0) return null;
	if (touch) {
		return (
			<span data-testid="holders" className="flex max-w-full min-w-0">
				<Sign
					focusable
					testId="holders-target"
					label={ordered.map((h) => `${h.login}: ${h.reason}`).join(", ")}
					tip={
						<span className="block space-y-0.5">
							{ordered.map((h) => (
								<HolderLine key={h.login} holder={h} />
							))}
						</span>
					}
					className="min-h-10 min-w-10 justify-center px-1"
				>
					{shown.map((h) => (
						<Avatar
							key={h.login}
							person={personOf(props.people, h.login)}
							me={isViewer(h)}
						/>
					))}
					{rest.length > 0 && (
						<span className="text-xs text-muted tabular-nums">
							+{rest.length}
						</span>
					)}
				</Sign>
			</span>
		);
	}
	return (
		<span
			data-testid="holders"
			className="flex max-w-full min-w-0 items-center gap-1"
		>
			{shown.map((h) => (
				<Holder
					key={h.login}
					holder={h}
					person={personOf(props.people, h.login)}
					me={isViewer(h)}
				/>
			))}
			{rest.length > 0 && (
				<Sign
					focusable
					label={`${rest.length} more: ${rest.map((h) => `${h.login}: ${h.reason}`).join(", ")}`}
					tip={
						<span className="whitespace-pre-line">
							{rest.map((h) => `${h.login} · ${h.reason}`).join("\n")}
						</span>
					}
					className="text-xs text-muted tabular-nums"
				>
					+{rest.length}
				</Sign>
			)}
		</span>
	);
}

function personOf(people: Record<string, Person>, login: string): Person {
	return (
		people[login] ??
		Object.entries(people).find(([k]) => same(k, login))?.[1] ?? {
			login,
			avatarUrl: "",
		}
	);
}

/** One holder in a tooltip: who · why · when (the exact time beside it). */
function HolderLine({ holder }: { holder: AttentionHolder }) {
	const nowMs = useNow();
	const since = holder.since ? new Date(holder.since) : null;
	const when = since && !Number.isNaN(since.getTime()) ? since : null;
	return (
		<span className="block">
			{holder.login} · {holder.reason}
			{when && (
				<>
					{" · "}
					<time dateTime={holder.since ?? undefined}>
						{relativeTime(when, nowMs)}
					</time>
					<span className="block text-faint">{fullDate(when)}</span>
				</>
			)}
		</span>
	);
}

function Holder(props: {
	holder: AttentionHolder;
	person: Person;
	me: boolean;
}) {
	const { holder } = props;
	return (
		// Focusable: a tap or the keyboard opens the tooltip.
		<Sign
			focusable
			label={`${holder.login}: ${holder.reason}`}
			tip={<HolderLine holder={holder} />}
			className="rounded-full"
		>
			<Avatar person={props.person} me={props.me} />
		</Sign>
	);
}
