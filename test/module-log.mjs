// Preloaded (`node --import`) by src/cli.test.ts and src/serveStartup.test.ts: appends every module the
// process loads (its URL, one per line) to $CRB_MODULE_LOG, as it loads.
// With $CRB_MODULE_LOG_STDERR=1, each line the process writes to stderr
// goes there too, as `stderr: <line>`, in order with the modules: what
// loaded before crb serve said it listens (CAR-433), on every platform.
import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";

const log = process.env.CRB_MODULE_LOG;
if (log) {
	registerHooks({
		load(url, context, next) {
			appendFileSync(log, `${url}\n`);
			return next(url, context);
		},
	});
	if (process.env.CRB_MODULE_LOG_STDERR === "1") {
		const write = process.stderr.write.bind(process.stderr);
		process.stderr.write = (chunk, ...rest) => {
			const text =
				typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
			for (const line of text.split("\n")) {
				if (line) appendFileSync(log, `stderr: ${line}\n`);
			}
			return write(chunk, ...rest);
		};
	}
}
