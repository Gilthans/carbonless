/**
 * In place of elkjs (vite.config.ts's alias, CAR-436): crb lays diagrams out
 * with dagre (drawMermaid.ts), so ELK's 1.6 MB (EPL-2.0 or GPL-3.0) stays
 * out of the package: `layout` is a secure key, and a `flowchart-elk`
 * header is read as `flowchart` (drawMermaid's withoutElk). Should
 * Mermaid still ask, the diagram shows this message in its place.
 */
export default class ELK {
	layout(): Promise<never> {
		return Promise.reject(
			new Error("The ELK layout isn't available here: use the default one"),
		);
	}
}
