/**
 * The pages that keep the plain canvas, no skull pattern (CAR-400; the
 * owner, 2026-12-02: "the background shouldn't be used in the Files changed
 * view"): a review's Files changed (`/r/$id/files`, router.tsx). index.html
 * sets `data-plain-canvas` from this same expression before the first paint
 * (plainCanvas.test.ts pins the copy); FilesPage keeps it in sync after.
 */
export const PLAIN_CANVAS_PATH = /^\/r\/[^/]+\/files\/?$/;
