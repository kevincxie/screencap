import { describe, expect, it } from "vitest";
import { isLoopbackBaseUrl } from "../LocalEndpoint";

describe("isLoopbackBaseUrl", () => {
	it("allows localhost and loopback IPs", () => {
		expect(isLoopbackBaseUrl("http://localhost:11434/v1")).toBe(true);
		expect(isLoopbackBaseUrl("http://127.0.0.1:11434/v1")).toBe(true);
		expect(isLoopbackBaseUrl("http://127.42.0.1:11434/v1")).toBe(true);
		expect(isLoopbackBaseUrl("http://[::1]:11434/v1")).toBe(true);
	});

	it("rejects remote and private non-loopback endpoints", () => {
		expect(isLoopbackBaseUrl("https://example.com/v1")).toBe(false);
		expect(isLoopbackBaseUrl("http://192.168.1.20:11434/v1")).toBe(false);
		expect(isLoopbackBaseUrl("http://10.0.0.2:11434/v1")).toBe(false);
		expect(isLoopbackBaseUrl("file:///tmp/socket")).toBe(false);
	});
});
