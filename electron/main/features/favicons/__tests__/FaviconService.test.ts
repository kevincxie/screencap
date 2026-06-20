import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { createTempDir } from "../../../testUtils/tmp";

let userDataDir = "";
let cleanup: (() => Promise<void>) | null = null;

const netRequest = vi.fn();
const dnsLookup = vi.fn();

const faviconPaths = new Map<string, string>();
const getFaviconPath = vi.fn((host: string) => faviconPaths.get(host) ?? null);
const upsertFavicon = vi.fn((host: string, path: string) => {
	faviconPaths.set(host, path);
});

const broadcastEventsChanged = vi.fn();

vi.mock("electron", () => ({
	app: {
		getPath: (name: string) => {
			if (name === "userData") return userDataDir;
			throw new Error("Unsupported app.getPath");
		},
	},
	net: {
		request: netRequest,
	},
	safeStorage: {
		isEncryptionAvailable: () => true,
		encryptString: (value: string) => Buffer.from(value),
		decryptString: (value: Buffer) => value.toString("utf8"),
	},
}));

vi.mock("node:dns", () => ({
	promises: {
		lookup: dnsLookup,
	},
}));

vi.mock("../../../infra/db/repositories/FaviconRepository", () => ({
	getFaviconPath,
	upsertFavicon,
}));

vi.mock("../../../infra/windows", () => ({
	broadcastEventsChanged,
}));

// ---------- mock helpers ----------

type MockResponse = {
	statusCode: number;
	headers: Record<string, string>;
	body?: string | Uint8Array;
};

// Creates a mock IncomingMessage EventEmitter. Emits data/end after a tick so
// callers have a chance to attach listeners before the events fire.
function makeMockIncomingMessage(opts: MockResponse): EventEmitter {
	const emitter = new EventEmitter();
	Object.assign(emitter, {
		statusCode: opts.statusCode,
		headers: opts.headers,
	});
	setImmediate(() => {
		if (opts.body !== undefined) {
			const buf =
				typeof opts.body === "string"
					? Buffer.from(opts.body, "utf8")
					: Buffer.from(opts.body);
			emitter.emit("data", buf);
		}
		emitter.emit("end");
	});
	return emitter;
}

type RequestBehavior =
	| { kind: "response"; opts: MockResponse }
	| { kind: "redirect"; location: string }
	| { kind: "error" };

// Creates a mock ClientRequest that behaves according to `behavior`.
// Fires its event after a tick so listeners can be attached first.
function makeMockRequest(behavior: RequestBehavior): EventEmitter & {
	abort: ReturnType<typeof vi.fn>;
	end: ReturnType<typeof vi.fn>;
} {
	const req = new EventEmitter() as EventEmitter & {
		abort: ReturnType<typeof vi.fn>;
		end: ReturnType<typeof vi.fn>;
	};
	req.abort = vi.fn();
	req.end = vi.fn(() => {
		setImmediate(() => {
			if (behavior.kind === "response") {
				req.emit("response", makeMockIncomingMessage(behavior.opts));
			} else if (behavior.kind === "redirect") {
				req.emit("redirect", 301, "GET", behavior.location, {});
				// followRedirect() not called → request closes
				setImmediate(() => req.emit("close"));
			} else {
				req.emit("error", new Error("network error"));
			}
		});
		return req;
	});
	return req;
}

// ---------- tests ----------

describe("ensureFavicon", () => {
	beforeAll(async () => {
		const tmp = await createTempDir("screencap-favicon-test-");
		userDataDir = tmp.dir;
		cleanup = tmp.cleanup;
	});

	afterAll(async () => {
		await cleanup?.();
	});

	beforeEach(() => {
		faviconPaths.clear();
		vi.clearAllMocks();
		vi.resetModules();
		dnsLookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
	});

	it("blocks localhost/private ranges", async () => {
		const { ensureFavicon } = await import("../FaviconService");

		const res = await ensureFavicon("localhost", null);
		expect(res).toBeNull();
		expect(netRequest).not.toHaveBeenCalled();
		expect(upsertFavicon).not.toHaveBeenCalled();
	});

	it("blocks hosts that resolve to private ranges", async () => {
		dnsLookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
		const { ensureFavicon } = await import("../FaviconService");

		const res = await ensureFavicon("example.com", null);
		expect(res).toBeNull();
		expect(netRequest).not.toHaveBeenCalled();
		expect(upsertFavicon).not.toHaveBeenCalled();
	});

	it("dedupes inflight requests and persists a downloaded icon", async () => {
		netRequest.mockImplementation(({ url }: { url: string }) => {
			if (url === "https://example.com" || url === "https://example.com/") {
				return makeMockRequest({
					kind: "response",
					opts: {
						statusCode: 200,
						headers: { "content-type": "text/html" },
						body: `<html><head><link rel="icon" href="/icon.png"></head></html>`,
					},
				});
			}
			if (url === "https://example.com/icon.png") {
				return makeMockRequest({
					kind: "response",
					opts: {
						statusCode: 200,
						headers: { "content-type": "image/png" },
						body: new Uint8Array([1, 2, 3]),
					},
				});
			}
			return makeMockRequest({
				kind: "response",
				opts: { statusCode: 404, headers: {} },
			});
		});

		const { ensureFavicon } = await import("../FaviconService");

		const [a, b] = await Promise.all([
			ensureFavicon("example.com", null),
			ensureFavicon("example.com", null),
		]);

		expect(a).toBeTruthy();
		expect(a).toBe(b);
		expect(typeof a).toBe("string");
		expect(existsSync(a as string)).toBe(true);
		expect(upsertFavicon).toHaveBeenCalledTimes(1);
		expect(broadcastEventsChanged).toHaveBeenCalledTimes(1);
		expect(netRequest).toHaveBeenCalledTimes(2);
	});

	it("follows public redirects and re-validates each Location before fetching", async () => {
		netRequest.mockImplementation(({ url }: { url: string }) => {
			if (url === "https://example.com" || url === "https://example.com/") {
				return makeMockRequest({
					kind: "redirect",
					location: "https://www.example.com/",
				});
			}
			if (url === "https://www.example.com/") {
				return makeMockRequest({
					kind: "response",
					opts: {
						statusCode: 200,
						headers: { "content-type": "text/html" },
						body: `<html><head><link rel="icon" href="/icon.png"></head></html>`,
					},
				});
			}
			if (url === "https://www.example.com/icon.png") {
				return makeMockRequest({
					kind: "response",
					opts: {
						statusCode: 200,
						headers: { "content-type": "image/png" },
						body: new Uint8Array([1, 2, 3]),
					},
				});
			}
			return makeMockRequest({
				kind: "response",
				opts: { statusCode: 404, headers: {} },
			});
		});

		const { ensureFavicon } = await import("../FaviconService");

		const result = await ensureFavicon("example.com", null);

		expect(result).toBeTruthy();
		expect(upsertFavicon).toHaveBeenCalledTimes(1);
		expect(netRequest).toHaveBeenCalledWith(
			expect.objectContaining({ url: "https://www.example.com/" }),
		);
		expect(netRequest).toHaveBeenCalledWith(
			expect.objectContaining({ url: "https://www.example.com/icon.png" }),
		);
	});

	it("blocks redirects whose Location resolves to a private IP", async () => {
		netRequest.mockImplementation(({ url }: { url: string }) => {
			if (url === "https://example.com" || url === "https://example.com/") {
				return makeMockRequest({
					kind: "redirect",
					location: "http://127.0.0.1/icon.png",
				});
			}
			return makeMockRequest({
				kind: "response",
				opts: { statusCode: 404, headers: {} },
			});
		});

		const { ensureFavicon } = await import("../FaviconService");

		const result = await ensureFavicon("example.com", null);

		expect(result).toBeNull();
		expect(upsertFavicon).not.toHaveBeenCalled();
		expect(netRequest).not.toHaveBeenCalledWith(
			expect.objectContaining({ url: "http://127.0.0.1/icon.png" }),
		);
	});
});
