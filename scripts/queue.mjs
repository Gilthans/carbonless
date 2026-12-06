#!/usr/bin/env node
// Runs a command in its turn on a machine shared by several agents, so test
// runs in several worktrees don't overload it together (each one then runs
// about as fast as alone, and none fails on a timeout another one's load
// caused). The package scripts run every Vitest and Playwright run through
// it, and on a machine with a queue their configs refuse a run outside it
// (queue-guard.mjs).
//
//   node scripts/queue.mjs <command> [args...]
//
// ~/.config/carbonless/queue.json turns the queue on and sets how many runs
// go at once: `slots` plus `shortSlots` (queue-config.mjs). It is read again
// while waiting, so a change reaches waiting runs too. At most one of those
// runs is a full run: a whole suite, or anything the queue can't tell
// (isFullRun in queue-line.mjs). Slot 0 is the full run's: a full run tries
// only slot 0, a short one the others first and slot 0 last. An older
// queue.mjs (reading `slots` only, 1) uses slot 0 too, so it never runs
// beside a full run either. No file, CRB_NO_QUEUE=1 or no `flock` on PATH:
// the command runs at once. A command run inside a slot (CRB_QUEUE_HELD set)
// doesn't queue again.
//
// Slot i is `flock` on ~/.cache/carbonless-verify.lock (slot 0) or
// ~/.cache/carbonless-verify.lock.<i>: the kernel frees it when the holder
// exits, however it exits. SIGTERM, SIGINT or SIGHUP gives up the wait, or
// stops the command (its whole process group; what is left of it 10 s later
// gets SIGKILL) and exits.
//
// First come, first served: each run puts a ticket in
// ~/.cache/carbonless-queue (queue-line.mjs) from its arrival to its end, and
// tries the slots only when the line leaves it one (mayTry: the runs holding
// a slot take theirs, then the older waiters go in order, a full one only
// while no full run holds a slot or goes before it, so a short run may
// pass a full one waiting for the full run). A ticket says full or short,
// gets `held` from the process holding the slot (markHeld), and the
// workers its test runner took (queue-guard.mjs, through
// $CRB_QUEUE_MY_TICKET), so a run starting beside it takes what is left.
// The flock slots stay the real exclusion; the tickets only order who tries. A
// run killed with SIGKILL leaves a ticket the next reader drops (its pid is
// gone, a zombie, or now another process); a stopped run (Ctrl-Z) keeps its
// ticket but lets the runs behind it go.
//
// The run holding a slot is a child of the run that waited for it, and
// stops its command as SIGTERM does once that one is gone (killed with
// SIGKILL); either stops once $CRB_OWNER is gone (owner.mjs).
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownerToken, watchOwner } from "./owner.mjs";
import { home, queueSlots, shortSlots } from "./queue-config.mjs";

const [cmd, ...args] = process.argv.slice(2);
if (!cmd) {
	console.error("usage: node scripts/queue.mjs <command> [args...]");
	process.exit(2);
}

const SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"];
const SIGNAL_CODES = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };
// flock's exit status when the slot is taken; a held command's own 200
// comes back as 1 so the two never mix.
const TAKEN = 200;
// CRB_QUEUE_POLL_MS: for tests, a waiter that polls faster than the others.
const POLL_MS = Math.max(10, Number(process.env.CRB_QUEUE_POLL_MS) || 1000);

/** The child a signal goes on to; with `group`, to its process group. */
let current = null;
const sent = {};
for (const sig of SIGNALS) {
	process.on(sig, () => {
		if (!current) process.exit(128 + SIGNAL_CODES[sig]);
		current.caught ??= sig;
		// Ctrl-C reaches this process and the one it runs at once: one press
		// is passed on once, a second press a moment later again.
		if (Date.now() - (sent[sig] ?? 0) < 1000) return;
		sent[sig] = Date.now();
		try {
			if (current.group) process.kill(-current.child.pid, sig);
			else current.child.kill(sig);
		} catch {}
	});
}

// A command that outlives its SIGTERM by this long gets SIGKILL.
const STOP_GRACE_MS = 10_000;

/** Stops as on SIGTERM; SIGKILLs the command's group if it lingers. */
function stopForGone() {
	const pgid = current?.group ? current.child.pid : 0;
	process.kill(process.pid, "SIGTERM");
	setTimeout(
		() => {
			try {
				if (pgid) process.kill(-pgid, "SIGKILL");
			} catch {}
			process.exit(128 + SIGNAL_CODES.SIGTERM);
		},
		// A waiter gives the run holding its slot time to reap its group.
		pgid ? STOP_GRACE_MS : STOP_GRACE_MS + 5_000,
	).unref();
}
watchOwner(stopForGone);

/** Waits up to STOP_GRACE_MS for group `pgid` to empty, then SIGKILLs it. */
async function reapGroup(pgid) {
	const live = () => {
		try {
			process.kill(-pgid, 0);
			return true;
		} catch {
			return false;
		}
	};
	for (let t = 0; live() && t < STOP_GRACE_MS; t += 100) await sleep(100);
	try {
		process.kill(-pgid, "SIGKILL");
	} catch {}
}

/** A command not found, as a shell says it; any other failure to start it. */
const NOT_FOUND = 127;
const CANT_RUN = 126;

/**
 * Runs `c` to its end: its exit status, or 128 + the signal that ended it.
 * One that can't be started (missing, not executable) says so and comes
 * back as 127 or 126: never an unhandled crash, never 0 or TAKEN, so a
 * broken `flock` never reads as a finished command or a taken slot.
 */
function run(c, a, { group = false, env = process.env } = {}) {
	return new Promise((done) => {
		const child = spawn(c, a, { stdio: "inherit", env, detached: group });
		const me = { child, group, caught: null };
		current = me;
		child.on("error", (err) => {
			// Only a failed spawn ends the run here: it never got a pid.
			if (child.pid !== undefined) return;
			if (current === me) current = null;
			console.error(`queue: can't start ${c}: ${err.message}`);
			done(err.code === "ENOENT" ? NOT_FOUND : CANT_RUN);
		});
		child.on("exit", async (status, signal) => {
			// A failed spawn already ended the run (and may still emit this).
			if (child.pid === undefined) return;
			const { caught } = me;
			// A member that outlives the signal passed on (it ignores it) gets
			// SIGKILL. `current` stays meanwhile: another signal goes on to it.
			if (group && caught) await reapGroup(child.pid);
			current = null;
			const by = signal ?? caught;
			done(status ?? (by ? 128 + (SIGNAL_CODES[by] ?? 1) : 1));
		});
	});
}

const dir = join(home(), ".cache");
const lock = (i) => join(dir, `carbonless-verify.lock${i ? `.${i}` : ""}`);

/** Who holds each of the first `n` slots, from their holder files. */
function holders(n) {
	return Array.from({ length: n }, (_, i) => {
		try {
			return readFileSync(`${lock(i)}.holder`, "utf8").trim();
		} catch {
			return "another run";
		}
	});
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (process.env.CRB_QUEUE_HELD) {
	// Inside a slot. The first command in it says who holds it; commands it
	// runs that queue again (CRB_QUEUE_SINCE gone) just run.
	const since = process.env.CRB_QUEUE_SINCE;
	if (!since) process.exit(await run(cmd, args));
	delete process.env.CRB_QUEUE_SINCE;
	watchOwner(stopForGone, process.env.CRB_QUEUE_WAITER);
	delete process.env.CRB_QUEUE_WAITER;
	try {
		writeFileSync(
			process.env.CRB_QUEUE_HELD,
			`${process.cwd()} (${[cmd, ...args].join(" ")}, since ${new Date().toLocaleTimeString()})\n`,
		);
	} catch {}
	// Our ticket says we hold a slot: the runs that start now count us
	// sharing the machine (queuedWorkers), and the line counts our slot. It
	// stays named in the env, for our runner to write its workers into.
	delete process.env.CRB_QUEUE_FULL;
	if (process.env.CRB_QUEUE_MY_TICKET) {
		const { markHeld } = await import("./queue-line.mjs");
		markHeld(process.env.CRB_QUEUE_MY_TICKET);
	}
	const waited = Math.round((Date.now() - Number(since)) / 1000);
	if (waited > 0) console.log(`queue: our turn after ${waited} s`);
	const status = await run(cmd, args, { group: true });
	process.exit(status === TAKEN ? 1 : status);
}

const unqueued = () =>
	run(cmd, args, { env: { ...process.env, CRB_NO_QUEUE: "1" } });

if (
	process.env.CRB_NO_QUEUE ||
	!queueSlots() ||
	spawnSync("flock", ["--version"]).status !== 0
) {
	process.exit(await unqueued());
}

mkdirSync(dir, { recursive: true });
const start = Date.now();
// Loaded only here: a nested or unqueued run never depends on the line.
const { joinLine, isFullRun } = await import("./queue-line.mjs");
const full = isFullRun(cmd, args);
const ticket = joinLine(join(dir, "carbonless-queue"), { full });
// Kept while the command runs too: a run holding a slot stays ahead of the
// ones that came after it. process.exit (signals included) runs this.
process.on("exit", () => ticket.leave());
let told = false;
for (;;) {
	const base = queueSlots();
	const slots = base && base + shortSlots();
	// The queue was turned off while waiting.
	if (!slots) {
		ticket.leave();
		process.exit(await unqueued());
	}
	// Runs that came earlier and still wait (or run) go first; a full run
	// also waits for the one full run.
	const { go, ahead } = ticket.turn(slots);
	// A full run: slot 0 only. A short one: the others first, slot 0 last.
	const order = full
		? [0]
		: [...Array.from({ length: slots - 1 }, (_, i) => i + 1), 0];
	for (const i of go ? order : []) {
		// -n: a taken slot ends flock at once with TAKEN; a free one becomes
		// this script again (--no-fork), holding the slot.
		const status = await run(
			"flock",
			[
				"-n",
				"-E",
				String(TAKEN),
				"--no-fork",
				lock(i),
				process.execPath,
				import.meta.filename,
				cmd,
				...args,
			],
			{
				env: {
					...process.env,
					CRB_QUEUE_HELD: `${lock(i)}.holder`,
					CRB_QUEUE_MY_TICKET: ticket.path,
					CRB_QUEUE_SINCE: String(start),
					CRB_QUEUE_SLOTS: String(slots),
					CRB_QUEUE_WAITER: ownerToken(process.pid),
				},
			},
		);
		if (status !== TAKEN) process.exit(status);
	}
	if (!told) {
		told = true;
		const n = Number.isFinite(ahead) ? ` (${ahead} ahead)` : "";
		// With room for a short run, a full one waits for the full run.
		const one = full && slots > 1 ? "; full runs go one at a time" : "";
		console.log(
			`queue: waiting for ${holders(slots).join("; ")} to finish${n}${one}`,
		);
	}
	await sleep(POLL_MS);
}
