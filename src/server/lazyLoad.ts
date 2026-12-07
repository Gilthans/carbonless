/*
 * A module (or anything async) loaded once, on its first use (CAR-433):
 * concurrent first calls share one load, and a load that failed is tried
 * again on the next call rather than kept. Node keeps a module that failed
 * after resolving (a read or evaluation error) and rejects again with the
 * same error, so a retry helps only when it couldn't be found or reached;
 * it never makes a failure stick that would have passed.
 */
export function lazyLoad<T>(load: () => Promise<T>): () => Promise<T> {
	let loading: Promise<T> | undefined;
	return () => {
		loading ??= load().catch((error: unknown) => {
			loading = undefined;
			throw error;
		});
		return loading;
	};
}
