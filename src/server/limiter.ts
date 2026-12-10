/** Runs the tasks given to it at most `max` at a time, in the order given. */
export function limiter(max: number) {
	let running = 0;
	const queue: (() => void)[] = [];
	const next = () => {
		if (running >= max) return;
		const start = queue.shift();
		if (start) start();
	};
	return <T>(task: () => Promise<T>): Promise<T> =>
		new Promise<T>((resolve, reject) => {
			queue.push(() => {
				running++;
				task()
					.then(resolve, reject)
					.finally(() => {
						running--;
						next();
					});
			});
			next();
		});
}

/** A task given to a lanedLimiter: `promote` moves it to the front lane while it waits. */
interface Laned<T> {
	done: Promise<T>;
	promote: () => void;
}

/**
 * limiter() with a front lane: tasks given `front` (what the reviewer
 * asked for: a Refresh, a Retry) start before every other waiting task,
 * in the order given among themselves, and still count against `max`. A
 * waiting task can be promoted to it later. `stats` (tests): how many run
 * and wait now.
 */
export function lanedLimiter(max: number) {
	let running = 0;
	type Entry = { start: () => void; front: boolean };
	const queue: Entry[] = [];
	const frontCount = () => {
		let n = 0;
		while (n < queue.length && queue[n]?.front) n++;
		return n;
	};
	const next = () => {
		while (running < max) {
			const entry = queue.shift();
			if (!entry) return;
			entry.start();
		}
	};
	const toFront = (entry: Entry) => {
		const i = queue.indexOf(entry);
		if (i < 0 || entry.front) return;
		queue.splice(i, 1);
		entry.front = true;
		queue.splice(frontCount(), 0, entry);
	};
	return {
		run<T>(task: () => Promise<T>, front = false): Laned<T> {
			let entry: Entry | undefined;
			const done = new Promise<T>((resolve, reject) => {
				entry = {
					front: false,
					start: () => {
						running++;
						task()
							.then(resolve, reject)
							.finally(() => {
								running--;
								next();
							});
					},
				};
			});
			const queued = entry as unknown as Entry;
			queue.push(queued);
			if (front) toFront(queued);
			next();
			return { done, promote: () => toFront(queued) };
		},
		stats: () => ({ running, waiting: queue.length }),
	};
}
