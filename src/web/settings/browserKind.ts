/** What the extension can do in this browser: install it, or not here. */
export type BrowserKind = "chrome" | "mobile" | "other";

const MOBILE_UA = /Android|iPhone|iPad|iPod|Mobile/i;
const CHROMIUM_UA = /\b(Chrome|Chromium)\//;

/**
 * From the device, not the viewport: a phone or tablet (no extensions in
 * mobile Chrome) is "mobile" whatever its width, a narrow desktop window
 * isn't. Either signal says mobile: Client Hints' `mobile`, or the user
 * agent (an emulated phone may keep the desktop's hints). A desktop
 * browser that isn't Chromium (Firefox, Safari) can't take the Chrome
 * Web Store's extension: "other".
 */
export function browserKind(
	nav: Pick<Navigator, "userAgent"> & {
		userAgentData?: { mobile?: boolean };
	} = navigator,
): BrowserKind {
	if (nav.userAgentData?.mobile === true || MOBILE_UA.test(nav.userAgent)) {
		return "mobile";
	}
	return nav.userAgentData || CHROMIUM_UA.test(nav.userAgent)
		? "chrome"
		: "other";
}
