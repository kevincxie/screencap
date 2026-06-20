import { z } from "zod";
import type {
	ClassificationResult,
	LLMTestResult,
} from "../../../../shared/types";
import { getMemories } from "../../../infra/db/repositories/MemoryRepository";
import {
	buildAddictionOptions,
	buildSystemPromptStage1TextOnly,
} from "../../llm/prompts";
import {
	type ClassificationStage1,
	ClassificationStage1Schema,
} from "../../llm/schemas";
import type { ClassificationProvider, ProviderAvailability } from "../types";
import { assertLoopbackBaseUrl, isLoopbackBaseUrl } from "./LocalEndpoint";

const OCR_MAX_CHARS = 12_000;
const FALLBACK_CONFIDENCE_THRESHOLD = 0.55;
const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_TEST_TIMEOUT_MS = 15_000;
const TEST_MAX_TOKENS = 256;
const CLASSIFICATION_MAX_TOKENS = 2_048;
const LOCAL_JSON_ONLY_INSTRUCTION =
	"Emit only the final JSON object in message.content. Do not include reasoning, markdown, code fences, comments, or explanatory text. Escape quotes inside string values.";

type JsonSchemaResponseFormat = {
	type: "json_schema";
	json_schema: {
		name: string;
		schema: Record<string, unknown>;
	};
};

type OpenAiChatCompletionResponse = {
	choices?: Array<{
		finish_reason?: string | null;
		message?: {
			content?: string;
			reasoning_content?: string;
		};
	}>;
};

const PingResponseFormat: JsonSchemaResponseFormat = {
	type: "json_schema",
	json_schema: {
		name: "ping_result",
		schema: {
			type: "object",
			properties: {
				ok: { const: true },
			},
			required: ["ok"],
			additionalProperties: false,
		},
	},
};

const ClassificationStage1ResponseFormat: JsonSchemaResponseFormat = {
	type: "json_schema",
	json_schema: {
		name: "classification_stage1",
		schema: {
			type: "object",
			properties: {
				category: {
					enum: ["Study", "Work", "Leisure", "Chores", "Social", "Unknown"],
				},
				subcategories: {
					type: "array",
					items: { type: "string" },
				},
				project: {
					anyOf: [{ type: "string" }, { type: "null" }],
				},
				project_progress: {
					type: "object",
					properties: {
						shown: { type: "boolean" },
						confidence: { type: "number", minimum: 0, maximum: 1 },
					},
					required: ["shown", "confidence"],
					additionalProperties: false,
				},
				potential_progress: { type: "boolean" },
				tags: {
					type: "array",
					items: { type: "string" },
				},
				confidence: { type: "number", minimum: 0, maximum: 1 },
				caption: { type: "string" },
				addiction_triage: {
					type: "object",
					properties: {
						tracking_enabled: { type: "boolean" },
						potentially_addictive: { type: "boolean" },
						candidates: {
							type: "array",
							items: {
								type: "object",
								properties: {
									addiction_id: { type: "string" },
									likelihood: { type: "number", minimum: 0, maximum: 1 },
									evidence: {
										type: "array",
										items: { type: "string" },
									},
									rationale: { type: "string" },
								},
								required: [
									"addiction_id",
									"likelihood",
									"evidence",
									"rationale",
								],
								additionalProperties: false,
							},
						},
					},
					required: ["tracking_enabled", "potentially_addictive", "candidates"],
					additionalProperties: false,
				},
			},
			required: [
				"category",
				"subcategories",
				"project",
				"project_progress",
				"potential_progress",
				"tags",
				"confidence",
				"caption",
				"addiction_triage",
			],
			additionalProperties: false,
		},
	},
};

function normalizeBaseUrl(baseUrl: string): string {
	return baseUrl.trim().replace(/\/+$/, "");
}

function buildChatCompletionsUrl(baseUrl: string): string {
	assertLoopbackBaseUrl(baseUrl);
	const base = normalizeBaseUrl(baseUrl);
	if (base.endsWith("/chat/completions")) return base;
	return `${base}/chat/completions`;
}

function jsonObjectCandidates(text: string): string[] {
	const candidates: string[] = [];
	let start = -1;
	let depth = 0;
	let inString = false;
	let escaped = false;

	for (let i = 0; i < text.length; i++) {
		const ch = text[i];

		if (inString) {
			if (escaped) {
				escaped = false;
			} else if (ch === "\\") {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}

		if (ch === '"') {
			inString = true;
			continue;
		}

		if (ch === "{") {
			if (depth === 0) start = i;
			depth++;
			continue;
		}

		if (ch === "}" && depth > 0) {
			depth--;
			if (depth === 0 && start >= 0) {
				candidates.push(text.slice(start, i + 1));
				start = -1;
			}
		}
	}

	return candidates;
}

function getFirstMessageContent(data: OpenAiChatCompletionResponse): string {
	const choice = data.choices?.[0];
	const content = choice?.message?.content?.trim();
	if (content) return content;

	if (choice?.message?.reasoning_content) {
		if (choice.finish_reason === "length") {
			throw new Error(
				"Local model returned only reasoning text and hit the token limit before producing a final answer",
			);
		}
		throw new Error(
			"Local model returned reasoning text but no final answer content",
		);
	}

	if (choice?.finish_reason === "length") {
		throw new Error(
			"Local model hit the token limit before producing a response",
		);
	}

	throw new Error("No response from local model");
}

function parseFirstValidJson<T>(content: string, schema: z.ZodType<T>): T {
	const candidates = jsonObjectCandidates(content);
	if (candidates.length === 0) throw new Error("No JSON found in response");

	let lastError: unknown = null;
	for (const candidate of candidates) {
		try {
			return schema.parse(JSON.parse(candidate));
		} catch (error) {
			lastError = error;
		}
	}

	throw lastError ?? new Error("No schema-valid JSON found in response");
}

async function callLocalOpenAi<T>(
	params: {
		baseUrl: string;
		model: string;
		messages: unknown[];
		maxTokens?: number;
		temperature?: number;
		timeoutMs?: number;
		responseFormat?: JsonSchemaResponseFormat;
	},
	schema: z.ZodType<T>,
): Promise<T> {
	const url = buildChatCompletionsUrl(params.baseUrl);
	const body: Record<string, unknown> = {
		model: params.model,
		messages: params.messages,
	};
	if (params.maxTokens !== undefined) body.max_tokens = params.maxTokens;
	if (params.temperature !== undefined) body.temperature = params.temperature;
	if (params.responseFormat) body.response_format = params.responseFormat;

	const controller = new AbortController();
	const timeout = setTimeout(
		() => controller.abort(),
		params.timeoutMs ?? DEFAULT_TIMEOUT_MS,
	);
	let response: Response;
	try {
		response = await fetch(url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
			redirect: "error",
			signal: controller.signal,
		});
	} finally {
		clearTimeout(timeout);
	}

	if (!response.ok) {
		const error = await response.text();
		throw new Error(`Local OpenAI error: ${response.status} - ${error}`);
	}

	const data = (await response.json()) as OpenAiChatCompletionResponse;
	const content = getFirstMessageContent(data);

	return parseFirstValidJson(content, schema);
}

export async function testLocalOpenAiConnection(input: {
	baseUrl: string;
	model: string;
}): Promise<LLMTestResult> {
	const PingSchema = z.object({ ok: z.literal(true) });

	try {
		await callLocalOpenAi(
			{
				baseUrl: input.baseUrl,
				model: input.model,
				messages: [
					{
						role: "system",
						content: `Return ONLY valid JSON: {"ok": true}\n\n${LOCAL_JSON_ONLY_INSTRUCTION}`,
					},
					{ role: "user", content: "ping" },
				],
				maxTokens: TEST_MAX_TOKENS,
				temperature: 0,
				timeoutMs: DEFAULT_TEST_TIMEOUT_MS,
				responseFormat: PingResponseFormat,
			},
			PingSchema,
		);
		return { success: true };
	} catch (error) {
		return { success: false, error: String(error) };
	}
}

function normalizeProjectProgress(stage1: ClassificationStage1): {
	shown: boolean;
	confidence: number;
} {
	if (!stage1.project || !stage1.project_progress.shown) {
		return { shown: false, confidence: 0 };
	}
	return { shown: true, confidence: stage1.project_progress.confidence };
}

export const localOpenAiProvider: ClassificationProvider = {
	id: "local.http",

	async isAvailable(ctx): Promise<ProviderAvailability> {
		if (ctx.mode === "off")
			return { available: false, reason: "AI is disabled" };
		if (ctx.mode === "cloud")
			return { available: false, reason: "Local providers disabled" };
		if (!ctx.localBaseUrl)
			return { available: false, reason: "No local base URL configured" };
		if (!ctx.localModel)
			return { available: false, reason: "No local model configured" };
		if (!isLoopbackBaseUrl(ctx.localBaseUrl)) {
			return {
				available: false,
				reason: "Local LLM base URL must use localhost, 127.0.0.0/8, or ::1",
			};
		}
		return { available: true, reason: null };
	},

	async classify(input, ctx): Promise<ClassificationResult | null> {
		if (!ctx.localBaseUrl || !ctx.localModel) return null;

		const memories = getMemories();
		const addictions = buildAddictionOptions(memories);
		const ocrText = (input.ocrText ?? "").trim().slice(0, OCR_MAX_CHARS);
		if (!input.context && ocrText.length === 0) return null;

		const stage1 = await callLocalOpenAi<ClassificationStage1>(
			{
				baseUrl: ctx.localBaseUrl,
				model: ctx.localModel,
				messages: [
					{
						role: "system",
						content: `${buildSystemPromptStage1TextOnly(
							memories,
							addictions,
							input.context,
						)}\n\n${LOCAL_JSON_ONLY_INSTRUCTION}`,
					},
					{
						role: "user",
						content: JSON.stringify(
							{ ocr_text: ocrText.length > 0 ? ocrText : null },
							null,
							2,
						),
					},
				],
				maxTokens: CLASSIFICATION_MAX_TOKENS,
				temperature: 0,
				responseFormat: ClassificationStage1ResponseFormat,
			},
			ClassificationStage1Schema,
		);

		if (stage1.confidence < FALLBACK_CONFIDENCE_THRESHOLD) {
			return null;
		}

		const projectProgress = normalizeProjectProgress(stage1);
		const potentialProgress =
			!!stage1.project && !projectProgress.shown && stage1.potential_progress;

		return {
			category: stage1.category,
			subcategories: stage1.subcategories,
			project: stage1.project,
			project_progress: projectProgress,
			potential_progress: potentialProgress,
			tags: stage1.tags,
			confidence: stage1.confidence,
			caption: stage1.caption,
			tracked_addiction: { detected: false, name: null },
			addiction_candidate: null,
			addiction_confidence: null,
			addiction_prompt: null,
		};
	},
};
