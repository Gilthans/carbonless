/**
 * A small multipart/form-data reader for the artifact upload (CAR-438).
 * The body arrives whole (Fastify's per-route bodyLimit stops it while it
 * streams in, so an oversize upload never sits in memory), then is cut at
 * the boundary: text fields by name, and the one file part's bytes.
 * Nothing the client names (filename, part content-type) is trusted by the
 * caller: it takes the type from the path's extension.
 */

export interface MultipartForm {
	fields: Map<string, string>;
	/** The first part with a `filename`, as sent. */
	file: { name: string; content: Buffer } | null;
}

/** A body that is not well-formed multipart (HTTP 400). */
export class MultipartError extends Error {}

const boundaryOf = (contentType: string): string => {
	const m = /boundary=(?:"([^"]{1,200})"|([^;\s]{1,200}))/i.exec(contentType);
	const boundary = m?.[1] ?? m?.[2];
	if (!boundary) throw new MultipartError("Multipart body has no boundary");
	return boundary;
};

export function parseMultipart(
	contentType: string,
	body: Buffer,
): MultipartForm {
	const delimiter = Buffer.from(`\r\n--${boundaryOf(contentType)}`);
	// The first delimiter has no CRLF before it.
	const data = Buffer.concat([Buffer.from("\r\n"), body]);
	const form: MultipartForm = { fields: new Map(), file: null };
	let at = data.indexOf(delimiter);
	if (at < 0) throw new MultipartError("Multipart body has no parts");
	for (;;) {
		let start = at + delimiter.length;
		// `--` after a delimiter ends the body.
		if (data.subarray(start, start + 2).toString() === "--") return form;
		if (data.subarray(start, start + 2).toString() !== "\r\n") {
			throw new MultipartError("Malformed multipart delimiter");
		}
		start += 2;
		const next = data.indexOf(delimiter, start);
		if (next < 0) throw new MultipartError("Multipart body is cut off");
		const part = data.subarray(start, next);
		const split = part.indexOf("\r\n\r\n");
		if (split < 0) throw new MultipartError("Multipart part has no headers");
		const headers = part.subarray(0, split).toString("utf8");
		const content = part.subarray(split + 4);
		const disposition = /^content-disposition:[^\r\n]*$/im.exec(headers)?.[0];
		const name = /[ ;]name="((?:[^"\\]|\\.)*)"/i.exec(disposition ?? "")?.[1];
		const filename = /[ ;]filename="((?:[^"\\]|\\.)*)"/i.exec(
			disposition ?? "",
		)?.[1];
		if (name !== undefined) {
			if (filename !== undefined) {
				form.file ??= { name: filename, content: Buffer.from(content) };
			} else if (!form.fields.has(name)) {
				form.fields.set(name, content.toString("utf8"));
			}
		}
		at = next;
	}
}
