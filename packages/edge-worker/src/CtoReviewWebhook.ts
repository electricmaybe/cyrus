/**
 * Signed webhook to the reviewer agent (OpenBot) when an issue delegated to
 * Cyrus moves to "In Review". See docs/CTO_REVIEW_WEBHOOK.md.
 *
 * Everything here is fire and forget: callers never await a delivery, and no
 * error escapes into a Cyrus session or webhook handler.
 */

import { createHmac } from "node:crypto";
import type { ILogger } from "cyrus-core";

/** State name that triggers the webhook (exact match). */
export const CTO_REVIEW_STATE_NAME = "In Review";
/** Delay before the single retry after a 503 or a network error. */
export const CTO_REVIEW_RETRY_DELAY_MS = 30_000;
/** Per-request timeout. */
export const CTO_REVIEW_REQUEST_TIMEOUT_MS = 10_000;
/** Upper bound of remembered transitions (oldest are dropped first). */
const MAX_REMEMBERED_TRANSITIONS = 10_000;
/** How many history entries to read when looking for the "In Review" entry. */
const HISTORY_PAGE_SIZE = 100;
const DELIVERY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

export interface CtoReviewWebhookConfig {
	url: string;
	secret: string;
}

/**
 * Read `CTO_WEBHOOK_URL` and `CTO_WEBHOOK_SECRET`. Returns null (feature off)
 * when either is unset or empty.
 */
export function readCtoReviewWebhookConfig(
	env: NodeJS.ProcessEnv = process.env,
): CtoReviewWebhookConfig | null {
	const url = env.CTO_WEBHOOK_URL?.trim();
	const secret = env.CTO_WEBHOOK_SECRET;
	if (!url || !secret) return null;
	return { url, secret };
}

/**
 * `"sha256=" + hex(HMAC-SHA256(secret, "<timestamp>.<deliveryId>.<body>"))`.
 * `body` must be the exact string that is sent.
 */
export function signCtoReviewWebhook(
	secret: string,
	timestamp: string,
	deliveryId: string,
	body: string,
): string {
	const digest = createHmac("sha256", secret)
		.update(`${timestamp}.${deliveryId}.${body}`)
		.digest("hex");
	return `sha256=${digest}`;
}

/** The part of the issue tracker this feature reads. */
export interface CtoReviewIssueReader {
	fetchIssue(idOrIdentifier: string): Promise<unknown>;
	fetchCurrentUser(): Promise<{ id: string }>;
}

/**
 * The fields of a Linear SDK `Issue` this feature reads. `delegateId` and
 * `history()` are not on cyrus-core's `Issue` type, so they are optional
 * here: when a tracker does not provide them the issue is skipped.
 */
interface IssueView {
	id: string;
	identifier: string;
	title: string;
	url: string;
	stateId?: string;
	delegateId?: string;
	state?: PromiseLike<{ id?: string; name?: string } | undefined>;
	team?: PromiseLike<{ key?: string } | undefined>;
	history?: (variables?: { first?: number }) => PromiseLike<{
		nodes: Array<{
			createdAt: Date | string;
			fromStateId?: string;
			toStateId?: string;
		}>;
	}>;
}

interface Delivery {
	identifier: string;
	deliveryId: string;
	body: string;
}

export interface CtoReviewWebhookNotifierOptions {
	config: CtoReviewWebhookConfig | null;
	logger: ILogger;
}

export class CtoReviewWebhookNotifier {
	private readonly config: CtoReviewWebhookConfig | null;
	private readonly logger: ILogger;
	/** Transitions already handled: `<issueId>:<unix ms of the change>`. */
	private readonly sent = new Set<string>();
	/** App user id per issue tracker (cached once resolved). */
	private readonly appUserIds = new WeakMap<object, Promise<string>>();

	constructor(options: CtoReviewWebhookNotifierOptions) {
		this.config = options.config;
		this.logger = options.logger;
		if (!this.config) {
			this.logger.debug(
				"CTO review webhook disabled (CTO_WEBHOOK_URL or CTO_WEBHOOK_SECRET not set)",
			);
		}
	}

	isEnabled(): boolean {
		return this.config !== null;
	}

	/**
	 * Re-read the issue and send the webhook when it just moved to
	 * "In Review" and is delegated to Cyrus. Never rejects; callers use
	 * `void notifier.checkIssue(...)`. The returned promise settles after the
	 * first attempt (a retry runs later on a timer).
	 */
	async checkIssue(
		issueId: string | undefined,
		reader: CtoReviewIssueReader | undefined,
		trigger: string,
	): Promise<void> {
		if (!this.config || !issueId || !reader) return;
		try {
			const delivery = await this.evaluate(issueId, reader, trigger);
			if (delivery) await this.send(delivery, false);
		} catch (error) {
			this.logger.warn(
				`CTO review webhook check failed (trigger ${trigger}): ${errorText(error)}`,
			);
		}
	}

	private async evaluate(
		issueId: string,
		reader: CtoReviewIssueReader,
		trigger: string,
	): Promise<Delivery | null> {
		const issue = (await reader.fetchIssue(issueId)) as IssueView;
		if (!issue?.delegateId) return null;

		const appUserId = await this.getAppUserId(reader);
		if (issue.delegateId !== appUserId) return null;

		const state = await issue.state;
		if (state?.name !== CTO_REVIEW_STATE_NAME) return null;
		const currentStateId = state.id ?? issue.stateId;
		if (!currentStateId || typeof issue.history !== "function") return null;

		// Start of the current "In Review" entry: the latest change into it.
		const history = await issue.history({ first: HISTORY_PAGE_SIZE });
		let change: { at: Date; fromStateId?: string } | null = null;
		for (const entry of history?.nodes ?? []) {
			if (entry.toStateId !== currentStateId) continue;
			const at = new Date(entry.createdAt);
			if (Number.isNaN(at.getTime())) continue;
			if (!change || at.getTime() > change.at.getTime()) {
				change = { at, fromStateId: entry.fromStateId };
			}
		}
		if (!change) {
			this.logger.debug(
				`CTO review webhook: no state change into "${CTO_REVIEW_STATE_NAME}" found for ${issue.identifier}`,
			);
			return null;
		}
		if (!change.fromStateId || change.fromStateId === currentStateId) {
			return null;
		}

		const changedAtMs = change.at.getTime();
		const deliveryId = `linear-${issue.id}-${changedAtMs}`;
		if (!DELIVERY_ID_PATTERN.test(deliveryId)) {
			this.logger.warn(
				`CTO review webhook: invalid delivery id for ${issue.identifier}, not sending`,
			);
			return null;
		}

		const key = `${issue.id}:${changedAtMs}`;
		if (this.sent.has(key)) return null;

		const team = await issue.team;
		const teamKey = team?.key ?? issue.identifier.split("-")[0] ?? "";

		// Check and mark with no await in between, so concurrent triggers for
		// the same transition send once.
		if (this.sent.has(key)) return null;
		this.remember(key);

		this.logger.info(
			`CTO review webhook: ${issue.identifier} moved to "${CTO_REVIEW_STATE_NAME}" (trigger ${trigger}), delivery ${deliveryId}`,
		);
		const body = JSON.stringify({
			type: "Issue",
			occurredAt: change.at.toISOString(),
			data: {
				identifier: issue.identifier,
				title: issue.title,
				url: issue.url,
				state: { name: CTO_REVIEW_STATE_NAME },
				delegate: "Cyrus",
				teamKey,
			},
		});
		return { identifier: issue.identifier, deliveryId, body };
	}

	private getAppUserId(reader: CtoReviewIssueReader): Promise<string> {
		let cached = this.appUserIds.get(reader);
		if (!cached) {
			cached = reader.fetchCurrentUser().then((user) => user.id);
			this.appUserIds.set(reader, cached);
			// Do not cache a failure.
			cached.catch(() => this.appUserIds.delete(reader));
		}
		return cached;
	}

	private remember(key: string): void {
		this.sent.add(key);
		if (this.sent.size > MAX_REMEMBERED_TRANSITIONS) {
			const oldest = this.sent.values().next().value;
			if (oldest !== undefined) this.sent.delete(oldest);
		}
	}

	private async send(delivery: Delivery, isRetry: boolean): Promise<void> {
		const config = this.config;
		if (!config) return;
		const { identifier, deliveryId, body } = delivery;
		const attempt = isRetry ? "retry" : "first attempt";

		let status: number | undefined;
		let networkError: unknown;
		try {
			// New timestamp and signature per attempt; same id and body.
			const timestamp = String(Math.floor(Date.now() / 1000));
			const response = await fetch(config.url, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-openbot-timestamp": timestamp,
					"x-openbot-delivery-id": deliveryId,
					"x-openbot-signature": signCtoReviewWebhook(
						config.secret,
						timestamp,
						deliveryId,
						body,
					),
				},
				body,
				signal: AbortSignal.timeout(CTO_REVIEW_REQUEST_TIMEOUT_MS),
			});
			status = response.status;
		} catch (error) {
			networkError = error;
		}

		if (status === 202 || status === 200) {
			this.logger.info(
				`CTO review webhook delivered: ${identifier} delivery ${deliveryId} status ${status}`,
			);
			return;
		}

		const retryable = status === 503 || networkError !== undefined;
		const outcome = status !== undefined ? `status ${status}` : "network error";
		if (retryable && !isRetry) {
			this.logger.warn(
				`CTO review webhook ${attempt} failed: ${identifier} delivery ${deliveryId} ${outcome}; retrying in ${CTO_REVIEW_RETRY_DELAY_MS / 1000}s`,
			);
			const timer = setTimeout(() => {
				this.send(delivery, true).catch(() => {});
			}, CTO_REVIEW_RETRY_DELAY_MS);
			timer.unref?.();
			return;
		}

		this.logger.warn(
			`CTO review webhook ${attempt} failed: ${identifier} delivery ${deliveryId} ${outcome}; giving up`,
		);
	}
}

/**
 * Wrap a runner so `onEnd` runs when its `start()` / `startStreaming()`
 * promise settles (completed, stopped or failed). The runner's own result or
 * error is passed through unchanged.
 */
export function notifyOnRunnerEnd<T extends object>(
	runner: T,
	onEnd: () => void,
): T {
	return new Proxy(runner, {
		get(target, property, receiver) {
			const value = Reflect.get(target, property, receiver);
			if (
				(property === "start" || property === "startStreaming") &&
				typeof value === "function"
			) {
				return (...args: unknown[]) => {
					const result = (value as (...a: unknown[]) => unknown).apply(
						target,
						args,
					);
					const safeOnEnd = () => {
						try {
							onEnd();
						} catch {
							// Never affect the runner.
						}
					};
					if (
						result &&
						typeof (result as Promise<unknown>).then === "function"
					) {
						(result as Promise<unknown>).then(safeOnEnd, safeOnEnd);
					}
					return result;
				};
			}
			return value;
		},
	});
}

/**
 * Error text for failures of the Linear read. Delivery errors are never
 * passed here, so the webhook URL and headers cannot leak into the log.
 */
function errorText(error: unknown): string {
	return error instanceof Error ? error.message : "unknown error";
}
