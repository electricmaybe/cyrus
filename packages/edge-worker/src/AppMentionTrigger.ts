/**
 * Wake Cyrus when one of our own Linear apps mentions it in a comment.
 * See docs/APP_MENTION_TRIGGER.md.
 *
 * Linear delivers such a mention only as an `AppUserNotification` with action
 * `issueCommentMention` (it makes no agent session for it). This module
 * decides whether the mention counts, builds the prompt, drops repeats and
 * brakes loops. The EdgeWorker supplies the actual session handling through
 * {@link AppMentionHandlers}, so the mention takes the same path as a
 * person's prompt or mention.
 */

import type {
	AgentSessionCreatedWebhook,
	AgentSessionPromptedWebhook,
	ILogger,
} from "cyrus-core";

/** Env var: comma-separated exact actor ids that may wake Cyrus. */
export const APP_MENTION_ACTOR_IDS_ENV = "CYRUS_APP_MENTION_ACTOR_IDS";
/** How many handled comment ids are remembered (oldest dropped first). */
export const APP_MENTION_MAX_REMEMBERED_COMMENTS = 500;
/** Brake: wake-ups by app mentions allowed per issue within the window. */
export const APP_MENTION_MAX_WAKEUPS_PER_WINDOW = 10;
/** Brake window. */
export const APP_MENTION_WINDOW_MS = 60 * 60 * 1000;

/**
 * Read `CYRUS_APP_MENTION_ACTOR_IDS`. Returns an empty list (feature off) when
 * unset or empty.
 */
export function readAppMentionActorIds(
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	const raw = env[APP_MENTION_ACTOR_IDS_ENV];
	if (!raw) return [];
	return [
		...new Set(
			raw
				.split(",")
				.map((id) => id.trim())
				.filter((id) => id.length > 0),
		),
	];
}

/** The fields of the `issueCommentMention` webhook this feature reads. */
export interface AppMentionWebhookView {
	type?: string;
	action?: string;
	organizationId: string;
	appUserId?: string;
	oauthClientId?: string;
	createdAt?: unknown;
	notification?: {
		actorId?: string | null;
		actor?: { id?: string | null } | null;
		commentId?: string | null;
		comment?: { id?: string; body?: string | null } | null;
		parentCommentId?: string | null;
		issueId?: string | null;
		issue?: { id?: string; identifier?: string } | null;
	} | null;
}

/** The fields of a fetched comment this feature reads. */
export interface AppMentionCommentView {
	body?: string | null;
	parentId?: string | null;
	userId?: string | null;
	user?: unknown;
	botActor?: { id?: string | null } | null;
}

/** Ids carried by the webhook itself. */
export function collectNotificationActorIds(
	webhook: AppMentionWebhookView,
): string[] {
	const n = webhook.notification;
	return uniqueIds([n?.actorId, n?.actor?.id]);
}

/**
 * Ids of the fetched comment: `userId` / `user.id` and `botActor.id`.
 * `user` is only read when it is a plain object (a Linear SDK comment exposes
 * a lazy fetch there; its id is already in `userId`).
 */
export function collectCommentActorIds(
	comment: AppMentionCommentView,
): string[] {
	const user = comment.user;
	const userObjectId =
		user && typeof user === "object" && !("then" in user)
			? (user as { id?: unknown }).id
			: undefined;
	return uniqueIds([
		comment.userId,
		typeof userObjectId === "string" ? userObjectId : undefined,
		comment.botActor?.id,
	]);
}

const LEADING_MENTION_PATTERNS: RegExp[] = [
	// Markdown profile link: [@name](https://linear.app/<org>/profiles/<user>)
	/^\[[^\]]*\]\(\s*https?:\/\/linear\.app\/[^)\s]*\/profiles\/[^)\s]*\s*\)/i,
	// Bare profile link
	/^<?https?:\/\/linear\.app\/\S*\/profiles\/[^\s>]+>?/i,
	// Plain @name
	/^@[^\s,:;]+/,
];

/**
 * The comment text without its leading mention (and a separator such as
 * `,` or `:` right after it). Only a mention at the very start is removed.
 */
export function stripLeadingMention(body: string): string {
	const text = body.trim();
	for (const pattern of LEADING_MENTION_PATTERNS) {
		const match = pattern.exec(text);
		if (match) {
			return text
				.slice(match[0].length)
				.replace(/^\s*[,:;-]?\s*/, "")
				.trim();
		}
	}
	return text;
}

export type AppMentionDecision =
	| { counts: true; matchedId: string }
	| { counts: false; reason: string };

/**
 * Does a mention by these actor ids count? It counts only when at least one
 * id is in the list and none of them belongs to Cyrus itself. Names are never
 * compared.
 */
export function decideAppMention(
	actorIds: readonly string[],
	allowedIds: ReadonlySet<string>,
	ownIds: ReadonlySet<string>,
): AppMentionDecision {
	if (actorIds.length === 0) {
		return { counts: false, reason: "no actor id" };
	}
	if (actorIds.some((id) => ownIds.has(id))) {
		return { counts: false, reason: "written by Cyrus" };
	}
	const matchedId = actorIds.find((id) => allowedIds.has(id));
	if (!matchedId) {
		return { counts: false, reason: "actor not listed" };
	}
	return { counts: true, matchedId };
}

/** Session handling supplied by the EdgeWorker. */
export interface AppMentionHandlers {
	/** Fetch the comment; reject or return null when it cannot be read. */
	fetchComment(commentId: string): Promise<AppMentionCommentView | null>;
	/** Id of the latest Cyrus session of the issue, or null when none. */
	getLatestSessionId(issueId: string): string | null;
	/** Continue a session, on the path of a person's follow-up prompt. */
	continueSession(webhook: AgentSessionPromptedWebhook): Promise<void>;
	/** Create a Linear agent session on a root comment; returns its id. */
	createSessionOnComment(commentId: string): Promise<string | null>;
	/** Start a new session, on the path of an agent session `created` webhook. */
	startSession(webhook: AgentSessionCreatedWebhook): Promise<void>;
	/** Persist the remembered comment ids. */
	persist(): Promise<void>;
}

export interface AppMentionTriggerOptions {
	actorIds: readonly string[];
	logger: ILogger;
	/** Cyrus's own OAuth client id, when known (`LINEAR_CLIENT_ID`). */
	ownClientId?: string;
	now?: () => number;
}

export class AppMentionTrigger {
	private readonly allowedIds: ReadonlySet<string>;
	private readonly logger: ILogger;
	private readonly now: () => number;
	/** Ids known to be Cyrus itself (app user ids, OAuth client ids). */
	private readonly ownIds = new Set<string>();
	private readonly reportedOwnIds = new Set<string>();
	/** Handled comment ids, oldest first. */
	private readonly handledComments = new Set<string>();
	/** Comment ids being handled right now. */
	private readonly inFlightComments = new Set<string>();
	/** Wake-up times per issue (brake). */
	private readonly wakeUps = new Map<string, number[]>();
	/** Root comment ids on which a session is being created by this module. */
	private readonly pendingCreates = new Set<string>();
	/** Linear session ids already started (app-created sessions only). */
	private readonly startedSessions = new Set<string>();

	constructor(options: AppMentionTriggerOptions) {
		this.allowedIds = new Set(options.actorIds);
		this.logger = options.logger;
		this.now = options.now ?? Date.now;
		if (!this.isEnabled()) {
			this.logger.debug(
				`App mention trigger disabled (${APP_MENTION_ACTOR_IDS_ENV} not set)`,
			);
			return;
		}
		this.logger.info(
			`App mention trigger enabled for ${this.allowedIds.size} actor id(s)`,
		);
		this.addOwnIds([options.ownClientId]);
	}

	isEnabled(): boolean {
		return this.allowedIds.size > 0;
	}

	/**
	 * Register ids that belong to Cyrus itself. They never count; an error is
	 * logged (once per id) when one of them is in the setting.
	 */
	addOwnIds(ids: ReadonlyArray<string | null | undefined>): void {
		for (const id of ids) {
			if (!id) continue;
			this.ownIds.add(id);
			if (this.allowedIds.has(id) && !this.reportedOwnIds.has(id)) {
				this.reportedOwnIds.add(id);
				this.logger.error(
					`${APP_MENTION_ACTOR_IDS_ENV} contains Cyrus's own id ${id}; it is ignored (Cyrus never wakes itself)`,
				);
			}
		}
	}

	/** Remembered comment ids, oldest first (for the stored state). */
	serializeHandledComments(): string[] {
		return [...this.handledComments];
	}

	restoreHandledComments(ids: readonly string[] | undefined): void {
		for (const id of ids ?? []) {
			if (typeof id === "string" && id) this.rememberComment(id);
		}
	}

	/**
	 * For an agent session `created` webhook: true when this module starts (or
	 * already started) that session, so the webhook must not start it again.
	 * Covers both orders of "our create call returns" and "Linear sends
	 * `created`". Always false when the feature is off.
	 */
	shouldSkipCreatedWebhook(webhook: AgentSessionCreatedWebhook): boolean {
		if (!this.isEnabled()) return false;
		const session = webhook.agentSession;
		const commentIds = uniqueIds([
			session?.commentId,
			session?.comment?.id,
			session?.sourceCommentId,
		]);
		if (commentIds.some((id) => this.pendingCreates.has(id))) {
			this.logger.info(
				`App mention: created webhook for session ${session?.id} skipped, the app mention starts it`,
			);
			return true;
		}
		if (!session?.id) return false;
		if (!this.claimSessionStart(session.id)) {
			this.logger.info(
				`App mention: created webhook for session ${session.id} skipped, already started`,
			);
			return true;
		}
		return false;
	}

	/** Handle one `issueCommentMention` webhook. Never rejects. */
	async handleMention(
		webhook: AppMentionWebhookView,
		handlers: AppMentionHandlers,
	): Promise<void> {
		if (!this.isEnabled()) return;
		const n = webhook.notification;
		const commentId = n?.commentId ?? n?.comment?.id ?? undefined;
		const issueId = n?.issueId ?? n?.issue?.id ?? undefined;
		const issueLabel = n?.issue?.identifier ?? issueId ?? "unknown";
		let foundIds = collectNotificationActorIds(webhook);
		const log = (result: string) =>
			this.logger.info(
				`App mention: issue ${issueLabel}, comment ${commentId ?? "unknown"}, ids [${foundIds.join(", ")}]: ${result}`,
			);

		if (!commentId || !issueId) {
			log("ignored: comment or issue id missing");
			return;
		}
		// Check and mark before any await, so a second delivery at the same
		// moment is dropped.
		if (
			this.handledComments.has(commentId) ||
			this.inFlightComments.has(commentId)
		) {
			log("ignored: already handled");
			return;
		}
		this.inFlightComments.add(commentId);
		let remember = true;
		try {
			this.addOwnIds([webhook.appUserId, webhook.oauthClientId]);

			let comment: AppMentionCommentView | null = null;
			try {
				comment = await handlers.fetchComment(commentId);
			} catch (error) {
				this.logger.warn(
					`App mention: fetching comment ${commentId} failed: ${errorText(error)}`,
				);
			}
			if (!comment) {
				// Not remembered: a later delivery may try again.
				remember = false;
				log("ignored: comment could not be fetched");
				return;
			}
			foundIds = uniqueIds([...foundIds, ...collectCommentActorIds(comment)]);

			const decision = decideAppMention(foundIds, this.allowedIds, this.ownIds);
			if (!decision.counts) {
				log(`ignored: ${decision.reason}`);
				return;
			}

			const prompt = stripLeadingMention(
				comment.body ?? n?.comment?.body ?? "",
			);
			if (!prompt) {
				log("ignored: empty prompt");
				return;
			}

			if (!this.tryConsumeWakeUp(issueId)) {
				log(
					`ignored: more than ${APP_MENTION_MAX_WAKEUPS_PER_WINDOW} app mention wake-ups in the last hour`,
				);
				return;
			}

			const creator = {
				id: decision.matchedId,
				name: decision.matchedId,
			};
			const now = new Date(this.now()).toISOString();
			const latestSessionId = handlers.getLatestSessionId(issueId);

			if (latestSessionId) {
				this.rememberComment(commentId);
				const prompted = {
					type: "AgentSessionEvent",
					action: "prompted",
					createdAt: now,
					organizationId: webhook.organizationId,
					appUserId: webhook.appUserId,
					oauthClientId: webhook.oauthClientId,
					agentSession: {
						id: latestSessionId,
						issue: n?.issue,
						issueId,
						creator,
						creatorId: creator.id,
					},
					agentActivity: {
						id: `app-mention-${commentId}`,
						agentSessionId: latestSessionId,
						content: { type: "prompt", body: prompt },
						sourceCommentId: commentId,
						userId: creator.id,
						createdAt: now,
						updatedAt: now,
					},
				} as unknown as AgentSessionPromptedWebhook;
				log(`woke session ${latestSessionId}`);
				await handlers.persist();
				await handlers.continueSession(prompted);
				return;
			}

			// No session: make one on the (root) comment and start it.
			const rootCommentId = comment.parentId ?? n?.parentCommentId ?? commentId;
			const pendingKeys = uniqueIds([rootCommentId, commentId]);
			for (const key of pendingKeys) this.pendingCreates.add(key);
			let sessionId: string | null = null;
			try {
				sessionId = await handlers.createSessionOnComment(rootCommentId);
			} catch (error) {
				this.logger.warn(
					`App mention: creating a session on comment ${rootCommentId} failed: ${errorText(error)}`,
				);
			} finally {
				// Claim before releasing the pending mark (no await in between),
				// so a `created` webhook is skipped in either order.
				const claimed = sessionId ? this.claimSessionStart(sessionId) : false;
				for (const key of pendingKeys) this.pendingCreates.delete(key);
				if (sessionId && !claimed) sessionId = null;
			}
			if (!sessionId) {
				remember = false;
				log("ignored: session could not be created");
				return;
			}
			this.rememberComment(commentId);

			const created = {
				type: "AgentSessionEvent",
				action: "created",
				createdAt: now,
				organizationId: webhook.organizationId,
				appUserId: webhook.appUserId,
				oauthClientId: webhook.oauthClientId,
				agentSession: {
					id: sessionId,
					issue: n?.issue,
					issueId,
					creator,
					creatorId: creator.id,
					comment: { id: rootCommentId, body: prompt },
					commentId: rootCommentId,
					sourceCommentId: commentId,
				},
			} as unknown as AgentSessionCreatedWebhook;
			log(`started session ${sessionId}`);
			await handlers.persist();
			await handlers.startSession(created);
		} catch (error) {
			this.logger.error(
				`App mention: handling comment ${commentId} failed: ${errorText(error)}`,
			);
		} finally {
			this.inFlightComments.delete(commentId);
			if (remember) this.rememberComment(commentId);
		}
	}

	/** Brake: true and counted when the issue may be woken once more. */
	private tryConsumeWakeUp(issueId: string): boolean {
		const now = this.now();
		const recent = (this.wakeUps.get(issueId) ?? []).filter(
			(at) => now - at < APP_MENTION_WINDOW_MS,
		);
		if (recent.length >= APP_MENTION_MAX_WAKEUPS_PER_WINDOW) {
			this.wakeUps.set(issueId, recent);
			return false;
		}
		recent.push(now);
		this.wakeUps.set(issueId, recent);
		return true;
	}

	/** Mark a session as started; false when it already was. */
	private claimSessionStart(sessionId: string): boolean {
		if (this.startedSessions.has(sessionId)) return false;
		this.startedSessions.add(sessionId);
		while (this.startedSessions.size > APP_MENTION_MAX_REMEMBERED_COMMENTS) {
			const oldest = this.startedSessions.values().next().value;
			if (oldest === undefined) break;
			this.startedSessions.delete(oldest);
		}
		return true;
	}

	private rememberComment(commentId: string): void {
		this.handledComments.delete(commentId);
		this.handledComments.add(commentId);
		while (this.handledComments.size > APP_MENTION_MAX_REMEMBERED_COMMENTS) {
			const oldest = this.handledComments.values().next().value;
			if (oldest === undefined) break;
			this.handledComments.delete(oldest);
		}
	}
}

function uniqueIds(ids: ReadonlyArray<unknown>): string[] {
	const out: string[] = [];
	for (const id of ids) {
		if (typeof id === "string" && id.length > 0 && !out.includes(id)) {
			out.push(id);
		}
	}
	return out;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
