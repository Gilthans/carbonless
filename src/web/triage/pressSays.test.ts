import { describe, expect, it } from "vitest";
import type { TriageView } from "../../shared/triage";
import { ApiError } from "../api";
import { pathProblem } from "./pathError";
import type { PressProblem } from "./pathNote";
import { isSettled, pressSays } from "./pressSays";

const HEAD = "a".repeat(40);
const MINE = "tri.mine";

/** What the ref's latest path posted: by this very press or an earlier one. */
const LATEST = {
	"this press, posting": [MINE, "posting", false],
	"this press, posted": [MINE, "posted", true],
	"this press, failed": [MINE, "failed", false],
	"an earlier one, posting": ["tri.old", "posting", false],
	"an earlier one, standing": ["tri.old", "posted", true],
	"an earlier one, no longer standing": ["tri.old", "posted", false],
	"an earlier one, failed": ["tri.old", "failed", false],
	none: null,
} as const;
type Latest = keyof typeof LATEST;
const ALL = Object.keys(LATEST) as Latest[];

/** The answers a press gets when it comes to nothing. */
const ANSWERS = {
	"no answer": new ApiError(0, "Could not reach carbonless"),
	refused: new ApiError(409, "x", undefined, undefined, { code: "pr-over" }),
	"triage-posting": new ApiError(409, "x", undefined, undefined, {
		code: "triage-posting",
	}),
};
type Answer = keyof typeof ANSWERS;

const PRESSES = {
	"Send Back": { path: "send-back", posts: true },
	"Prepare with asks": { path: "prepare", posts: true },
	"Prepare without": { path: "prepare", posts: false },
} as const;
type Pressed = keyof typeof PRESSES;

const kept = (pressed: Pressed, answer: Answer): PressProblem => {
	const { path, posts } = PRESSES[pressed];
	return {
		...pathProblem(ANSWERS[answer], path, posts),
		press: { path, posts, clientId: MINE },
		heads: [HEAD],
	};
};
const ref = (latest: Latest): TriageView["path"] => {
	const at = "2026-01-05T11:00:00Z";
	const is = LATEST[latest];
	if (!is) return { path: "quick", head: HEAD, at };
	const [clientId, state] = is;
	return {
		path: "send-back",
		head: HEAD,
		at,
		post: {
			clientId,
			state,
			...(state === "failed" ? { error: "422" } : {}),
		},
	};
};
const says = (pressed: Pressed, answer: Answer, latest: Latest) =>
	pressSays(kept(pressed, answer), ref(latest), {
		head: HEAD,
		stands: LATEST[latest]?.[2] ?? false,
	})?.text ?? null;

const CHECKING = "It may be posted: crb is checking.";
const FAILED = "Not posted: 422";
const LOST =
	"crb didn't answer, so it may be posted. Press again: it is never posted twice.";
const OVER = "Not posted: the PR is merged or closed.";
const DOUBT =
	"Not posted: an earlier one may be on GitHub already. crb is checking; try again in a minute.";
const EARLIER =
	"Not posted: an earlier one was on its way. Press again to send this one.";
const AGENT =
	"crb didn't answer, so your agent may not have been asked. Press Prepare For Review again.";

/** The sentence of each row; a latest post left out can't be with that press and answer. */
const TABLE: Record<
	Pressed,
	Partial<Record<Answer, Partial<Record<Latest, string | null>>>>
> = {
	"Send Back": {
		"no answer": {
			"this press, posting": CHECKING,
			"this press, posted": null,
			"this press, failed": FAILED,
			"an earlier one, posting": LOST,
			"an earlier one, standing":
				"crb didn't answer, so this one may not be posted. Press again: it is never posted twice.",
			"an earlier one, no longer standing": LOST,
			"an earlier one, failed": LOST,
			none: LOST,
		},
		refused: {
			"this press, failed": OVER,
			"an earlier one, posting": OVER,
			"an earlier one, standing": OVER,
			"an earlier one, no longer standing": OVER,
			"an earlier one, failed": OVER,
			none: OVER,
		},
		"triage-posting": {
			"an earlier one, posting": DOUBT,
			"an earlier one, standing": EARLIER,
			"an earlier one, no longer standing": EARLIER,
			"an earlier one, failed":
				"Not posted, nor was the earlier one: 422. Press again to send this one.",
			none: DOUBT,
		},
	},
	"Prepare with asks": {
		"no answer": {
			"this press, posting": CHECKING,
			"this press, posted":
				"Your asks are on GitHub, but your agent may not have been asked. Press Prepare For Review again.",
			"this press, failed": FAILED,
			"an earlier one, posting": LOST,
			"an earlier one, standing":
				"crb didn't answer, so this one may not be posted, nor your agent asked. Press again: it is never posted twice.",
			"an earlier one, no longer standing": LOST,
			"an earlier one, failed": LOST,
			none: LOST,
		},
		refused: {
			"this press, failed": OVER,
			"an earlier one, posting": OVER,
			"an earlier one, standing": OVER,
			"an earlier one, no longer standing": OVER,
			"an earlier one, failed": OVER,
			none: OVER,
		},
		"triage-posting": {
			"an earlier one, posting": DOUBT,
			"an earlier one, standing": EARLIER,
			"an earlier one, no longer standing": EARLIER,
			"an earlier one, failed":
				"Not posted, nor was the earlier one: 422. Press again to send this one.",
			none: DOUBT,
		},
	},
	"Prepare without": {
		"no answer": {
			"an earlier one, posting": AGENT,
			"an earlier one, standing": AGENT,
			"an earlier one, no longer standing": AGENT,
			"an earlier one, failed": AGENT,
			none: AGENT,
		},
		refused: {
			"an earlier one, posting": "Not prepared: the PR is merged or closed.",
			"an earlier one, standing": "Not prepared: the PR is merged or closed.",
			"an earlier one, no longer standing":
				"Not prepared: the PR is merged or closed.",
			"an earlier one, failed": "Not prepared: the PR is merged or closed.",
			none: "Not prepared: the PR is merged or closed.",
		},
	},
};
const ROWS = Object.entries(TABLE).flatMap(([pressed, answers]) =>
	Object.entries(answers).flatMap(([answer, by]) =>
		Object.entries(by).map(
			([latest, text]) =>
				[pressed as Pressed, answer as Answer, latest as Latest, text] as const,
		),
	),
);

describe("the sentence of a press that came to nothing, or may have", () => {
	it.each(ROWS)(
		"%s, %s, the latest post: %s",
		(pressed, answer, latest, text) => {
			expect(says(pressed, answer, latest)).toBe(text);
		},
	);

	it("is silent only where the ref has this very press as posted", () => {
		for (const [pressed, answer, latest, text] of ROWS) {
			if (text === null) expect(latest).toBe("this press, posted");
			else expect(text, `${pressed}, ${answer}, ${latest}`).not.toBe("");
		}
	});

	it("beside an earlier review that stands, speaks of this press alone", () => {
		for (const pressed of ["Send Back", "Prepare with asks"] as const) {
			for (const answer of Object.keys(ANSWERS) as Answer[]) {
				expect(says(pressed, answer, "an earlier one, standing")).toMatch(
					/this one|^Not posted: /,
				);
			}
		}
	});

	it("GitHub's refusal keeps its own words and link over the ref's record of it", () => {
		const pending = {
			...kept("Send Back", "refused"),
			text: "Not posted: you have a review started on GitHub.",
			link: { url: "https://github.com/r", label: "Open it" },
		};
		expect(
			pressSays(pending, ref("this press, failed"), {
				head: HEAD,
				stands: false,
			}),
		).toMatchObject({ link: { label: "Open it" } });
	});
});

describe("with no press kept", () => {
	it("the ref's failure, on its own head alone", () => {
		const on = (latest: Latest, head = HEAD) =>
			pressSays(null, ref(latest), { head, stands: true })?.text ?? null;
		expect(on("an earlier one, failed")).toBe(FAILED);
		expect(on("an earlier one, failed", "b".repeat(40))).toBeNull();
		for (const latest of ALL.filter((l) => !l.endsWith("failed"))) {
			expect(on(latest)).toBeNull();
		}
	});

	it("a press on another version of the PR is as none", () => {
		expect(
			pressSays(kept("Send Back", "refused"), null, {
				head: "b".repeat(40),
				stands: false,
			}),
		).toBeNull();
	});
});

describe("isSettled: the ref has said, for good", () => {
	it.each([
		["Send Back", "no answer", "this press, posted", true],
		["Send Back", "no answer", "this press, failed", true],
		["Send Back", "no answer", "this press, posting", false],
		["Send Back", "no answer", "an earlier one, standing", false],
		["Send Back", "triage-posting", "an earlier one, standing", false],
		// The agent isn't the ref's to speak of.
		["Prepare with asks", "no answer", "this press, posted", false],
		["Prepare with asks", "no answer", "this press, failed", true],
		["Prepare without", "no answer", "none", false],
		// Its own words say more than the ref's record of the same refusal.
		["Send Back", "refused", "this press, failed", false],
	] as const)(
		"%s, %s, the latest post: %s: %s",
		(pressed, answer, latest, is) => {
			expect(isSettled(kept(pressed, answer), ref(latest))).toBe(is);
		},
	);
});
