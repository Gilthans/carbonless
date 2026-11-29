// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGlossaryIndex, type GlossaryEntry } from "../../shared/glossary";
import { GlossaryText } from "./GlossaryText";

const entry = (id: string, term: string, synonyms: string[] = []) =>
	({
		id,
		term,
		synonyms,
		definition: "",
		by: "human",
	}) satisfies GlossaryEntry;

const index = buildGlossaryIndex([
	entry("e1", "EnrichmentWorker", ["enricher"]),
	entry("e2", "Entity"),
	entry("e3", "Role"),
	entry("e4", "RoleMap"),
]);

afterEach(cleanup);

describe("GlossaryText", () => {
	it("renders HTML in a definition as literal text", () => {
		const { container } = render(
			<GlossaryText
				text={'<img src=x onerror="alert(1)"> and <b>bold</b>'}
				index={index}
				onLink={() => {}}
			/>,
		);
		expect(container.querySelector("img")).toBeNull();
		expect(container.querySelector("b")).toBeNull();
		expect(container.textContent).toBe(
			'<img src=x onerror="alert(1)"> and <b>bold</b>',
		);
	});

	it("links other entries' terms, longest first, never its own", async () => {
		const onLink = vi.fn();
		render(
			<GlossaryText
				text="Pulls Entities and attaches Roles from the RoleMap; the EnrichmentWorker"
				index={index}
				self="e1"
				onLink={onLink}
			/>,
		);
		const links = screen
			.getAllByRole("button")
			.map((b) => [b.textContent, b.dataset.glossaryLink]);
		expect(links).toEqual([
			["Entities", "e2"],
			["Roles", "e3"],
			["RoleMap", "e4"],
		]);
		await userEvent.click(screen.getByRole("button", { name: "RoleMap" }));
		expect(onLink).toHaveBeenCalledWith("e4");
	});

	it("shows `inline code` as code, without links inside it", () => {
		const { container } = render(
			<GlossaryText
				text="Started by `startRole()` per Role; a stray ` stays"
				index={index}
				onLink={() => {}}
			/>,
		);
		expect(container.querySelector("code")?.textContent).toBe("startRole()");
		expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
			"Role",
		]);
		expect(container.textContent).toBe(
			"Started by startRole() per Role; a stray ` stays",
		);
	});

	it("one line: no wrapping of its own, so a truncating row ends it in an ellipsis", () => {
		const { container } = render(
			<GlossaryText text="A `long` line" onLink={() => {}} oneLine />,
		);
		const root = container.firstElementChild as HTMLElement;
		expect(root.className).not.toMatch(/whitespace-pre-line|overflow-wrap/);
		expect(root.querySelector("code")?.textContent).toBe("long");
	});
});
