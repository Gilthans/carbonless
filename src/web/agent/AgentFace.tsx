import { SparkleFillIcon } from "@primer/octicons-react";
import { AvatarHalo, Haloed, haloSeed } from "../brand/AvatarHalo";

/** The agent's flourish variation: the same everywhere. */
const AGENT_SEED = haloSeed("agent");

/**
 * The agent's sparkle where it speaks (a thread's header, its messages,
 * the Threads tab), with the corner flourish (CAR-407) the people's
 * avatars wear: its four corners, in the room the star's points leave.
 */
export function AgentFace(props: {
	size: number;
	className?: string;
	speaker?: boolean;
}) {
	return (
		<Haloed size={props.size} seed={AGENT_SEED}>
			<SparkleFillIcon
				size={props.size}
				aria-hidden
				data-speaker={props.speaker ? "ai" : undefined}
				className={`shrink-0 ${props.className ?? ""}`}
			/>
		</Haloed>
	);
}

/** The agent chip's face's corner petals; the unread badge paints over its lower right. */
export function AgentChipHalo({ size }: { size: number }) {
	return <AvatarHalo size={size} seed={AGENT_SEED} />;
}
