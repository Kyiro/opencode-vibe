/**
 * Opening a URL in the human's browser, the way Vibe's `webbrowser.open` does.
 *
 * The sign-in flow reports the URL to OpenCode as well, which renders it with a
 * click hint and a copy binding. Opening it here is best effort: on a headless
 * or remote machine there may be no handler, and the printed URL is still usable.
 */

import { spawn } from "node:child_process";

/** Spawn the platform's URL opener without waiting for it. */
export function openBrowser(url: string): void {
	const [command, args] = openCommand(url);
	try {
		const child = spawn(command, args, { stdio: "ignore", detached: true });
		// A missing opener is not an error worth surfacing: OpenCode shows the URL anyway.
		child.on("error", () => {});
		child.unref();
	} catch {
		// Same reasoning: the URL stays available in the login dialog.
	}
}

function openCommand(url: string): [string, string[]] {
	if (process.platform === "darwin") return ["open", [url]];
	if (process.platform === "win32") return ["rundll32", ["url.dll,FileProtocolHandler", url]];
	return ["xdg-open", [url]];
}
