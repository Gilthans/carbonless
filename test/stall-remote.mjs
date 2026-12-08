// A git remote that never answers (CAR-432): a test's `core.sshCommand`
// for a fetch that stalls. Connects to the test's port (its second
// argument) and sends its pid there: that connection closes only when this
// process is gone, which is how the test knows it died (a pid alone can't
// say: Windows reuses a dead process's pid at once, CAR-507). Once
// connected, appends its pid to the file named by its first argument (one
// line per connection), then waits for ever, as a stalled GitHub does; it
// exits once its connection or the test process that started it is gone
// (scripts/owner.mjs), should the kill under test miss it.
import { appendFileSync } from "node:fs";
import { connect } from "node:net";
import { watchOwner } from "../scripts/owner.mjs";

const [pidFile, port] = process.argv.slice(2);
const socket = connect(Number(port), "127.0.0.1", () => {
	socket.write(`${process.pid}\n`);
	appendFileSync(pidFile, `${process.pid}\n`);
});
// The test went first (or ended the connection): nothing to tell.
socket.on("error", () => process.exit(0));
socket.on("close", () => process.exit(0));
watchOwner(() => process.exit(0));
setInterval(() => {}, 1 << 30);
