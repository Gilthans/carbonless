import { createRequire } from "node:module";
import type { FastifyServerOptions } from "fastify";

/*
 * Fastify's schema compilers, built on first use (CAR-433). Fastify loads
 * its defaults, ajv and fast-json-stringify (about 120 modules), as it
 * makes an app, before crb serve can listen; crb's routes have no
 * schemas, so a start never needs them. These are the same defaults,
 * required only when a route with a schema is compiled.
 *
 * Passing them makes Fastify treat the validator as a custom one, and
 * Fastify then leaves a `headers` schema's names as written instead of
 * lowercasing them: a check of `X-Crb-Spawn` would never match Node's
 * lowercased headers. So a route with a headers schema fails to register,
 * loudly, rather than validate wrongly.
 */

type Factories = NonNullable<
	NonNullable<FastifyServerOptions["schemaController"]>["compilersFactory"]
>;
type ValidatorFactory = NonNullable<Factories["buildValidator"]>;
type SerializerFactory = NonNullable<Factories["buildSerializer"]>;

/** Fastify's own require: its compilers are its dependencies, not crb's. */
const fastifyRequire = createRequire(import.meta.resolve("fastify"));

export const HEADERS_SCHEMA_REFUSED =
	"crb's lazy schema compilers don't lowercase a headers schema's names as Fastify's defaults do: lowercase them yourself and handle it in lazyCompilers.ts, or drop lazyCompilers";

/** What Fastify passes a validator compiler: the route's schema part. */
type RouteSchema = { httpPart?: string };
type Compile = (route: RouteSchema) => unknown;
type Factory = (...args: unknown[]) => Compile;

/** Fastify's `schemaController.compilersFactory`, built on first use. */
export function lazyCompilers(): {
	buildValidator: ValidatorFactory;
	buildSerializer: SerializerFactory;
} {
	let validators: Factory | undefined;
	let serializers: Factory | undefined;
	const buildValidator: Factory = (...args) => {
		validators ??= (fastifyRequire("@fastify/ajv-compiler") as () => Factory)();
		const compile = validators(...args);
		return (route) => {
			if (route.httpPart === "headers") throw new Error(HEADERS_SCHEMA_REFUSED);
			return compile(route);
		};
	};
	const buildSerializer: Factory = (...args) => {
		serializers ??= (
			fastifyRequire("@fastify/fast-json-stringify-compiler") as () => Factory
		)();
		return serializers(...args);
	};
	return {
		buildValidator: buildValidator as unknown as ValidatorFactory,
		buildSerializer: buildSerializer as unknown as SerializerFactory,
	};
}
