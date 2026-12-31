// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shownAnalysis } from "../../../test/triage";
import type { ShownAnalysis, TriageRun } from "../../shared/triage";
import { AnalysisLine } from "./AnalysisLine";
import type { RunView } from "./useTriageRun";

afterEach(cleanup);

const HEAD = "a".repeat(40);
const setup = (
	run: TriageRun | null,
	more: Partial<RunView> = {},
	analysis: ShownAnalysis | null = shownAnalysis(HEAD),
) => {
	const view: RunView = {
		run,
		agent: "Claude Code",
		analyze: vi.fn(),
		waiting: null,
		error: null,
		ask: vi.fn(),
		stopping: false,
		...more,
	};
	const onSuggestions = vi.fn();
	render(
		<AnalysisLine
			analysis={analysis}
			run={view}
			suggestions={2}
			onSuggestions={onSuggestions}
		/>,
	);
	return { ...view, onSuggestions };
};
const button = (name: string) => screen.queryByRole("button", { name });

describe("AnalysisLine", () => {
	it("each control does its own", async () => {
		const run = setup(null);
		await userEvent.click(button("Analyze again") as HTMLElement);
		await userEvent.click(button("Ask") as HTMLElement);
		await userEvent.click(button("2 suggestions") as HTMLElement);
		expect(run.analyze).toHaveBeenCalledTimes(1);
		expect(run.ask).toHaveBeenCalledTimes(1);
		expect(run.onSuggestions).toHaveBeenCalledTimes(1);
		expect(button("Stop")).toBeNull();
	});

	it("while the press waits for the prompt: a spinner that says so", () => {
		setup(null, { waiting: "Loading your prompt" });
		expect(button("Analyze again")).toHaveAttribute("aria-busy", "true");
		expect(
			screen.getByRole("status", { name: "Loading your prompt" }),
		).toBeInTheDocument();
	});

	it.each([
		["waiting", "Waiting for your agent"],
		["queued", "Queued"],
	] as const)(
		"%s: it says what it waits for, with nothing to stop and nothing to ask twice",
		(state, name) => {
			setup({ state });
			expect(screen.getByRole("status", { name })).toBeInTheDocument();
			expect(button("Stop")).toBeNull();
			expect(button("Analyze again")).toBeNull();
			expect(button("Ask")).toBeInTheDocument();
		},
	);

	it("running: Stop, off while it is on its way", () => {
		setup({ state: "running" }, { stop: vi.fn(), stopping: true });
		expect(button("Stop")).toBeDisabled();
		expect(button("Analyze again")).toBeNull();
	});

	it("an agent's name is text, a known package its harness's name", () => {
		setup(
			null,
			{},
			shownAnalysis(HEAD, { agent: { name: "<b>Eve</b>", version: "1" } }),
		);
		expect(screen.getByText("<b>Eve</b>")).toBeInTheDocument();
		cleanup();
		setup(
			null,
			{},
			shownAnalysis(HEAD, {
				agent: { name: "@agentclientprotocol/claude-agent-acp", version: "1" },
			}),
		);
		expect(screen.getByText("Claude Code")).toBeInTheDocument();
	});
});
