// A git remote that sends a little and then stalls (CAR-432, CAR-447): a
// test's `core.sshCommand` for a fetch that stalls, or a first clone's gh
// (test/stall-gh.mjs) that does. Connects to the test's port (its second
// argument) and sends its pid there: that connection closes only when this
// process is gone, which is how the test knows it died (a pid alone can't
// say: Windows soon reuses a dead process's pid, CAR-507). Once
// connected, appends its pid to the file named by its first argument (one
// line per connection) and writes one progress update to stderr (git's
// stderr: the remote's "some data"), then sends nothing more, as a stalled
// GitHub does, except one more progress update for each `t` the test
// sends over the connection (a slow transfer that keeps going), and the
// transfer's end for a `d` (git's silent work after it). It exits
// once its connection or the test process that started it is gone
// (scripts/owner.mjs), should the kill under test miss it.
import { appendFileSync } from "node:fs";
import { connect } from "node:net";
import { watchOwner } from "../scripts/owner.mjs";

const [pidFile, port] = process.argv.slice(2);
let sent = 0;
const progress = () => {
	sent++;
	process.stderr.write(
		`Receiving objects:  ${Math.min(sent, 99)}% (${sent}/100), ${sent}.00 KiB | 1.00 KiB/s\r`,
	);
};
const socket = connect(Number(port), "127.0.0.1", () => {
	// The test has its pid before anything can make crb kill it: else a
	// kill between the two leaves a stall the test can't tell is gone.
	socket.write(`${process.pid}\n`, () => {
		appendFileSync(pidFile, `${process.pid}\n`);
		progress();
	});
});
socket.on("data", (chunk) => {
	for (const c of chunk.toString()) {
		if (c === "t") progress();
		// The transfer's end: what git says once everything has arrived.
		if (c === "d")
			process.stderr.write(
				"Receiving objects: 100% (100/100), 100.00 KiB | 1.00 KiB/s, done.\n",
			);
	}
});
// The test went first (or ended the connection): nothing to tell.
socket.on("error", () => process.exit(0));
socket.on("close", () => process.exit(0));
watchOwner(() => process.exit(0));
setInterval(() => {}, 1 << 30);
