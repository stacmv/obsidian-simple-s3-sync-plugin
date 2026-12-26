/**
 * Copying text to the clipboard.
 *
 * Obsidian's API has no clipboard helper, and the platform clipboard is not
 * reachable in every environment the plugin runs in: on a phone the plugin
 * lives in a WebView where `navigator.clipboard` needs a secure context and
 * a user gesture, and in an old WebView it may be missing entirely.
 *
 * So: try the async clipboard, and fall back to the classic selection trick
 * with a hidden textarea, which works wherever a DOM exists.
 */

/** True when the text made it to the clipboard. */
export async function copyText(text: string): Promise<boolean> {
	if (!text) return false;

	// The modern path. Requires a user gesture and a secure context.
	try {
		if (navigator?.clipboard?.writeText) {
			await navigator.clipboard.writeText(text);
			return true;
		}
	} catch {
		// Fall through to the fallback below.
	}

	// The fallback: put the text in a textarea, select it, copy.
	try {
		const area = document.createElement("textarea");
		area.value = text;
		// Keep it out of sight and out of the way of the scroll position.
		area.setAttribute("readonly", "");
		area.style.position = "fixed";
		area.style.top = "0";
		area.style.left = "-9999px";
		area.style.opacity = "0";
		document.body.appendChild(area);
		area.select();
		// iOS Safari refuses to copy from a readonly textarea.
		area.setSelectionRange(0, text.length);
		const ok = document.execCommand("copy");
		document.body.removeChild(area);
		return ok;
	} catch {
		return false;
	}
}
