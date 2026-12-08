// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { holder, person, shownTooltip } from "../home/testing";
import { HolderAvatars } from "./HolderAvatars";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("HolderAvatars", () => {
	it("corner flourishes (CAR-407) on every holder, the viewer's outside their accent ring", () => {
		render(
			<HolderAvatars
				holders={[holder("noa"), holder("Dan"), holder("eve")]}
				people={{}}
				viewer="dan"
			/>,
		);
		const box = screen.getByTestId("holders");
		const haloOf = (login: string) =>
			within(box)
				.getByTestId(`avatar-${login}`)
				.closest("[data-testid=haloed]")
				?.querySelector("[data-testid=avatar-halo]");
		// The viewer's too, outside their accent ring.
		expect(haloOf("Dan")).toBeTruthy();
		expect(haloOf("noa")).toBeTruthy();
		expect(haloOf("eve")).toBeTruthy();
	});

	it("viewer first and ringed, +N past three, tooltip with reason and time", async () => {
		render(
			<HolderAvatars
				holders={[
					holder("noa", "approved", "ido", 3 * 60),
					holder("Dan", "changes-requested", "noa", 2 * 24 * 60),
					holder("acme/backend", "pending", "", null, true),
					holder("ido"),
					holder("eve"),
				]}
				people={{ noa: person("noa"), dan: person("dan") }}
				viewer="dan"
			/>,
		);
		const box = screen.getByTestId("holders");
		const names = within(box)
			.getAllByRole("img")
			.map((i) => i.getAttribute("aria-label"));
		expect(names).toEqual([
			"Dan: changes requested by noa",
			"noa: approved by ido",
			"acme/backend: review requested",
			"2 more: ido: review requested by tomer, eve: review requested by tomer",
		]);
		expect(within(box).getByText("+2")).toBeInTheDocument();
		// The viewer ringed, the others not; a known avatar by any case.
		expect(within(box).getByTestId("avatar-dan")).toHaveAttribute(
			"data-me",
			"true",
		);
		expect(within(box).getByTestId("avatar-noa")).not.toHaveAttribute(
			"data-me",
		);
		const dan = within(box).getByRole("img", {
			name: "Dan: changes requested by noa",
		});
		await userEvent.hover(dan);
		const tip = await shownTooltip();
		expect(tip).toHaveTextContent(
			/^Dan · changes requested by noa · 2 days ago/,
		);
		expect(tip.querySelector("time")).toHaveAttribute("dateTime");
		await userEvent.unhover(dan);
		// No time when since is unknown; focus opens it too (a tap).
		const team = within(box).getByRole("img", {
			name: "acme/backend: review requested",
		});
		expect(team).toHaveAttribute("tabindex", "0");
		act(() => team.focus());
		const teamTip = await shownTooltip();
		expect(teamTip).toHaveTextContent(/^acme\/backend · review requested$/);
		expect(teamTip.querySelector("time")).toBeNull();
	});

	it("a team holder named like the viewer is never ringed", () => {
		render(
			<HolderAvatars
				holders={[holder("dan", "pending", "", null, true)]}
				people={{}}
				viewer="dan"
			/>,
		);
		expect(screen.getByTestId("avatar-dan")).not.toHaveAttribute("data-me");
	});

	it("on touch, the cluster is one target whose tooltip lists every holder", async () => {
		vi.stubGlobal(
			"matchMedia",
			(query: string) =>
				({
					matches: !query.includes("hover: hover"),
					media: query,
					addEventListener: () => {},
					removeEventListener: () => {},
				}) as unknown as MediaQueryList,
		);
		render(
			<HolderAvatars
				holders={[
					holder("noa", "approved", "ido", 3 * 60),
					holder("dan"),
					holder("ido"),
					holder("eve", "pending", "", null),
				]}
				people={{}}
				viewer="dan"
			/>,
		);
		const box = screen.getByTestId("holders");
		// One target, 40px at least, its name every holder, the viewer first.
		const target = within(box).getByRole("img");
		expect(within(box).getAllByRole("img")).toHaveLength(1);
		expect(target).toHaveAttribute("data-testid", "holders-target");
		expect(target).toHaveClass("min-h-10", "min-w-10");
		expect(target).toHaveAccessibleName(
			"dan: review requested by tomer, noa: approved by ido, ido: review requested by tomer, eve: review requested",
		);
		expect(within(target).getByText("+1")).toBeInTheDocument();
		expect(within(target).getByTestId("avatar-dan")).toHaveAttribute(
			"data-me",
			"true",
		);
		act(() => target.focus());
		const tip = await shownTooltip();
		expect(tip).toHaveTextContent("noa · approved by ido · 3 hours ago");
		expect(tip).toHaveTextContent("eve · review requested");
		expect(tip.querySelectorAll("time")).toHaveLength(3);
	});

	it("no holders, nothing (a closed PR)", () => {
		const { container } = render(
			<HolderAvatars holders={[]} people={{}} viewer="dan" />,
		);
		expect(container).toBeEmptyDOMElement();
	});
});
