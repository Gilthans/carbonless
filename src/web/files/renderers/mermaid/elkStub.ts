/**
 * In place of elkjs (vite.config.ts's alias, CAR-436): crb lays diagrams out
 * with dagre (drawMermaid.ts), so ELK's 1.6 MB (EPL-2.0 or GPL-3.0) stays
 * out of the package. A diagram that asks for ELK itself (`flowchart-elk`)
 * gets this message in place of its drawing.
 */
export default class ELK {
	layout(): Promise<never> {
		return Promise.reject(
			new Error("The ELK layout isn't available here: use the default one"),
		);
	}
}
