/**
 * A chapter's intro, or the split's overview (CAR-537, spec "Server and
 * page", calls 16 and 17): the glossary's rendering path (GlossaryText:
 * Markdown, the GitHub sanitizer, code references and term links), plus
 * one form of its own, a Markdown link to `path:line` of the PR's files,
 * drawn as a file link labelled with the link's text and built from the
 * checked path and numbers only (definition.ts). The text is untrusted (a
 * forged event's as much as an agent's): nothing in it runs, and no
 * address or attribute of it survives.
 */
import type { TextOf } from "../../shared/chapters";
import { openGlossary } from "../glossary/drawerStore";
import { AgentMark } from "../glossary/GlossaryCard";
import { GlossaryText } from "../glossary/GlossaryText";
import { useGlossaryIndex } from "../glossary/useGlossaryIndex";
import { Tooltip } from "../Tooltip";

const OID = /^[0-9a-f]{40}$/;

export function ChapterText(props: {
	text: TextOf;
	/**
	 * The head of the patch set the text was written on, when that is not
	 * the patch set shown: its line links open as a thread's from another
	 * commit does (the line is said to be from that commit).
	 */
	commit: string | undefined;
}) {
	const { text } = props;
	const index = useGlossaryIndex();
	const commit =
		props.commit !== undefined && OID.test(props.commit)
			? props.commit
			: undefined;
	return (
		<div className="flex min-w-0 items-start gap-1">
			{/* Its own block, isolated: a bidi control in it can't reorder the mark beside it. */}
			<div className="min-w-0 flex-1 [unicode-bidi:isolate]">
				<GlossaryText
					text={text.text}
					index={index}
					onLink={(id) => openGlossary({ kind: "entry", id })}
					links
					commit={commit}
				/>
			</div>
			{(text.by === "ai" || commit) && (
				<span className="flex shrink-0 items-center gap-1 text-xs text-muted">
					{text.by === "ai" && <AgentMark small />}
					{commit && <PatchSetChip patchset={text.patchset} />}
				</span>
			)}
		</div>
	);
}

/** "PS n": the patch set a text was written on, when it is not the one shown. */
function PatchSetChip(props: { patchset: number }) {
	const tip = `Written on patch set ${props.patchset}`;
	return (
		<Tooltip content={tip} describe={false}>
			{(trigger) => (
				<span
					{...trigger}
					role="img"
					aria-label={tip}
					data-testid="chapter-text-patchset"
					// Focusable so keyboard and touch users get the tip.
					// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
					tabIndex={0}
					className="inline-flex rounded-full focus-visible:outline-2 focus-visible:outline-accent"
				>
					PS {props.patchset}
				</span>
			)}
		</Tooltip>
	);
}
