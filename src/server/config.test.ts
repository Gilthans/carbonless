import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentConfig } from "../shared/agent.js";
import {
	ConfigUnreadableError,
	DEFAULT_CONFIG,
	presetRepos,
	readConfig,
	saveUpdateAutoInstall,
	saveUpdateChannel,
	updateConfig,
} from "./config";

describe("config", () => {
	let dir: string;
	let saved: string | undefined;
	const file = () => join(dir, "carbonless", "config.json");
	const write = (text: string) => {
		mkdirSync(join(dir, "carbonless"), { recursive: true });
		writeFileSync(file(), text);
	};
	const onDisk = () => JSON.parse(readFileSync(file(), "utf8"));

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "crb-config-"));
		saved = process.env.XDG_CONFIG_HOME;
		process.env.XDG_CONFIG_HOME = dir;
	});
	afterEach(() => {
		if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
		else process.env.XDG_CONFIG_HOME = saved;
		rmSync(dir, { recursive: true, force: true });
	});

	it("has the defaults when there's no file", async () => {
		expect(await readConfig()).toEqual({
			config: {
				serve: { host: "127.0.0.1", port: 4747 },
				views: [],
				refresh: { minutes: 2 },
				agent: null,
				updates: { check: true },
			},
			problems: [],
		});
		expect(DEFAULT_CONFIG.serve.port).toBe(4747);
	});

	it("reads a valid file, repos lowercased", async () => {
		write(
			JSON.stringify({
				serve: { host: "100.64.0.7", port: 4800 },
				views: [{ name: "My PRs", repos: ["Acme/API", "acme/console"] }],
				refresh: { minutes: 5 },
			}),
		);
		expect(await readConfig()).toEqual({
			config: {
				serve: { host: "100.64.0.7", port: 4800 },
				views: [{ name: "My PRs", repos: ["acme/api", "acme/console"] }],
				refresh: { minutes: 5 },
				agent: null,
				updates: { check: true },
			},
			problems: [],
		});
	});

	it("presets.repos: owner/repo lowercased, bad ones dropped; absent is none (CAR-334)", async () => {
		write(JSON.stringify({ presets: { repos: ["Acme/W", "bad", "acme/w"] } }));
		const read = await readConfig();
		expect(read.config.presets).toEqual({ repos: ["acme/w"] });
		expect(read.problems).toEqual([
			'presets.repos: "bad" is not owner/repo; dropped',
		]);
		expect(presetRepos(read.config)).toEqual(["acme/w"]);
		write(JSON.stringify({}));
		expect(presetRepos((await readConfig()).config)).toEqual([]);
		write(JSON.stringify({ presets: "x" }));
		const bad = await readConfig();
		expect(presetRepos(bad.config)).toEqual([]);
		expect(bad.problems).toEqual(["presets must be an object; using none"]);
	});

	it("bad JSON: the defaults, and says so", async () => {
		write("{ serve: nope");
		const { config, problems } = await readConfig();
		expect(config).toEqual(DEFAULT_CONFIG);
		expect(problems).toHaveLength(1);
		expect(problems[0]).toMatch(/config\.json is not valid JSON/);
	});

	it("not an object: the defaults, and says so", async () => {
		write("[1, 2]");
		const { config, problems } = await readConfig();
		expect(config).toEqual(DEFAULT_CONFIG);
		expect(problems).toEqual(["config.json is not a JSON object"]);
	});

	it("replaces only the bad parts with defaults, one problem each", async () => {
		write(
			JSON.stringify({
				serve: { host: "", port: 70000 },
				views: [
					{ name: "Mine", repos: ["acme/api", "no-slash", 7, "acme/api"] },
					"junk",
				],
				refresh: { minutes: -1 },
			}),
		);
		const { config, problems } = await readConfig();
		expect(config).toEqual({
			serve: { host: "127.0.0.1", port: 4747 },
			views: [{ name: "Mine", repos: ["acme/api"] }],
			refresh: { minutes: 2 },
			agent: null,
			updates: { check: true },
		});
		expect(problems).toEqual([
			"serve.host must be a non-empty string; using 127.0.0.1",
			"serve.port must be a port number; using 4747",
			'views[0].repos: "no-slash" is not owner/repo; dropped',
			"views[0].repos: 7 is not owner/repo; dropped",
			"views[1] is not an object; dropped",
			"refresh.minutes must be a positive number; using 2",
		]);
	});

	it("serve.publicUrl: an http(s) origin, kept as one; anything else ignored", async () => {
		write(
			JSON.stringify({
				serve: { publicUrl: " HTTPS://Box.tail0.ts.net:8443/ " },
			}),
		);
		expect((await readConfig()).config.serve).toEqual({
			host: "127.0.0.1",
			port: 4747,
			publicUrl: "https://box.tail0.ts.net:8443",
		});
		for (const bad of [
			"box.ts.net:8443",
			"ftp://box.ts.net",
			"https://box.ts.net/crb",
			"https://box.ts.net/?key=k",
			"https://me:pw@box.ts.net",
			7,
		]) {
			write(JSON.stringify({ serve: { publicUrl: bad } }));
			const { config, problems } = await readConfig();
			expect(config.serve.publicUrl, String(bad)).toBeUndefined();
			expect(problems).toEqual([
				"serve.publicUrl must be an http(s) URL with no path; ignored",
			]);
		}
	});

	it("a view without a name is My PRs; one without repos is empty", async () => {
		write(JSON.stringify({ views: [{}] }));
		const { config, problems } = await readConfig();
		expect(config.views).toEqual([{ name: "My PRs", repos: [] }]);
		expect(problems).toEqual([]);
	});

	it("updateConfig writes a valid file and keeps unknown keys", async () => {
		write(
			JSON.stringify({
				theme: "dark",
				serve: { host: "127.0.0.1", port: 4800, tls: false },
				views: [{ name: "My PRs", repos: ["acme/api"], color: "red" }],
				refresh: { minutes: 3, jitter: true },
			}),
		);
		const next = await updateConfig((c) => ({
			...c,
			views: [
				{ ...c.views[0], name: "My PRs", repos: ["acme/api", "acme/web"] },
			],
		}));
		expect(next.views).toEqual([
			{ name: "My PRs", repos: ["acme/api", "acme/web"] },
		]);
		expect(onDisk()).toEqual({
			theme: "dark",
			serve: { host: "127.0.0.1", port: 4800, tls: false },
			views: [
				{ name: "My PRs", repos: ["acme/api", "acme/web"], color: "red" },
			],
			refresh: { minutes: 3, jitter: true },
			agent: null,
			updates: { check: true },
		});
	});

	it("updateConfig keeps a view's unknown keys with that view, by name, not by place", async () => {
		write(
			JSON.stringify({
				views: [
					"junk",
					{ name: "A", repos: [], x: 1 },
					{ name: "Work", repos: [], color: "red" },
				],
			}),
		);
		// The junk was dropped on read: Work is views[1] now, not raw [1].
		await updateConfig((c) => c);
		expect(onDisk().views).toEqual([
			{ name: "A", repos: [], x: 1 },
			{ name: "Work", repos: [], color: "red" },
		]);
		// A deleted: Work keeps its own keys, never A's.
		await updateConfig((c) => ({
			...c,
			views: c.views.filter((v) => v.name !== "A"),
		}));
		expect(onDisk().views).toEqual([{ name: "Work", repos: [], color: "red" }]);
		// A new view gets none.
		await updateConfig((c) => ({
			...c,
			views: [{ name: "New", repos: ["acme/x"] }, ...c.views],
		}));
		expect(onDisk().views).toEqual([
			{ name: "New", repos: ["acme/x"] },
			{ name: "Work", repos: [], color: "red" },
		]);
	});

	it("updates: check a boolean, true by default; channel rc or latest; kept by updateConfig", async () => {
		write(JSON.stringify({ updates: { check: false, other: 1 } }));
		expect((await readConfig()).config.updates).toEqual({ check: false });
		await updateConfig((c) => ({ ...c, refresh: { minutes: 3 } }));
		expect(onDisk().updates).toEqual({ check: false, other: 1 });
		write(JSON.stringify({ updates: { check: "no" } }));
		expect(await readConfig()).toMatchObject({
			config: { updates: { check: true } },
			problems: ["updates.check must be true or false; using true"],
		});
		write(JSON.stringify({ updates: { channel: "rc" } }));
		expect((await readConfig()).config.updates).toEqual({
			check: true,
			channel: "rc",
		});
		write(JSON.stringify({ updates: { channel: "beta" } }));
		expect(await readConfig()).toMatchObject({
			config: { updates: { check: true } },
			problems: ['updates.channel must be "rc" or "latest"; ignored'],
		});
		write(JSON.stringify({ updates: 3 }));
		expect((await readConfig()).problems).toEqual([
			"updates must be an object; using the defaults",
		]);
	});

	it("saveUpdateChannel writes updates.channel only: every other key kept, also unknown ones (CAR-376)", async () => {
		write(
			JSON.stringify({
				extra: 1,
				serve: { host: "0.0.0.0", port: 4800, own: "x" },
				updates: { check: false, other: 1 },
			}),
		);
		await saveUpdateChannel("rc");
		expect(onDisk()).toMatchObject({
			extra: 1,
			serve: { host: "0.0.0.0", port: 4800, own: "x" },
			updates: { check: false, other: 1, channel: "rc" },
		});
		await saveUpdateChannel("latest");
		expect(onDisk().updates).toEqual({
			check: false,
			other: 1,
			channel: "latest",
		});
		expect((await readConfig()).config.updates).toEqual({
			check: false,
			channel: "latest",
		});
	});

	it("saveUpdateChannel never writes over a config.json that doesn't read: refused with a short why (CAR-376)", async () => {
		for (const [text, why] of [
			['{ "updates": { "check": false, }', "config.json is not valid JSON"],
			["[1, 2]", "config.json is not a JSON object"],
		] as const) {
			write(text);
			const saving = saveUpdateChannel("rc");
			await expect(saving).rejects.toBeInstanceOf(ConfigUnreadableError);
			await expect(saving).rejects.toThrow(new RegExp(`^${why}$`));
			expect(readFileSync(file(), "utf8")).toBe(text);
		}
	});

	it("updates.autoInstall: off unless true; a bad value is a problem, off (CAR-423)", async () => {
		write(JSON.stringify({ updates: { autoInstall: true } }));
		expect((await readConfig()).config.updates).toEqual({
			check: true,
			autoInstall: true,
		});
		write(JSON.stringify({ updates: { autoInstall: "yes" } }));
		expect(await readConfig()).toMatchObject({
			config: { updates: { check: true } },
			problems: ["updates.autoInstall must be true or false; using false"],
		});
		expect((await readConfig()).config.updates.autoInstall).toBeUndefined();
	});

	it("saveUpdateAutoInstall writes updates.autoInstall only, every other key kept; never over a config.json that doesn't read (CAR-423)", async () => {
		write(
			JSON.stringify({
				extra: 1,
				updates: { check: true, channel: "rc", other: 1 },
			}),
		);
		await saveUpdateAutoInstall(true);
		expect(onDisk()).toMatchObject({
			extra: 1,
			updates: { check: true, channel: "rc", other: 1, autoInstall: true },
		});
		await saveUpdateAutoInstall(false);
		expect(onDisk().updates).toEqual({
			check: true,
			channel: "rc",
			other: 1,
			autoInstall: false,
		});
		const text = '{ "updates": { "check": false, }';
		write(text);
		await expect(saveUpdateAutoInstall(true)).rejects.toBeInstanceOf(
			ConfigUnreadableError,
		);
		expect(readFileSync(file(), "utf8")).toBe(text);
	});

	it("updateConfig over garbage rewrites a valid file, unknown keys of the good parts kept", async () => {
		write(
			JSON.stringify({ extra: 1, serve: "nope", views: [{ repos: ["x"] }] }),
		);
		await updateConfig((c) => ({
			...c,
			views: [{ name: "My PRs", repos: ["acme/api"] }],
		}));
		expect(onDisk()).toEqual({
			extra: 1,
			serve: { host: "127.0.0.1", port: 4747 },
			views: [{ name: "My PRs", repos: ["acme/api"] }],
			refresh: { minutes: 2 },
			agent: null,
			updates: { check: true },
		});
		expect(await readConfig()).toMatchObject({ problems: [] });

		write("not json at all");
		await updateConfig((c) => c);
		expect(onDisk()).toEqual(DEFAULT_CONFIG);
	});

	it("updateConfig creates the file and its directory; updates run one at a time", async () => {
		await Promise.all(
			["acme/a", "acme/b", "acme/c"].map((repo) =>
				updateConfig((c) => ({
					...c,
					views: [
						{
							name: "My PRs",
							repos: [...(c.views[0]?.repos ?? []), repo],
						},
					],
				})),
			),
		);
		expect(onDisk().views[0].repos.sort()).toEqual([
			"acme/a",
			"acme/b",
			"acme/c",
		]);
	});

	describe("agent", () => {
		const agent: AgentConfig = {
			command: "claude-agent-acp",
			args: ["--verbose"],
			env: { CLAUDE_CODE_EXECUTABLE: "/usr/bin/claude" },
			leash: "open",
		};

		it("agent defaults to null", async () => {
			expect((await readConfig()).config.agent).toBeNull();
			write(JSON.stringify({ agent: null }));
			expect(await readConfig()).toMatchObject({
				config: { agent: null },
				problems: [],
			});
			expect(DEFAULT_CONFIG.agent).toBeNull();
		});

		it("a valid agent section reads back", async () => {
			write(JSON.stringify({ agent }));
			expect(await readConfig()).toMatchObject({
				config: { agent },
				problems: [],
			});
			// Only the command is required.
			write(JSON.stringify({ agent: { command: "gemini" } }));
			expect(await readConfig()).toMatchObject({
				config: {
					agent: { command: "gemini", args: [], env: {}, leash: "open" },
				},
				problems: [],
			});
		});

		it.each([
			["claude", null, "agent must be an object or null; agent disabled"],
			[[], null, "agent must be an object or null; agent disabled"],
			[
				{ args: [] },
				null,
				"agent.command must be a non-empty string; agent disabled",
			],
			[
				{ command: "  " },
				null,
				"agent.command must be a non-empty string; agent disabled",
			],
			[
				{ command: "goose", args: "acp" },
				{ command: "goose", args: [], env: {}, leash: "open" },
				"agent.args must be an array of strings; using []",
			],
			[
				{ command: "goose", args: ["acp", 1] },
				{ command: "goose", args: [], env: {}, leash: "open" },
				"agent.args must be an array of strings; using []",
			],
			[
				{ command: "goose", env: { A: 1 } },
				{ command: "goose", args: [], env: {}, leash: "open" },
				"agent.env must be an object of strings; using {}",
			],
			[
				{ command: "goose", env: ["A=1"] },
				{ command: "goose", args: [], env: {}, leash: "open" },
				"agent.env must be an object of strings; using {}",
			],
			[
				{ command: "goose", leash: "strict" },
				{ command: "goose", args: [], env: {}, leash: "open" },
				'agent.leash "strict" is not available yet; using "open"',
			],
		])(
			"agent %j reads as %j with the problem %s",
			async (raw, read, problem) => {
				write(JSON.stringify({ agent: raw }));
				expect(await readConfig()).toMatchObject({
					config: { agent: read },
					problems: [problem],
				});
			},
		);

		it("updateConfig writes agent and keeps its unknown keys", async () => {
			write(
				JSON.stringify({
					views: [],
					agent: { command: "old", model: "opus", leash: "strict" },
				}),
			);
			const next = await updateConfig((c) => ({ ...c, agent }));
			expect(next.agent).toEqual(agent);
			expect(onDisk().agent).toEqual({ ...agent, model: "opus" });
			expect(await readConfig()).toMatchObject({
				config: { agent },
				problems: [],
			});
			// A bad agent is refused, with the problem.
			await expect(
				updateConfig((c) => ({
					...c,
					agent: { ...agent, command: "" },
				})),
			).rejects.toThrow(/agent\.command must be a non-empty string/);
		});

		it("updateConfig(null) removes it", async () => {
			write(JSON.stringify({ agent: { ...agent, model: "opus" } }));
			const next = await updateConfig((c) => ({ ...c, agent: null }));
			expect(next.agent).toBeNull();
			// Written as null: off, said so in the file.
			expect(onDisk().agent).toBeNull();
			expect((await readConfig()).config.agent).toBeNull();
		});
	});

	it("updateConfig validates what it's given", async () => {
		await expect(
			updateConfig((c) => ({ ...c, views: [{ name: "x", repos: ["bad"] }] })),
		).rejects.toThrow(/not owner\/repo/);
	});
	describe("telemetry", () => {
		it("is off unless the file names a mailbox and a device", async () => {
			expect((await readConfig()).config.telemetry).toBeUndefined();
			write(
				JSON.stringify({
					telemetry: {
						mailbox: " git@example.com:me/m.git ",
						device: "laptop",
					},
				}),
			);
			expect(await readConfig()).toMatchObject({
				config: {
					telemetry: {
						mailbox: "git@example.com:me/m.git",
						device: "laptop",
						every: 15,
					},
				},
				problems: [],
			});
		});

		it("a bad section is off, with a problem; a bad interval is the default", async () => {
			for (const telemetry of [
				"yes",
				{ device: "laptop" },
				{ mailbox: "--upload-pack=evil", device: "laptop" },
				{ mailbox: "/m.git", device: "My Laptop" },
				{ mailbox: "/m.git", device: "../x" },
			]) {
				write(JSON.stringify({ telemetry }));
				const read = await readConfig();
				expect(read.config.telemetry).toBeUndefined();
				expect(read.problems).toEqual([expect.stringMatching(/telemetry/)]);
			}
			write(
				JSON.stringify({
					telemetry: { mailbox: "/m.git", device: "pc", every: 0 },
				}),
			);
			const read = await readConfig();
			expect(read.config.telemetry?.every).toBe(15);
			expect(read.problems).toEqual([expect.stringMatching(/every/)]);
		});

		it("an unreadable section stays as written through other updates", async () => {
			const typo = { mailbox: "/m.git", device: "My Laptop" };
			write(JSON.stringify({ telemetry: typo }));
			await updateConfig((c) => ({ ...c, refresh: { minutes: 5 } }));
			expect(onDisk().telemetry).toEqual(typo);
			expect(onDisk().refresh).toEqual({ minutes: 5 });
			// …and crb telemetry off removes it all the same.
			await updateConfig(({ telemetry: _t, ...c }) => c, {
				removeTelemetry: true,
			});
			expect(onDisk().telemetry).toBeUndefined();
		});

		it("updateConfig turns it on and off, keeping its unknown keys while on", async () => {
			write(
				JSON.stringify({
					telemetry: { mailbox: "/a.git", device: "pc", note: 1 },
				}),
			);
			await updateConfig((c) => ({
				...c,
				telemetry: { mailbox: "/b.git", device: "pc", every: 30 },
			}));
			expect(onDisk().telemetry).toEqual({
				mailbox: "/b.git",
				device: "pc",
				every: 30,
				note: 1,
			});
			await updateConfig(({ telemetry: _t, ...c }) => c);
			expect(onDisk().telemetry).toBeUndefined();
			expect((await readConfig()).config.telemetry).toBeUndefined();
		});
	});
	describe("questions (CAR-204)", () => {
		it("is absent (the defaults) unless the file has a list", async () => {
			expect((await readConfig()).config.questions).toBeUndefined();
			write(
				JSON.stringify({
					questions: { rereview: [" /rereview ", "Line one\nline two"] },
				}),
			);
			expect(await readConfig()).toMatchObject({
				config: {
					questions: { rereview: ["/rereview", "Line one\nline two"] },
				},
				problems: [],
			});
			// An empty list is a list.
			write(JSON.stringify({ questions: { span: [] } }));
			expect((await readConfig()).config.questions).toEqual({ span: [] });
		});

		it("a bad list is the defaults, with a problem; the good ones stay", async () => {
			const long = "x".repeat(2001);
			for (const bad of [
				"yes",
				[1],
				[""],
				["  "],
				[long],
				["a", " a"],
				Array.from({ length: 13 }, (_, i) => `q${i}`),
			]) {
				write(JSON.stringify({ questions: { span: bad, newPr: ["ok"] } }));
				const read = await readConfig();
				expect(read.config.questions).toEqual({ newPr: ["ok"] });
				expect(read.problems).toEqual([
					expect.stringMatching(/^questions\.span/),
				]);
			}
			// 2000 characters, counted as code points, is fine.
			write(JSON.stringify({ questions: { span: ["😀".repeat(2000)] } }));
			expect((await readConfig()).problems).toEqual([]);
			write(JSON.stringify({ questions: ["a"] }));
			const read = await readConfig();
			expect(read.config.questions).toBeUndefined();
			expect(read.problems).toEqual([expect.stringMatching(/questions/)]);
			// Unknown lists are no problem (a later crb's).
			write(JSON.stringify({ questions: { later: [1] } }));
			expect((await readConfig()).problems).toEqual([]);
		});

		it("updateConfig writes one list and keeps the file's other keys", async () => {
			write(
				JSON.stringify({
					refresh: { minutes: 7 },
					mine: true,
					questions: { newPr: ["kept"], later: ["x"] },
				}),
			);
			await updateConfig((c) => ({
				...c,
				questions: { ...c.questions, span: ["/rereview", "Two\nlines"] },
			}));
			expect(onDisk()).toMatchObject({
				refresh: { minutes: 7 },
				mine: true,
				questions: {
					newPr: ["kept"],
					later: ["x"],
					span: ["/rereview", "Two\nlines"],
				},
			});
			// Reset: the list is gone, back to the defaults.
			await updateConfig(({ questions, ...c }) => {
				const { span: _s, ...rest } = questions ?? {};
				return { ...c, questions: rest };
			});
			expect(onDisk().questions).toEqual({ newPr: ["kept"], later: ["x"] });
		});

		it("updateConfig refuses a bad list", async () => {
			await expect(
				updateConfig((c) => ({ ...c, questions: { span: ["a", "a"] } })),
			).rejects.toThrow(/questions\.span/);
		});

		it("a bad list stays as written through other updates, until reset", async () => {
			const typo = ["a", "a"];
			write(JSON.stringify({ questions: { span: typo } }));
			await updateConfig((c) => ({ ...c, refresh: { minutes: 5 } }));
			expect(onDisk().questions).toEqual({ span: typo });
			await updateConfig((c) => ({
				...c,
				questions: { ...c.questions, newPr: ["x"] },
			}));
			expect(onDisk().questions).toEqual({ span: typo, newPr: ["x"] });
			// A save of that list replaces it…
			await updateConfig((c) => ({
				...c,
				questions: { ...c.questions, span: ["b"] },
			}));
			expect(onDisk().questions).toEqual({ span: ["b"], newPr: ["x"] });
			// …and a reset removes a bad one too.
			write(JSON.stringify({ questions: { span: typo, newPr: ["x"] } }));
			await updateConfig((c) => c, { resetQuestions: "span" });
			expect(onDisk().questions).toEqual({ newPr: ["x"] });
			// A whole section that doesn't read stays too.
			write(JSON.stringify({ questions: "oops" }));
			await updateConfig((c) => ({ ...c, refresh: { minutes: 6 } }));
			expect(onDisk().questions).toBe("oops");
		});
	});
	describe("overview (CAR-604)", () => {
		it("is absent unless the file has it; prompts are trimmed", async () => {
			expect((await readConfig()).config.overview).toBeUndefined();
			write(
				JSON.stringify({
					overview: {
						auto: true,
						autoSince: "2026-12-30T00:00:00Z",
						analysisPrompt: "\n/triage-it now \n",
						later: 1,
					},
				}),
			);
			expect(await readConfig()).toMatchObject({
				config: {
					overview: {
						auto: true,
						autoSince: "2026-12-30T00:00:00Z",
						analysisPrompt: "/triage-it now",
					},
				},
				problems: [],
			});
		});

		it("a bad key is the default, with a problem; the good ones stay", async () => {
			for (const bad of ["", "   ", 5, "x".repeat(8001)]) {
				write(JSON.stringify({ overview: { prepPrompt: bad, auto: true } }));
				const read = await readConfig();
				expect(read.config.overview).toEqual({ auto: true });
				expect(read.problems).toEqual([
					expect.stringMatching(/^overview\.prepPrompt/),
				]);
			}
			write(JSON.stringify({ overview: { prepPrompt: "😀".repeat(8000) } }));
			expect((await readConfig()).problems).toEqual([]);
			write(JSON.stringify({ overview: { auto: "yes" } }));
			expect((await readConfig()).problems).toEqual([
				expect.stringMatching(/^overview\.auto/),
			]);
			write(JSON.stringify({ overview: ["a"] }));
			const read = await readConfig();
			expect(read.config.overview).toBeUndefined();
			expect(read.problems).toEqual([expect.stringMatching(/overview/)]);
		});

		it("updateConfig writes a prompt and keeps unknown keys, auto and the file's other keys", async () => {
			write(
				JSON.stringify({
					mine: true,
					overview: { auto: true, autoSince: "t", later: { x: 1 } },
				}),
			);
			await updateConfig((c) => ({
				...c,
				overview: { ...c.overview, analysisPrompt: "Mine" },
			}));
			expect(onDisk()).toMatchObject({
				mine: true,
				overview: {
					auto: true,
					autoSince: "t",
					later: { x: 1 },
					analysisPrompt: "Mine",
				},
			});
			await updateConfig(({ overview, ...c }) => {
				const { analysisPrompt: _a, ...rest } = overview ?? {};
				return { ...c, overview: rest };
			});
			expect(onDisk().overview).toEqual({
				auto: true,
				autoSince: "t",
				later: { x: 1 },
			});
		});

		it("a bad key stays as written through other updates, until reset", async () => {
			write(JSON.stringify({ overview: { prepPrompt: 7, auto: true } }));
			await updateConfig((c) => ({ ...c, refresh: { minutes: 5 } }));
			expect(onDisk().overview).toEqual({ prepPrompt: 7, auto: true });
			await updateConfig((c) => ({
				...c,
				overview: { ...c.overview, analysisPrompt: "A" },
			}));
			expect(onDisk().overview).toEqual({
				prepPrompt: 7,
				auto: true,
				analysisPrompt: "A",
			});
			await updateConfig((c) => c, { resetOverview: ["prepPrompt"] });
			expect(onDisk().overview).toEqual({ auto: true, analysisPrompt: "A" });
			// A whole section that doesn't read stays too.
			write(JSON.stringify({ overview: "oops" }));
			await updateConfig((c) => ({ ...c, refresh: { minutes: 6 } }));
			expect(onDisk().overview).toBe("oops");
		});

		it("updateConfig refuses a bad prompt", async () => {
			await expect(
				updateConfig((c) => ({ ...c, overview: { prepPrompt: " " } })),
			).rejects.toThrow(/overview\.prepPrompt/);
		});
	});
});
