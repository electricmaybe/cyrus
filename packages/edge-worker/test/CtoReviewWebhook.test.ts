import { createHmac } from "node:crypto";
import type { ILogger } from "cyrus-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	CTO_REVIEW_RETRY_DELAY_MS,
	type CtoReviewIssueReader,
	CtoReviewWebhookNotifier,
	notifyOnRunnerEnd,
	readCtoReviewWebhookConfig,
	signCtoReviewWebhook,
} from "../src/CtoReviewWebhook.js";

const APP_USER_ID = "app-user-cyrus";
const IN_REVIEW_ID = "state-in-review";
const IN_PROGRESS_ID = "state-in-progress";
const CHANGED_AT = "2026-12-10T06:00:00.000Z";
const CHANGED_AT_MS = Date.parse(CHANGED_AT);
const CONFIG = {
	url: "https://openbot.example.com/hooks/linear?token=abc",
	secret: "test-secret",
};

function createLogger(): ILogger & { lines: () => string } {
	const calls: unknown[][] = [];
	const log = (...args: unknown[]) => {
		calls.push(args);
	};
	return {
		debug: log,
		info: log,
		warn: log,
		error: log,
		event: log,
		withContext: () => createLogger(),
		getLevel: () => 0,
		setLevel: () => {},
		lines: () => calls.map((c) => c.map(String).join(" ")).join("\n"),
	} as unknown as ILogger & { lines: () => string };
}

interface FakeIssueOptions {
	stateId?: string;
	stateName?: string;
	delegateId?: string | undefined;
	fromStateId?: string;
}

function createReader(options: FakeIssueOptions = {}) {
	const stateId = options.stateId ?? IN_REVIEW_ID;
	const issue = {
		id: "issue-1",
		identifier: "EM-1234",
		title: "Add the thing",
		url: "https://linear.app/acme/issue/EM-1234/add-the-thing",
		stateId,
		delegateId: "delegateId" in options ? options.delegateId : APP_USER_ID,
		state: Promise.resolve({
			id: stateId,
			name: options.stateName ?? "In Review",
		}),
		team: Promise.resolve({ key: "EM" }),
		history: vi.fn(async () => ({
			nodes: [
				{
					createdAt: new Date("2026-12-09T10:00:00.000Z"),
					fromStateId: "state-backlog",
					toStateId: IN_PROGRESS_ID,
				},
				{
					createdAt: new Date(CHANGED_AT),
					fromStateId: options.fromStateId ?? IN_PROGRESS_ID,
					toStateId: stateId,
				},
			],
		})),
	};
	const reader = {
		fetchIssue: vi.fn(async () => issue),
		fetchCurrentUser: vi.fn(async () => ({ id: APP_USER_ID })),
	} satisfies CtoReviewIssueReader;
	return { reader, issue };
}

function response(status: number): Response {
	return new Response(null, { status });
}

describe("signCtoReviewWebhook", () => {
	it("signs <timestamp>.<delivery id>.<body> with HMAC-SHA256", () => {
		const body =
			'{"type":"Issue","occurredAt":"2026-12-10T06:00:00.000Z","data":{"identifier":"EM-1234","title":"Test","url":"https://linear.app/x/issue/EM-1234","state":{"name":"In Review"},"delegate":"Cyrus","teamKey":"EM"}}';
		expect(
			signCtoReviewWebhook(
				"test-secret",
				"1765346400",
				"linear-issue-1-1765346400000",
				body,
			),
		).toBe(
			"sha256=e8802ef501b0a90b2cb067dd3c237bbe581607e19dc6c5587ab144f334b77be4",
		);
	});
});

describe("readCtoReviewWebhookConfig", () => {
	it("is null when either variable is unset or empty", () => {
		expect(readCtoReviewWebhookConfig({})).toBeNull();
		expect(
			readCtoReviewWebhookConfig({ CTO_WEBHOOK_URL: "https://x.test" }),
		).toBeNull();
		expect(readCtoReviewWebhookConfig({ CTO_WEBHOOK_SECRET: "s" })).toBeNull();
		expect(
			readCtoReviewWebhookConfig({
				CTO_WEBHOOK_URL: "",
				CTO_WEBHOOK_SECRET: "s",
			}),
		).toBeNull();
		expect(
			readCtoReviewWebhookConfig({
				CTO_WEBHOOK_URL: "https://x.test",
				CTO_WEBHOOK_SECRET: "",
			}),
		).toBeNull();
		expect(
			readCtoReviewWebhookConfig({
				CTO_WEBHOOK_URL: "https://x.test",
				CTO_WEBHOOK_SECRET: "s",
			}),
		).toEqual({ url: "https://x.test", secret: "s" });
	});
});

describe("CtoReviewWebhookNotifier", () => {
	let fetchMock: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-10T06:00:05.000Z"));
		fetchMock = vi.fn(async () => response(202));
		vi.stubGlobal("fetch", fetchMock);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it.each([
		["URL unset", { CTO_WEBHOOK_SECRET: "s" }],
		["secret unset", { CTO_WEBHOOK_URL: "https://x.test" }],
	])("does nothing when %s", async (_label, env) => {
		const notifier = new CtoReviewWebhookNotifier({
			config: readCtoReviewWebhookConfig(env),
			logger: createLogger(),
		});
		const { reader } = createReader();

		await notifier.checkIssue("issue-1", reader, "test");

		expect(notifier.isEnabled()).toBe(false);
		expect(fetchMock).not.toHaveBeenCalled();
		expect(reader.fetchIssue).not.toHaveBeenCalled();
		expect(reader.fetchCurrentUser).not.toHaveBeenCalled();
	});

	it("sends one signed POST when the issue moved to In Review", async () => {
		const logger = createLogger();
		const notifier = new CtoReviewWebhookNotifier({ config: CONFIG, logger });
		const { reader } = createReader();

		await notifier.checkIssue("issue-1", reader, "test");

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0]!;
		expect(url).toBe(CONFIG.url);
		expect(init.method).toBe("POST");
		const expectedBody = JSON.stringify({
			type: "Issue",
			occurredAt: CHANGED_AT,
			data: {
				identifier: "EM-1234",
				title: "Add the thing",
				url: "https://linear.app/acme/issue/EM-1234/add-the-thing",
				state: { name: "In Review" },
				delegate: "Cyrus",
				teamKey: "EM",
			},
		});
		expect(init.body).toBe(expectedBody);

		const deliveryId = `linear-issue-1-${CHANGED_AT_MS}`;
		const timestamp = String(
			Math.floor(Date.parse("2026-12-10T06:00:05.000Z") / 1000),
		);
		const expectedSignature = `sha256=${createHmac("sha256", CONFIG.secret)
			.update(`${timestamp}.${deliveryId}.${expectedBody}`)
			.digest("hex")}`;
		expect(init.headers).toEqual({
			"Content-Type": "application/json",
			"x-openbot-timestamp": timestamp,
			"x-openbot-delivery-id": deliveryId,
			"x-openbot-signature": expectedSignature,
		});

		// Never log the secret, the signature or the URL query string.
		const logged = logger.lines();
		expect(logged).not.toContain(CONFIG.secret);
		expect(logged).not.toContain(expectedSignature.slice(7));
		expect(logged).not.toContain("token=abc");
	});

	it("does not send for other states", async () => {
		const notifier = new CtoReviewWebhookNotifier({
			config: CONFIG,
			logger: createLogger(),
		});
		const { reader } = createReader({
			stateId: "state-done",
			stateName: "Done",
		});

		await notifier.checkIssue("issue-1", reader, "test");

		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("does not send when the previous state was also this state", async () => {
		const notifier = new CtoReviewWebhookNotifier({
			config: CONFIG,
			logger: createLogger(),
		});
		const { reader } = createReader({ fromStateId: IN_REVIEW_ID });

		await notifier.checkIssue("issue-1", reader, "test");

		expect(fetchMock).not.toHaveBeenCalled();
	});

	it.each([
		["delegated to someone else", "other-user"],
		["not delegated", undefined],
	])("does not send when the issue is %s", async (_label, delegateId) => {
		const notifier = new CtoReviewWebhookNotifier({
			config: CONFIG,
			logger: createLogger(),
		});
		const { reader } = createReader({ delegateId });

		await notifier.checkIssue("issue-1", reader, "test");

		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("sends once per transition", async () => {
		const notifier = new CtoReviewWebhookNotifier({
			config: CONFIG,
			logger: createLogger(),
		});
		const { reader } = createReader();

		await Promise.all([
			notifier.checkIssue("issue-1", reader, "issueStatusChanged"),
			notifier.checkIssue("issue-1", reader, "session end"),
		]);
		await notifier.checkIssue("issue-1", reader, "session result");

		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("retries once after 30 s on 503 with a new timestamp and the same id and body", async () => {
		fetchMock.mockResolvedValue(response(503));
		const notifier = new CtoReviewWebhookNotifier({
			config: CONFIG,
			logger: createLogger(),
		});
		const { reader } = createReader();

		await notifier.checkIssue("issue-1", reader, "test");
		expect(fetchMock).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(CTO_REVIEW_RETRY_DELAY_MS - 1);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(fetchMock).toHaveBeenCalledTimes(2);

		const first = fetchMock.mock.calls[0]![1];
		const retry = fetchMock.mock.calls[1]![1];
		expect(retry.body).toBe(first.body);
		expect(retry.headers["x-openbot-delivery-id"]).toBe(
			first.headers["x-openbot-delivery-id"],
		);
		expect(Number(retry.headers["x-openbot-timestamp"])).toBe(
			Number(first.headers["x-openbot-timestamp"]) + 30,
		);
		expect(retry.headers["x-openbot-signature"]).not.toBe(
			first.headers["x-openbot-signature"],
		);

		// Only one retry.
		await vi.advanceTimersByTimeAsync(CTO_REVIEW_RETRY_DELAY_MS * 3);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("retries once after a network error", async () => {
		fetchMock
			.mockRejectedValueOnce(new TypeError("fetch failed"))
			.mockResolvedValueOnce(response(200));
		const notifier = new CtoReviewWebhookNotifier({
			config: CONFIG,
			logger: createLogger(),
		});
		const { reader } = createReader();

		await notifier.checkIssue("issue-1", reader, "test");
		await vi.advanceTimersByTimeAsync(CTO_REVIEW_RETRY_DELAY_MS);

		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it.each([401, 400, 500])("does not retry on %i", async (status) => {
		fetchMock.mockResolvedValue(response(status));
		const notifier = new CtoReviewWebhookNotifier({
			config: CONFIG,
			logger: createLogger(),
		});
		const { reader } = createReader();

		await notifier.checkIssue("issue-1", reader, "test");
		await vi.advanceTimersByTimeAsync(CTO_REVIEW_RETRY_DELAY_MS * 2);

		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("never rejects when the Linear read fails", async () => {
		const notifier = new CtoReviewWebhookNotifier({
			config: CONFIG,
			logger: createLogger(),
		});
		const { reader } = createReader();
		reader.fetchIssue.mockRejectedValueOnce(new Error("Linear down"));

		await expect(
			notifier.checkIssue("issue-1", reader, "test"),
		).resolves.toBeUndefined();
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe("notifyOnRunnerEnd", () => {
	it("calls back when start() resolves or rejects and passes the result through", async () => {
		const onEnd = vi.fn();
		const ok = notifyOnRunnerEnd(
			{ start: async () => "info", stop: () => "stopped" },
			onEnd,
		);
		await expect(ok.start()).resolves.toBe("info");
		expect(ok.stop()).toBe("stopped");
		await Promise.resolve();
		expect(onEnd).toHaveBeenCalledTimes(1);

		const failing = notifyOnRunnerEnd(
			{
				startStreaming: async () => {
					throw new Error("boom");
				},
			},
			onEnd,
		);
		await expect(failing.startStreaming()).rejects.toThrow("boom");
		await Promise.resolve();
		expect(onEnd).toHaveBeenCalledTimes(2);
	});
});
