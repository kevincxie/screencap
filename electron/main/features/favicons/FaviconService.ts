import { promises as dns } from "node:dns";
import { existsSync, writeFileSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { join } from "node:path";
import type { IncomingMessage } from "electron";
import { net } from "electron";
import {
	getFaviconPath,
	upsertFavicon,
} from "../../infra/db/repositories/FaviconRepository";
import { getFaviconsDir } from "../../infra/paths";
import { isOfflineMode } from "../../infra/settings";
import { broadcastEventsChanged } from "../../infra/windows";

const FETCH_TIMEOUT_MS = 5000;
const MAX_HTML_BYTES = 1_000_000;
const MAX_ICON_BYTES = 1_500_000;
const MAX_REDIRECTS = 3;

const blockedIpRanges = new BlockList();
blockedIpRanges.addSubnet("0.0.0.0", 8, "ipv4");
blockedIpRanges.addSubnet("10.0.0.0", 8, "ipv4");
blockedIpRanges.addSubnet("100.64.0.0", 10, "ipv4");
blockedIpRanges.addSubnet("127.0.0.0", 8, "ipv4");
blockedIpRanges.addSubnet("169.254.0.0", 16, "ipv4");
blockedIpRanges.addSubnet("172.16.0.0", 12, "ipv4");
blockedIpRanges.addSubnet("192.168.0.0", 16, "ipv4");
blockedIpRanges.addSubnet("198.18.0.0", 15, "ipv4");
blockedIpRanges.addSubnet("224.0.0.0", 4, "ipv4");
blockedIpRanges.addAddress("::", "ipv6");
blockedIpRanges.addAddress("::1", "ipv6");
blockedIpRanges.addSubnet("fc00::", 7, "ipv6");
blockedIpRanges.addSubnet("fe80::", 10, "ipv6");
blockedIpRanges.addSubnet("ff00::", 8, "ipv6");

function stripIpv6Brackets(hostname: string): string {
	return hostname.startsWith("[") && hostname.endsWith("]")
		? hostname.slice(1, -1)
		: hostname;
}

function ipv4FromMappedIpv6(address: string): string | null {
	const lower = address.toLowerCase();
	const dotted = lower.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
	if (dotted) return dotted[1];

	const hex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
	if (!hex) return null;

	const high = Number.parseInt(hex[1], 16);
	const low = Number.parseInt(hex[2], 16);
	return `${(high >> 8) & 255}.${high & 255}.${(low >> 8) & 255}.${low & 255}`;
}

function isBlockedIp(address: string, family?: number): boolean {
	const mappedIpv4 = ipv4FromMappedIpv6(address);
	if (mappedIpv4) return isBlockedIp(mappedIpv4, 4);

	const detectedFamily = family ?? isIP(address);
	if (detectedFamily === 4) return blockedIpRanges.check(address, "ipv4");
	if (detectedFamily === 6) return blockedIpRanges.check(address, "ipv6");
	return true;
}

async function hostnameResolvesToBlockedIp(hostname: string): Promise<boolean> {
	const h = stripIpv6Brackets(hostname.trim().toLowerCase());
	if (!h || h === "localhost" || h.endsWith(".localhost")) return true;

	const literalFamily = isIP(h);
	if (literalFamily) return isBlockedIp(h, literalFamily);

	const addresses = await dns.lookup(h, { all: true });
	return addresses.some((entry) => isBlockedIp(entry.address, entry.family));
}

async function toSafeHttpUrl(input: string): Promise<string | null> {
	try {
		const u = new URL(input);
		if (u.protocol !== "https:" && u.protocol !== "http:") return null;
		if (await hostnameResolvesToBlockedIp(u.hostname)) return null;
		return u.toString();
	} catch {
		return null;
	}
}

// Makes a single HTTP request using net.request with redirect:"manual".
// Returns {kind:"response"} on a non-redirect response, {kind:"redirect"} when
// the server redirects (Location captured before the request is cancelled), or
// null on network/timeout error.
type OneRequestResult =
	| { kind: "response"; res: IncomingMessage }
	| { kind: "redirect"; location: string }
	| null;

function requestOnce(url: string): Promise<OneRequestResult> {
	return new Promise((resolve) => {
		let done = false;
		let capturedRedirect: string | null = null;

		const finish = (result: OneRequestResult) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve(result);
		};

		const req = net.request({ url, redirect: "manual" });

		const timer = setTimeout(() => finish(null), FETCH_TIMEOUT_MS);

		// redirect event fires before the request is cancelled; followRedirect() is not
		// called, so the request closes and we re-validate the Location asynchronously.
		req.on("redirect", (_code, _method, location) => {
			capturedRedirect = location;
		});

		req.on("response", (res) => {
			finish({ kind: "response", res });
		});

		// Both error and close fire when a redirect is not followed; whichever arrives
		// first resolves the promise.
		const onTerminate = () => {
			finish(
				capturedRedirect !== null
					? { kind: "redirect", location: capturedRedirect }
					: null,
			);
		};
		req.on("error", onTerminate);
		req.on("close", onTerminate);

		req.end();
	});
}

// Fetches a URL following redirects up to MAX_REDIRECTS, running each hop's
// Location through the full async DNS/private-IP validation before fetching.
async function safeHttpFetch(
	startUrl: string,
): Promise<{ res: IncomingMessage; finalUrl: string } | null> {
	let currentUrl = await toSafeHttpUrl(startUrl);
	if (!currentUrl) return null;

	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const result = await requestOnce(currentUrl);
		if (!result) return null;
		if (result.kind === "response") {
			return { res: result.res, finalUrl: currentUrl };
		}

		// Redirect: validate the Location before following it.
		let nextUrl: string | null;
		try {
			nextUrl = await toSafeHttpUrl(new URL(result.location, currentUrl).href);
		} catch {
			return null;
		}
		if (!nextUrl) return null;
		currentUrl = nextUrl;
	}

	return null;
}

function getHeader(res: IncomingMessage, name: string): string | null {
	const v = res.headers[name.toLowerCase()];
	if (!v) return null;
	return Array.isArray(v) ? (v[0] ?? null) : v;
}

function isOk(res: IncomingMessage): boolean {
	const code = res.statusCode ?? 0;
	return code >= 200 && code < 300;
}

function readBody(
	res: IncomingMessage,
	maxBytes: number,
): Promise<Buffer | null> {
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		let total = 0;
		let exceeded = false;

		res.on("data", (chunk: Buffer) => {
			if (exceeded) return;
			total += chunk.length;
			if (total > maxBytes) {
				exceeded = true;
				resolve(null);
				return;
			}
			chunks.push(chunk);
		});
		res.on("end", () => {
			if (!exceeded) resolve(Buffer.concat(chunks));
		});
		res.on("error", () => resolve(null));
	});
}

function normalizeHost(host: string): string {
	return host.trim().toLowerCase();
}

function safeFileBase(host: string): string {
	return normalizeHost(host).replace(/[^a-z0-9.-]/g, "_");
}

function inferExtension(contentType: string | null, url: string): string {
	const ct = (contentType ?? "").toLowerCase();
	if (ct.includes("svg")) return "svg";
	if (ct.includes("png")) return "png";
	if (ct.includes("webp")) return "webp";
	if (ct.includes("jpeg") || ct.includes("jpg")) return "jpg";
	if (ct.includes("gif")) return "gif";
	if (ct.includes("icon")) return "ico";

	const m = url.toLowerCase().match(/\.([a-z0-9]{2,5})(?:\?|#|$)/);
	return m?.[1] ?? "ico";
}

function isValidIconResponse(contentType: string | null): boolean {
	const ct = (contentType ?? "").toLowerCase();
	return ct.startsWith("image/");
}

function extractIconUrls(html: string, baseUrl: string): string[] {
	const out: string[] = [];
	const linkTags = html.match(/<link\b[^>]*>/gi) ?? [];

	for (const tag of linkTags) {
		const relMatch = tag.match(/\brel\s*=\s*["']([^"']+)["']/i);
		const rel = relMatch?.[1]?.toLowerCase() ?? "";
		if (!rel.includes("icon")) continue;

		const hrefMatch = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i);
		const href = hrefMatch?.[1] ?? "";
		if (!href || href.startsWith("data:")) continue;

		try {
			out.push(new URL(href, baseUrl).href);
		} catch {}
	}

	return out;
}

async function tryDownloadIcon(url: string): Promise<{
	bytes: Uint8Array;
	contentType: string | null;
	url: string;
} | null> {
	try {
		const fetched = await safeHttpFetch(url);
		if (!fetched) return null;

		const { res, finalUrl } = fetched;
		if (!isOk(res)) return null;

		const contentType = getHeader(res, "content-type");
		if (!isValidIconResponse(contentType)) return null;

		const buf = await readBody(res, MAX_ICON_BYTES);
		if (!buf || buf.byteLength === 0) return null;

		return { bytes: new Uint8Array(buf), contentType, url: finalUrl };
	} catch {
		return null;
	}
}

async function discoverCandidateUrls(
	host: string,
	urlCanonical: string | null,
): Promise<string[]> {
	const candidates: string[] = [];

	if (urlCanonical) {
		try {
			const u = new URL(urlCanonical);
			candidates.push(new URL("/favicon.ico", u.origin).href);
			candidates.push(u.origin);
		} catch {}
	}

	candidates.push(`https://${host}/favicon.ico`);
	candidates.push(`http://${host}/favicon.ico`);
	candidates.push(`https://${host}`);
	candidates.push(`http://${host}`);

	const firstPage = candidates.find((u) => !u.endsWith("/favicon.ico")) ?? null;
	if (!firstPage) return candidates;

	try {
		const fetched = await safeHttpFetch(firstPage);
		if (!fetched) return candidates;

		const { res, finalUrl } = fetched;
		if (!isOk(res)) return candidates;
		const ct = getHeader(res, "content-type") ?? "";
		if (!ct.toLowerCase().includes("text/html")) return candidates;

		const contentLength = Number(getHeader(res, "content-length") ?? "0");
		if (contentLength > MAX_HTML_BYTES) return candidates;

		const buf = await readBody(res, MAX_HTML_BYTES);
		if (!buf) return candidates;
		const html = buf.toString("utf8");
		if (html.length > MAX_HTML_BYTES) return candidates;

		const discovered = extractIconUrls(html, finalUrl);
		return [...discovered, ...candidates];
	} catch {
		return candidates;
	}
}

const inflight = new Map<string, Promise<string | null>>();

export async function ensureFavicon(
	host: string,
	urlCanonical: string | null,
): Promise<string | null> {
	if (isOfflineMode()) return null;

	const key = normalizeHost(host);
	const existing = getFaviconPath(key);
	if (existing && existsSync(existing)) return existing;

	const inProgress = inflight.get(key);
	if (inProgress) return inProgress;

	const task = (async () => {
		const urls = await discoverCandidateUrls(key, urlCanonical);

		for (const url of urls) {
			const result = await tryDownloadIcon(url);
			if (!result) continue;

			const ext = inferExtension(result.contentType, result.url);
			const filePath = join(getFaviconsDir(), `${safeFileBase(key)}.${ext}`);

			try {
				writeFileSync(filePath, result.bytes);
			} catch {
				continue;
			}

			upsertFavicon(key, filePath, Date.now());
			broadcastEventsChanged();
			return filePath;
		}

		return null;
	})();

	inflight.set(key, task);
	try {
		return await task;
	} finally {
		inflight.delete(key);
	}
}
