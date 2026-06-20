import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { getScreenshotsDir } from "./paths";

function isSubpath(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	return (
		rel === "" ||
		(!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))
	);
}

export function getSafeScreenshotRealPath(path: string): string | null {
	if (!existsSync(path)) return null;

	try {
		const screenshotsRoot = realpathSync(getScreenshotsDir());
		const realPath = realpathSync(path);
		return isSubpath(screenshotsRoot, realPath) ? realPath : null;
	} catch {
		return null;
	}
}
