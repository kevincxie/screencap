import { afterEach, describe, expect, it, vi } from "vitest";
import { isLoopbackBaseUrl } from "../LocalEndpoint";

afterEach(() => {
	vi.unstubAllGlobals();
});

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

describe("testLocalOpenAiConnection", () => {
	it("uses enough output tokens for local reasoning models", async () => {
		const fetchMock = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					choices: [
						{
							message: { content: '{"ok": true}' },
							finish_reason: "stop",
						},
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);
		vi.stubGlobal("fetch", fetchMock);

		const { testLocalOpenAiConnection } = await import(
			"../LocalOpenAIProvider"
		);
		const result = await testLocalOpenAiConnection({
			baseUrl: "http://localhost:1234/v1",
			model: "google/gemma-4-e4b",
		});

		expect(result).toEqual({ success: true });
		const requestBody = JSON.parse(
			fetchMock.mock.calls[0]?.[1]?.body as string,
		) as {
			max_tokens?: number;
			response_format?: { type?: string; json_schema?: { name?: string } };
		};
		expect(requestBody.max_tokens).toBe(256);
		expect(requestBody.response_format?.type).toBe("json_schema");
		expect(requestBody.response_format?.json_schema?.name).toBe("ping_result");
	});

	it("reports reasoning-only responses clearly", async () => {
		const fetchMock = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					choices: [
						{
							message: {
								content: "",
								reasoning_content: "Thinking Process:",
							},
							finish_reason: "length",
						},
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);
		vi.stubGlobal("fetch", fetchMock);

		const { testLocalOpenAiConnection } = await import(
			"../LocalOpenAIProvider"
		);
		const result = await testLocalOpenAiConnection({
			baseUrl: "http://localhost:1234/v1",
			model: "google/gemma-4-e4b",
		});

		expect(result.success).toBe(false);
		expect(result.error).toContain("reasoning text");
		expect(result.error).toContain("token limit");
	});

	it("uses the first schema-valid JSON object from the response", async () => {
		const fetchMock = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					choices: [
						{
							message: {
								content: 'Draft: {"ok": "true"}\n```json\n{"ok": true}\n```',
							},
							finish_reason: "stop",
						},
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);
		vi.stubGlobal("fetch", fetchMock);

		const { testLocalOpenAiConnection } = await import(
			"../LocalOpenAIProvider"
		);
		const result = await testLocalOpenAiConnection({
			baseUrl: "http://localhost:1234/v1",
			model: "google/gemma-4-e4b",
		});

		expect(result).toEqual({ success: true });
	});

	it("uses a larger output budget and final-json instruction for classification", async () => {
		const fetchMock = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					choices: [
						{
							message: {
								content: JSON.stringify({
									category: "Work",
									subcategories: ["Coding"],
									project: null,
									project_progress: { shown: false, confidence: 0 },
									potential_progress: false,
									tags: ["coding"],
									confidence: 0.8,
									caption: "Coding in Cursor",
									addiction_triage: {
										tracking_enabled: false,
										potentially_addictive: false,
										candidates: [],
									},
								}),
							},
							finish_reason: "stop",
						},
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);
		vi.stubGlobal("fetch", fetchMock);

		const { localOpenAiProvider } = await import("../LocalOpenAIProvider");
		const result = await localOpenAiProvider.classify(
			{ imageBase64: "", context: null, ocrText: "Cursor editor" },
			{
				mode: "hybrid",
				apiKey: null,
				allowVisionUploads: false,
				cloudModel: null,
				localBaseUrl: "http://localhost:1234/v1",
				localModel: "google/gemma-4-e4b",
			},
		);

		expect(result?.category).toBe("Work");
		const requestBody = JSON.parse(
			fetchMock.mock.calls[0]?.[1]?.body as string,
		) as {
			max_tokens?: number;
			messages?: Array<{ role: string; content: string }>;
			response_format?: { type?: string; json_schema?: { name?: string } };
		};
		expect(requestBody.max_tokens).toBe(2048);
		expect(requestBody.messages?.[0]?.content).toContain(
			"Emit only the final JSON object",
		);
		expect(requestBody.response_format?.type).toBe("json_schema");
		expect(requestBody.response_format?.json_schema?.name).toBe(
			"classification_stage1",
		);
	});
});
