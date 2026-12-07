import { describe, expect, it } from "vitest";
import { lazyLoad } from "./lazyLoad";

describe("lazyLoad", () => {
	it("loads once for concurrent first calls, then answers from it", async () => {
		let loads = 0;
		let release: (value: string) => void = () => {};
		const get = lazyLoad(() => {
			loads++;
			return new Promise<string>((done) => {
				release = done;
			});
		});
		const first = get();
		const second = get();
		release("module");
		expect(await first).toBe("module");
		expect(await second).toBe("module");
		expect(await get()).toBe("module");
		expect(loads).toBe(1);
	});

	it("tries again after a failed load", async () => {
		let loads = 0;
		const get = lazyLoad(async () => {
			loads++;
			if (loads === 1) throw new Error("not reachable");
			return "module";
		});
		await expect(get()).rejects.toThrow("not reachable");
		expect(await get()).toBe("module");
		expect(loads).toBe(2);
	});
});
