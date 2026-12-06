// A git remote that never answers (CAR-432): a test's `core.sshCommand`
// for a fetch that stalls. Appends its pid to the file named by its first
// argument (one line per connection), then waits for ever, as a stalled
// GitHub does; it exits once the test process that started it is gone
// (scripts/owner.mjs), should the kill under test miss it.
import { appendFileSync } from "node:fs";
import { watchOwner } from "../scripts/owner.mjs";

appendFileSync(process.argv[2], `${process.pid}\n`);
watchOwner(() => process.exit(0));
setInterval(() => {}, 1 << 30);
