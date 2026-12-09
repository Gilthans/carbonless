import { UploadIcon, XIcon } from "@primer/octicons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import {
	ARTIFACT_LIMITS,
	artifactMediaTypeOf,
	isArtifactPath,
} from "../../shared/artifacts";
import { ARTIFACTS_KEY, postArtifact } from "../api";
import { SpinnerIcon } from "../Spinner";
import { Tooltip } from "../Tooltip";

/**
 * Attaches a file to the review (CAR-438): a file, its side (the head by
 * default) and its path (the file's name by default). The path is checked
 * here as the server checks it (the server stays the authority); its
 * refusals (400, 413, 415) show in the panel, short.
 */

/** What's wrong with an upload before it is sent; null when nothing. */
function problem(file: File | null, path: string): string | null {
	if (!file) return null;
	if (!isArtifactPath(path)) return "Unsafe path";
	if (!artifactMediaTypeOf(path)) return "File type not taken";
	if (file.size > ARTIFACT_LIMITS.fileBytes) {
		return `Over ${ARTIFACT_LIMITS.fileBytes / 1024 / 1024} MB`;
	}
	return null;
}

const BUTTON =
	"flex h-10 w-10 items-center justify-center rounded-md text-muted hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent";

/** The tree's size: a tree action's on a mouse, 40px on touch (principle 5). */
const TREE_BUTTON =
	"flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent pointer-coarse:h-10 pointer-coarse:w-10";

export function UploadButton() {
	const [open, setOpen] = useState(false);
	const [file, setFile] = useState<File | null>(null);
	const [path, setPath] = useState("");
	const [side, setSide] = useState<"base" | "head">("head");
	const client = useQueryClient();
	const panelId = useId();
	const titleId = useId();
	const fileInput = useRef<HTMLInputElement>(null);
	const upload = useMutation({
		mutationFn: postArtifact,
		onSuccess: () => {
			void client.invalidateQueries({ queryKey: ARTIFACTS_KEY });
			setOpen(false);
			setFile(null);
			setPath("");
		},
	});
	// A modal in the top layer: the tree's column (which scrolls, and
	// clips) never cuts it, and on a phone it sits over the sheet.
	const dialog = useRef<HTMLDialogElement>(null);
	useEffect(() => {
		const d = dialog.current;
		if (!open || !d) return;
		if (typeof d.showModal === "function" && !d.open) d.showModal();
		else d.setAttribute("open", "");
		fileInput.current?.focus();
	}, [open]);
	const wrong = problem(file, path);
	const error = wrong ?? (upload.isError ? upload.error.message : null);
	const close = () => {
		setOpen(false);
		upload.reset();
	};
	return (
		<div className="relative">
			<Tooltip content="Attach a file" describe={false}>
				{(trigger) => (
					<button
						type="button"
						{...trigger}
						aria-label="Attach a file"
						aria-expanded={open}
						aria-controls={open ? panelId : undefined}
						onClick={() => (open ? close() : setOpen(true))}
						className={TREE_BUTTON}
					>
						<UploadIcon size={16} aria-hidden />
					</button>
				)}
			</Tooltip>
			{open && (
				<dialog
					ref={dialog}
					id={panelId}
					aria-labelledby={titleId}
					onCancel={(e) => {
						e.preventDefault();
						close();
					}}
					onKeyDown={(e) => {
						if (e.key === "Escape") close();
					}}
					onClick={(e) => {
						// A click on the backdrop lands on the dialog itself.
						if (e.target === dialog.current) close();
					}}
					className="m-auto w-[min(22rem,calc(100vw-2rem))] rounded-lg border border-line-strong bg-raised p-0 text-sm text-ink shadow-control backdrop:bg-canvas/60"
				>
					<form
						onSubmit={(e) => {
							e.preventDefault();
							if (file && !wrong) upload.mutate({ side, path, file });
						}}
						className="grid gap-2 p-3"
					>
						<div className="flex items-center justify-between">
							<h2 id={titleId} className="font-semibold text-ink">
								Attach a file
							</h2>
							<button
								type="button"
								aria-label="Close"
								onClick={close}
								className={BUTTON}
							>
								<XIcon size={16} aria-hidden />
							</button>
						</div>
						<label className="grid gap-1 text-xs text-muted">
							File
							<input
								ref={fileInput}
								type="file"
								onChange={(e) => {
									const picked = e.target.files?.[0] ?? null;
									setFile(picked);
									if (picked) setPath(picked.name);
									upload.reset();
								}}
								className="min-h-10 min-w-0 text-xs text-ink"
							/>
						</label>
						<fieldset className="flex gap-1">
							<legend className="sr-only">Side</legend>
							{(["base", "head"] as const).map((s) => (
								<label
									key={s}
									className="flex min-h-10 flex-1 cursor-pointer items-center justify-center rounded-md border border-line-strong text-xs font-medium text-muted has-checked:bg-accent has-checked:text-canvas has-focus-visible:outline-2 has-focus-visible:outline-accent"
								>
									<input
										type="radio"
										name={`${panelId}-side`}
										value={s}
										checked={side === s}
										onChange={() => setSide(s)}
										className="sr-only"
									/>
									{s === "base" ? "Base" : "Head"}
								</label>
							))}
						</fieldset>
						<label className="grid gap-1 text-xs text-muted">
							Path
							<input
								type="text"
								value={path}
								onChange={(e) => {
									setPath(e.target.value);
									upload.reset();
								}}
								spellCheck={false}
								className="min-h-10 min-w-0 rounded-md border border-line-strong bg-surface px-2 font-mono text-xs text-ink focus-visible:outline-2 focus-visible:outline-accent"
							/>
						</label>
						{error && (
							<p role="alert" className="text-xs text-bad">
								{error}
							</p>
						)}
						<button
							type="submit"
							disabled={!file || wrong !== null || upload.isPending}
							className="flex min-h-10 items-center justify-center gap-2 rounded-md bg-accent px-3 text-sm font-semibold text-canvas disabled:cursor-not-allowed disabled:opacity-50"
						>
							{upload.isPending && <SpinnerIcon size={14} />}
							Attach
						</button>
					</form>
				</dialog>
			)}
		</div>
	);
}
