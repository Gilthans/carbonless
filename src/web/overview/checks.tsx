import {
	CheckIcon,
	DotFillIcon,
	QuestionIcon,
	XIcon,
} from "@primer/octicons-react";
import { type ReactNode, useId, useState } from "react";
import type { PrOverview } from "../../shared/types";
import { safeHref } from "../ui";
import { Chip, LabeledIcon } from "./parts";

/*
 * CI and conflicts, as chips: the Overview's status row and Details'
 * "Is it ready".
 */

type Check = PrOverview["checks"][number];

/**
 * A CI summary: a chip per kind (failing, pending, passing), or one when
 * all pass or none is reported. A chip opens the list of checks: show a
 * CheckList with `listId` while `open`.
 */
export function useCiChips(checks: PrOverview["checks"]): {
	chips: ReactNode[];
	open: boolean;
	listId: string;
} {
	const [open, setOpen] = useState(false);
	const listId = useId();
	const count = (status: Check["status"]) =>
		checks.filter((c) => c.status === status).length;
	const failing = count("failing");
	const pending = count("pending");
	const passing = count("passing");
	const toggle = {
		expanded: open,
		controls: listId,
		onClick: () => setOpen((o) => !o),
	};
	const tip = open ? "Hide checks" : "Show checks";
	const chips: ReactNode[] = [];
	if (checks.length === 0) {
		chips.push(
			<Chip
				key="none"
				tone="gray"
				icon={DotFillIcon}
				tip="No CI checks reported"
			>
				No checks
			</Chip>,
		);
	} else if (passing === checks.length) {
		chips.push(
			<Chip key="all" tone="green" icon={CheckIcon} tip={tip} toggle={toggle}>
				{passing}/{checks.length} passing
			</Chip>,
		);
	} else {
		if (failing) {
			chips.push(
				<Chip key="failing" tone="red" icon={XIcon} tip={tip} toggle={toggle}>
					{failing} failing
				</Chip>,
			);
		}
		if (pending) {
			chips.push(
				<Chip
					key="pending"
					tone="yellow"
					icon={DotFillIcon}
					tip={tip}
					toggle={toggle}
				>
					{pending} pending
				</Chip>,
			);
		}
		if (passing) {
			chips.push(
				<Chip
					key="passing"
					tone="green"
					icon={CheckIcon}
					tip={tip}
					toggle={toggle}
				>
					{passing} passing
				</Chip>,
			);
		}
	}
	return { chips, open: open && checks.length > 0, listId };
}

export function ConflictsChip({ pr }: { pr: PrOverview }): ReactNode {
	if (pr.mergeable === "CONFLICTING") {
		return (
			<Chip tone="red" icon={XIcon} tip={`Conflicts with ${pr.baseBranch}`}>
				Conflicts
			</Chip>
		);
	}
	if (pr.mergeable === "MERGEABLE") {
		return (
			<Chip
				tone="green"
				icon={CheckIcon}
				tip={`Merges cleanly into ${pr.baseBranch}`}
			>
				No conflicts
			</Chip>
		);
	}
	return (
		<Chip
			tone="gray"
			icon={QuestionIcon}
			tip={
				pr.asOf
					? "Unknown as of then"
					: "GitHub hasn't worked out whether it merges cleanly"
			}
		>
			Conflicts unknown
		</Chip>
	);
}

const CHECK_ICON = {
	failing: { icon: XIcon, className: "text-bad" },
	pending: { icon: DotFillIcon, className: "text-warn" },
	passing: { icon: CheckIcon, className: "text-ok" },
} as const;

/** The checks a CI chip opens (useCiChips), named by one of the two. */
export function CheckList({
	id,
	checks,
	...name
}: {
	id: string;
	checks: PrOverview["checks"];
} & ({ "aria-label": string } | { "aria-labelledby": string })): ReactNode {
	return (
		<ul id={id} {...name} className="mt-1 space-y-1 text-sm">
			{checks.map((c) => (
				<CheckItem key={`${c.status}:${c.name}`} check={c} />
			))}
		</ul>
	);
}

function CheckItem({ check }: { check: Check }) {
	const icon = CHECK_ICON[check.status];
	return (
		<li data-testid="check" className="flex items-center gap-2">
			<LabeledIcon
				icon={icon.icon}
				label={check.status}
				className={icon.className}
			/>
			<span className="min-w-0 break-words">
				<ExternalLink href={check.url}>{check.name}</ExternalLink>
			</span>
		</li>
	);
}

function ExternalLink(props: {
	href: string | undefined;
	children: ReactNode;
}) {
	const href = safeHref(props.href);
	if (!href) return <>{props.children}</>;
	return (
		<a
			href={href}
			target="_blank"
			rel="noreferrer noopener"
			className="text-link hover:underline"
		>
			{props.children}
		</a>
	);
}
