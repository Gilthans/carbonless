// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Problem, RunProblem } from "./RunProblem";
import type { RunView } from "./useTriageRun";

afterEach(cleanup);

const show = (problem: Problem, over: boolean, more: Partial<RunView> = {}) =>
	render(
		<RunProblem
			problem={problem}
			over={over}
			run={{
				run: problem,
				agent: "Claude Code",
				analyze: vi.fn(),
				ask: vi.fn(),
				waiting: null,
				error: null,
				stopping: false,
				...more,
			}}
		/>,
	);

describe("RunProblem", () => {
	it("in the panel's place: the reason as text, Analyze again and Ask", () => {
		show({ state: "failed", error: "<i>Out</i> of tokens" }, false);
		expect(screen.getByRole("alert")).toHaveTextContent("<i>Out</i> of tokens");
		expect(
			screen.getByRole("button", { name: "Analyze again" }),
		).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Ask" })).toBeInTheDocument();
	});

	it("over an analysis: the message alone, its line has the buttons", () => {
		show({ state: "unfinished" }, true);
		expect(screen.getByRole("alert")).toHaveTextContent(
			"Claude Code finished without an analysis",
		);
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("the prompt couldn't be read at the press: why, beside the run's own", () => {
		show({ state: "unfinished" }, false, {
			error: new Error("config.json: bad"),
		});
		expect(screen.getAllByRole("alert").map((a) => a.textContent)).toEqual([
			"Claude Code finished without an analysis",
			"config.json: bad",
		]);
	});
});
