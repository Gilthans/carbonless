import { createRequire } from "node:module";
import type { FastifyServerOptions } from "fastify";

/*
 * Fastify's schema compilers, built on first use (CAR-433). Fastify loads
 * its defaults, ajv and fast-json-stringify (about 120 modules), as it
 * makes an app, before crb serve can listen; crb's routes have no
 * schemas, so a start never needs them. These are the same defaults,
 * required only when a route with a schema is compiled.
 *
 * Passing them makes Fastify treat the validator as a custom one, which
 * only changes how a route's `headers` schema sees header names (it
 * lowercases them for its own ajv): crb has none.
 */

type Factories = NonNullable<
	NonNullable<FastifyServerOptions["schemaController"]>["compilersFactory"]
>;
type Selector = (...args: never[]) => unknown;

/** Fastify's own require: its compilers are its dependencies, not crb's. */
const fastifyRequire = createRequire(import.meta.resolve("fastify"));

function lazy<F extends Selector>(name: string): F {
	let built: F | undefined;
	return ((...args: Parameters<F>) => {
		built ??= (fastifyRequire(name) as () => F)();
		return built(...args);
	}) as F;
}

/** Fastify's `schemaController.compilersFactory`, built on first use. */
export function lazyCompilers(): Required<Factories> {
	return {
		buildValidator: lazy<NonNullable<Factories["buildValidator"]>>(
			"@fastify/ajv-compiler",
		),
		buildSerializer: lazy<NonNullable<Factories["buildSerializer"]>>(
			"@fastify/fast-json-stringify-compiler",
		),
	};
}
