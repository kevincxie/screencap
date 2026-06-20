import { isIP } from "node:net";

function stripIpv6Brackets(hostname: string): string {
	return hostname.startsWith("[") && hostname.endsWith("]")
		? hostname.slice(1, -1)
		: hostname;
}

function isLoopbackHostname(hostname: string): boolean {
	const host = stripIpv6Brackets(hostname.trim().toLowerCase());
	if (host === "localhost") return true;

	const ipVersion = isIP(host);
	if (ipVersion === 4) return host.split(".")[0] === "127";
	if (ipVersion === 6) return host === "::1";

	return false;
}

export function isLoopbackBaseUrl(baseUrl: string): boolean {
	try {
		const url = new URL(baseUrl);
		if (url.protocol !== "http:" && url.protocol !== "https:") return false;
		return isLoopbackHostname(url.hostname);
	} catch {
		return false;
	}
}

export function assertLoopbackBaseUrl(baseUrl: string): void {
	if (!isLoopbackBaseUrl(baseUrl)) {
		throw new Error(
			"Local LLM base URL must use localhost, 127.0.0.0/8, or ::1",
		);
	}
}
