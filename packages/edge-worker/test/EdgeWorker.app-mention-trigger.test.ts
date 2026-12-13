import { mkdir, readdir } from "node:fs/promises";
import { LinearClient } from "@linear/sdk";
import { LinearEventTransport } from "cyrus-linear-event-transport";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSessionManager } from "../src/AgentSessionManager.js";
import {
	APP_MENTION_MAX_REMEMBERED_COMMENTS,
	APP_MENTION_MAX_WAKEUPS_PER_WINDOW,
	readAppMentionActorIds,
	stripLeadingMention,
} from "../src/AppMentionTrigger.js";
import { EdgeWorker } from "../src/EdgeWorker.js";
import { SharedApplicationServer } from "../src/SharedApplicationServer.js";
import type { EdgeWorkerConfig, RepositoryConfig } from "../src/types.js";
import { TEST_CYRUS_HOME } from "./test-dirs.js";

vi.mock("fs/promises");
vi.mock("node:fs/promises");
vi.mock("@linear/sdk");
vi.mock("cyrus-linear-event-transport");
vi.mock("../src/AgentSessionManager.js");
vi.mock("../src/SharedApplicationServer.js");
vi.mock("cyrus-core", async (importOriginal) => {
	const actual = (await importOriginal()) as any;
	return {
		...actual,
		PersistenceManager: vi.fn().mockImplementation(function () {
			return {
				loadEdgeWorkerState: vi.fn().mockResolvedValue(null),
				saveEdgeWorkerState: vi.fn().mockResolvedValue(undefined),
			};
		}),
	};
});

// Made-up ids only.
const WORKSPACE = "workspace-1";
const CYRUS_APP_USER = "cyrus-app-user-1";
const CYRUS_CLIENT = "cyrus-oauth-client-1";
const APP_USER = "our-app-user-1";
const APP_CLIENT = "our-app-client-1";
const ISSUE_ID = "issue-1";
const COMMENT_ID = "comment-1";

const repository: RepositoryConfig = {
	id: "repo-1",
	name: "Repo One",
	repositoryPath: "/test/repo",
	workspaceBaseDir: "/test/workspaces",
	baseBranch: "main",
	linearWorkspaceId: WORKSPACE,
	isActive: true,
	allowedTools: ["Read"],
};

const issue = {
	id: ISSUE_ID,
	identifier: "TEST-1",
	title: "An issue",
	description: "Text",
	url: "https://linear.example/issue/TEST-1",
};

function mentionWebhook(
	overrides: {
		commentId?: string;
		actorId?: string | null;
		actor?: { id: string; name: string } | null;
	} = {},
) {
	const commentId = overrides.commentId ?? COMMENT_ID;
	return {
		type: "AppUserNotification",
		action: "issueCommentMention",
		createdAt: "2026-12-12T10:00:00.000Z",
		organizationId: WORKSPACE,
		appUserId: CYRUS_APP_USER,
		oauthClientId: CYRUS_CLIENT,
		notification: {
			id: "notification-1",
			type: "issueCommentMention",
			actorId: overrides.actorId === undefined ? null : overrides.actorId,
			actor: overrides.actor ?? null,
			commentId,
			comment: { id: commentId, body: "@cyrus please continue" },
			issueId: ISSUE_ID,
			issue,
			userId: CYRUS_APP_USER,
		},
	};
}

function createdWebhook(sessionId: string, commentId = COMMENT_ID) {
	return {
		type: "AgentSessionEvent",
		action: "created",
		createdAt: "2026-12-12T10:00:01.000Z",
		organizationId: WORKSPACE,
		appUserId: CYRUS_APP_USER,
		oauthClientId: CYRUS_CLIENT,
		agentSession: {
			id: sessionId,
			issue,
			commentId,
			comment: { id: commentId, body: "@cyrus please continue" },
			creator: { id: APP_USER, name: "Our App" },
		},
	};
}

/** A comment written with an app token: no user, a botActor with the client id. */
function appComment(body = "@cyrus please continue", botActorId = APP_CLIENT) {
	return {
		id: COMMENT_ID,
		body,
		userId: undefined,
		user: undefined,
		botActor: { id: botActorId, name: "Cyrus", userDisplayName: "Cyrus" },
	};
}

describe("EdgeWorker - app mention trigger", () => {
	let tracker: any;
	let sessionManager: any;
	let workers: EdgeWorker[];

	function makeWorker(
		actorIds: string | undefined,
		extra: Partial<EdgeWorkerConfig> = {},
	): EdgeWorker {
		if (actorIds === undefined) delete process.env.CYRUS_APP_MENTION_ACTOR_IDS;
		else process.env.CYRUS_APP_MENTION_ACTOR_IDS = actorIds;
		const worker = new EdgeWorker({
			proxyUrl: "http://localhost:3000",
			cyrusHome: TEST_CYRUS_HOME,
			repositories: [repository],
			linearWorkspaces: { [WORKSPACE]: { linearToken: "token" } },
			handlers: {
				createWorkspace: vi.fn().mockResolvedValue({
					path: "/test/workspaces/TEST-1",
					isGitWorktree: false,
				}),
			},
			...extra,
		});
		(worker as any).issueTrackers.set(WORKSPACE, tracker);
		(worker as any).repositoryRouter
			.getIssueRepositoryCache()
			.set(ISSUE_ID, [repository.id]);
		vi.spyOn(
			worker as any,
			"postInstantPromptedAcknowledgment",
		).mockResolvedValue(undefined);
		vi.spyOn(worker as any, "downloadCommentAttachments").mockResolvedValue({
			totalNewAttachments: 0,
			newAttachmentMap: {},
			newImageMap: {},
			failedCount: 0,
		});
		workers.push(worker);
		return worker;
	}

	const send = (worker: EdgeWorker, webhook: unknown) =>
		(worker as any).handleWebhook(webhook, [repository]);

	function existingSession(running: boolean, id = "session-1") {
		const runner = {
			isRunning: vi.fn().mockReturnValue(running),
			supportsStreamingInput: true,
			addStreamMessage: vi.fn(),
		};
		const session = {
			id,
			status: running ? "active" : "complete",
			createdAt: 1,
			updatedAt: 2,
			issueContext: { trackerId: "linear", issueId: ISSUE_ID },
			workspace: { path: "/test/workspaces/TEST-1" },
			agentRunner: runner,
		};
		sessionManager.getSessionsByIssueId.mockReturnValue([session]);
		sessionManager.getSession.mockImplementation((sid: string) =>
			sid === id ? session : undefined,
		);
		return { session, runner };
	}

	function spyNewSessionStart(worker: EdgeWorker) {
		vi.spyOn(
			(worker as any).repositoryRouter,
			"determineRepositoryForWebhook",
		).mockResolvedValue({ type: "selected", repositories: [repository] });
		vi.spyOn(
			worker as any,
			"linkChildSessionToParentIssueSession",
		).mockResolvedValue(undefined);
		vi.spyOn(worker as any, "checkBlockedByDependencies").mockResolvedValue({
			blocked: false,
		});
		return vi
			.spyOn(worker as any, "initializeAgentRunner")
			.mockResolvedValue(undefined);
	}

	beforeEach(() => {
		vi.clearAllMocks();
		workers = [];
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.mocked(mkdir).mockResolvedValue(undefined as any);
		vi.mocked(readdir).mockResolvedValue([] as any);

		tracker = {
			fetchComment: vi.fn().mockResolvedValue(appComment()),
			createAgentSessionOnComment: vi.fn(),
			fetchCurrentUser: vi.fn().mockResolvedValue({ id: CYRUS_APP_USER }),
			createAgentActivity: vi.fn().mockResolvedValue({ success: true }),
		};

		sessionManager = {
			getSession: vi.fn().mockReturnValue(undefined),
			getSessionsByIssueId: vi.fn().mockReturnValue([]),
			serializeState: vi.fn().mockReturnValue({ sessions: {}, entries: {} }),
			restoreState: vi.fn(),
			on: vi.fn(),
		};
		vi.mocked(AgentSessionManager).mockImplementation(function () {
			return sessionManager;
		});
		vi.mocked(SharedApplicationServer).mockImplementation(function () {
			return {
				start: vi.fn().mockResolvedValue(undefined),
				stop: vi.fn().mockResolvedValue(undefined),
				getFastifyInstance: vi.fn().mockReturnValue({ post: vi.fn() }),
				getWebhookUrl: vi.fn().mockReturnValue("http://localhost/webhook"),
				registerOAuthCallbackHandler: vi.fn(),
			} as any;
		});
		vi.mocked(LinearEventTransport).mockImplementation(function () {
			return {
				register: vi.fn(),
				on: vi.fn(),
				removeAllListeners: vi.fn(),
			} as any;
		});
		vi.mocked(LinearClient).mockImplementation(function () {
			return { users: { me: vi.fn() } } as any;
		});
	});

	afterEach(() => {
		delete process.env.CYRUS_APP_MENTION_ACTOR_IDS;
		vi.restoreAllMocks();
	});

	describe("decision", () => {
		it("does nothing when the setting is empty (as today)", async () => {
			for (const value of [undefined, "", " , "]) {
				const worker = makeWorker(value);
				existingSession(false);
				const resume = vi
					.spyOn(worker as any, "resumeAgentSession")
					.mockResolvedValue(undefined);
				await send(worker, mentionWebhook({ actorId: APP_USER }));
				expect(tracker.fetchComment).not.toHaveBeenCalled();
				expect(resume).not.toHaveBeenCalled();
			}
		});

		it("reads the setting as an exact comma list", () => {
			expect(
				readAppMentionActorIds({
					CYRUS_APP_MENTION_ACTOR_IDS: ` ${APP_USER} ,${APP_CLIENT},,`,
				}),
			).toEqual([APP_USER, APP_CLIENT]);
			expect(readAppMentionActorIds({})).toEqual([]);
		});

		it("wakes on a listed id in notification.actorId", async () => {
			const worker = makeWorker(APP_USER);
			tracker.fetchComment.mockResolvedValue({
				id: COMMENT_ID,
				body: "@cyrus go on",
				userId: APP_USER,
			});
			existingSession(false);
			const resume = vi
				.spyOn(worker as any, "resumeAgentSession")
				.mockResolvedValue(undefined);
			await send(worker, mentionWebhook({ actorId: APP_USER }));
			expect(resume).toHaveBeenCalledOnce();
			expect(resume.mock.calls[0]![4]).toBe("go on");
		});

		it("wakes on a listed id found only in the comment's botActor.id", async () => {
			const worker = makeWorker(APP_CLIENT);
			existingSession(false);
			const resume = vi
				.spyOn(worker as any, "resumeAgentSession")
				.mockResolvedValue(undefined);
			await send(worker, mentionWebhook({ actorId: null }));
			expect(tracker.fetchComment).toHaveBeenCalledWith(COMMENT_ID);
			expect(resume).toHaveBeenCalledOnce();
		});

		it.each([
			["another bot", appComment("@cyrus go", "other-client-9")],
			["a person", { id: COMMENT_ID, body: "@cyrus go", userId: "person-1" }],
			[
				"the same display name with another id",
				{
					id: COMMENT_ID,
					body: "@cyrus go",
					user: null,
					botActor: { id: "other-client-9", name: "Our App" },
				},
			],
		])("ignores %s", async (_label, comment) => {
			const worker = makeWorker(`${APP_USER},${APP_CLIENT}`);
			tracker.fetchComment.mockResolvedValue(comment);
			existingSession(false);
			const resume = vi
				.spyOn(worker as any, "resumeAgentSession")
				.mockResolvedValue(undefined);
			await send(worker, mentionWebhook({ actorId: null }));
			expect(resume).not.toHaveBeenCalled();
			expect(tracker.createAgentSessionOnComment).not.toHaveBeenCalled();
		});

		it("never wakes on Cyrus itself, even when its ids are listed", async () => {
			const worker = makeWorker(
				`${CYRUS_APP_USER},${CYRUS_CLIENT},${APP_CLIENT}`,
			);
			const errorSpy = vi.spyOn(
				(worker as any).appMentionTrigger.logger,
				"error",
			);
			existingSession(false);
			const resume = vi
				.spyOn(worker as any, "resumeAgentSession")
				.mockResolvedValue(undefined);

			// Cyrus's own app user wrote it (and a listed id is also present).
			tracker.fetchComment.mockResolvedValue({
				id: COMMENT_ID,
				body: "@cyrus go",
				userId: CYRUS_APP_USER,
				botActor: { id: APP_CLIENT },
			});
			await send(worker, mentionWebhook({ actorId: CYRUS_APP_USER }));
			// Written with Cyrus's own OAuth client.
			tracker.fetchComment.mockResolvedValue(
				appComment("@cyrus go", CYRUS_CLIENT),
			);
			await send(worker, mentionWebhook({ commentId: "comment-2" }));

			expect(resume).not.toHaveBeenCalled();
			expect(errorSpy).toHaveBeenCalledWith(
				expect.stringContaining(CYRUS_APP_USER),
			);
		});

		it("logs an error at start when the setting holds Cyrus's own user id", async () => {
			const worker = makeWorker(CYRUS_APP_USER);
			const errorSpy = vi.spyOn(
				(worker as any).appMentionTrigger.logger,
				"error",
			);
			vi.spyOn(worker as any, "loadPersistedState").mockResolvedValue(
				undefined,
			);
			vi.spyOn(worker as any, "startConfigWatcher").mockImplementation(
				() => {},
			);
			vi.spyOn(worker as any, "isWarmSessionsEnabled").mockReturnValue(false);
			await (worker as any).start().catch(() => {});
			await vi.waitFor(() =>
				expect(errorSpy).toHaveBeenCalledWith(
					expect.stringContaining(CYRUS_APP_USER),
				),
			);
			await worker.stop().catch(() => {});
		});

		it("does nothing when the comment cannot be fetched, and tries again later", async () => {
			const worker = makeWorker(APP_CLIENT);
			existingSession(false);
			const resume = vi
				.spyOn(worker as any, "resumeAgentSession")
				.mockResolvedValue(undefined);
			tracker.fetchComment.mockRejectedValueOnce(new Error("not found"));
			await send(worker, mentionWebhook());
			expect(resume).not.toHaveBeenCalled();

			await send(worker, mentionWebhook());
			expect(resume).toHaveBeenCalledOnce();
		});

		it("does nothing when only the mention is left", async () => {
			const worker = makeWorker(APP_CLIENT);
			tracker.fetchComment.mockResolvedValue(
				appComment("[@cyrus](https://linear.app/acme/profiles/cyrus)  "),
			);
			existingSession(false);
			const resume = vi
				.spyOn(worker as any, "resumeAgentSession")
				.mockResolvedValue(undefined);
			await send(worker, mentionWebhook());
			expect(resume).not.toHaveBeenCalled();
		});

		it("strips the leading mention in its usual forms", () => {
			expect(
				stripLeadingMention(
					"[@Cyrus](https://linear.app/acme/profiles/cyrus) please fix",
				),
			).toBe("please fix");
			expect(
				stripLeadingMention("https://linear.app/acme/profiles/cyrus: fix it"),
			).toBe("fix it");
			expect(stripLeadingMention("  @cyrus, fix @it")).toBe("fix @it");
			expect(stripLeadingMention("fix it, @cyrus")).toBe("fix it, @cyrus");
		});
	});

	describe("existing session", () => {
		it("adds the prompt to a running session", async () => {
			const worker = makeWorker(APP_CLIENT);
			const { runner } = existingSession(true);
			const resume = vi.spyOn(worker as any, "resumeAgentSession");
			await send(worker, mentionWebhook());
			expect(runner.addStreamMessage).toHaveBeenCalledWith("please continue");
			expect(resume).not.toHaveBeenCalled();
			expect(tracker.createAgentSessionOnComment).not.toHaveBeenCalled();
		});

		it("resumes a finished session with the comment as prompt", async () => {
			const worker = makeWorker(APP_CLIENT);
			const { session } = existingSession(false);
			const resume = vi
				.spyOn(worker as any, "resumeAgentSession")
				.mockResolvedValue(undefined);
			await send(worker, mentionWebhook());
			expect(resume).toHaveBeenCalledOnce();
			const args = resume.mock.calls[0]!;
			expect(args[0]).toBe(session);
			expect(args[2]).toBe("session-1");
			expect(args[4]).toBe("please continue");
		});

		it("continues the latest of several sessions", async () => {
			const worker = makeWorker(APP_CLIENT);
			existingSession(false, "session-new");
			const old = {
				...sessionManager.getSessionsByIssueId()[0],
				id: "session-old",
				updatedAt: 1,
			};
			const latest = {
				...sessionManager.getSessionsByIssueId()[0],
				updatedAt: 5,
			};
			sessionManager.getSessionsByIssueId.mockReturnValue([latest, old]);
			const prompted = vi
				.spyOn(worker as any, "handleNormalPromptedActivity")
				.mockResolvedValue(undefined);
			await send(worker, mentionWebhook());
			expect(prompted.mock.calls[0]![0].agentSession.id).toBe("session-new");
		});

		it("uses the matched id as the user for access control", async () => {
			const worker = makeWorker(APP_CLIENT, {
				userAccessControl: {
					allowedUsers: ["person-1"],
					blockBehavior: "comment",
				},
			});
			existingSession(false);
			const resume = vi.spyOn(worker as any, "resumeAgentSession");
			await send(worker, mentionWebhook());
			expect(resume).not.toHaveBeenCalled();
			expect(tracker.createAgentActivity).toHaveBeenCalledWith(
				expect.objectContaining({
					agentSessionId: "session-1",
					content: expect.objectContaining({ type: "response" }),
				}),
			);
		});

		it("lets a listed id through an access list that holds it", async () => {
			const worker = makeWorker(APP_CLIENT, {
				userAccessControl: { allowedUsers: [APP_CLIENT] },
			});
			existingSession(false);
			const resume = vi
				.spyOn(worker as any, "resumeAgentSession")
				.mockResolvedValue(undefined);
			await send(worker, mentionWebhook());
			expect(resume).toHaveBeenCalledOnce();
		});

		it("treats a stop word like a person's", async () => {
			const worker = makeWorker(APP_CLIENT);
			tracker.fetchComment.mockResolvedValue(appComment("@cyrus stop"));
			existingSession(true);
			const stop = vi
				.spyOn(worker as any, "handleStopSignal")
				.mockResolvedValue(undefined);
			await send(worker, mentionWebhook());
			expect(stop).toHaveBeenCalledOnce();
		});

		it("answers a waiting question", async () => {
			const worker = makeWorker(APP_CLIENT);
			existingSession(false);
			vi.spyOn(
				(worker as any).askUserQuestionHandler,
				"hasPendingQuestion",
			).mockImplementation((id: unknown) => id === "session-1");
			const answer = vi
				.spyOn(worker as any, "handleAskUserQuestionResponse")
				.mockResolvedValue(undefined);
			await send(worker, mentionWebhook());
			expect(answer).toHaveBeenCalledOnce();
			expect(answer.mock.calls[0]![0].agentActivity.content.body).toBe(
				"please continue",
			);
		});

		it("answers a pending repository choice", async () => {
			const worker = makeWorker(APP_CLIENT);
			(worker as any).repositoryRouter.pendingSelections.set("session-pick", {
				issueId: ISSUE_ID,
				workspaceRepos: [repository],
			});
			const pick = vi
				.spyOn(worker as any, "handleRepositorySelectionResponse")
				.mockResolvedValue(undefined);
			await send(worker, mentionWebhook());
			expect(pick).toHaveBeenCalledOnce();
			expect(pick.mock.calls[0]![0].agentSession.id).toBe("session-pick");
			expect(tracker.createAgentSessionOnComment).not.toHaveBeenCalled();
		});

		it("wakes a session restored after a restart and remembers handled comments", async () => {
			const worker = makeWorker(APP_CLIENT);
			existingSession(false);
			const resume = vi
				.spyOn(worker as any, "resumeAgentSession")
				.mockResolvedValue(undefined);
			await send(worker, mentionWebhook());
			const state = worker.serializeMappings();
			expect(state.appMentionHandledCommentIds).toEqual([COMMENT_ID]);

			// "Restart": a new worker restores the stored state.
			const restarted = makeWorker(APP_CLIENT);
			restarted.restoreMappings(state);
			const resumeAfter = vi
				.spyOn(restarted as any, "resumeAgentSession")
				.mockResolvedValue(undefined);
			await send(restarted, mentionWebhook()); // same comment again
			expect(resumeAfter).not.toHaveBeenCalled();
			await send(restarted, mentionWebhook({ commentId: "comment-2" }));
			expect(resumeAfter).toHaveBeenCalledOnce();
			expect(resume).toHaveBeenCalledOnce();
		});
	});

	describe("once only", () => {
		it("handles a mention delivered twice once", async () => {
			const worker = makeWorker(APP_CLIENT);
			existingSession(false);
			const resume = vi
				.spyOn(worker as any, "resumeAgentSession")
				.mockResolvedValue(undefined);
			await send(worker, mentionWebhook());
			await send(worker, mentionWebhook());
			expect(resume).toHaveBeenCalledOnce();
		});

		it("handles a mention delivered twice at the same moment once", async () => {
			const worker = makeWorker(APP_CLIENT);
			existingSession(false);
			const resume = vi
				.spyOn(worker as any, "resumeAgentSession")
				.mockResolvedValue(undefined);
			await Promise.all([
				send(worker, mentionWebhook()),
				send(worker, mentionWebhook()),
			]);
			expect(tracker.fetchComment.mock.calls.length).toBeLessThanOrEqual(2);
			expect(resume).toHaveBeenCalledOnce();
		});

		it("keeps at most the last handled comment ids", async () => {
			const worker = makeWorker(APP_CLIENT);
			const trigger = (worker as any).appMentionTrigger;
			const ids = Array.from(
				{ length: APP_MENTION_MAX_REMEMBERED_COMMENTS + 5 },
				(_, i) => `c-${i}`,
			);
			trigger.restoreHandledComments(ids);
			const kept = trigger.serializeHandledComments();
			expect(kept).toHaveLength(APP_MENTION_MAX_REMEMBERED_COMMENTS);
			expect(kept[0]).toBe("c-5");
		});

		it(`brakes after ${APP_MENTION_MAX_WAKEUPS_PER_WINDOW} wake-ups per issue and hour`, async () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			try {
				vi.setSystemTime(new Date("2026-12-12T10:00:00Z"));
				const worker = makeWorker(APP_CLIENT);
				existingSession(false);
				const resume = vi
					.spyOn(worker as any, "resumeAgentSession")
					.mockResolvedValue(undefined);
				for (let i = 0; i < APP_MENTION_MAX_WAKEUPS_PER_WINDOW + 2; i++) {
					await send(worker, mentionWebhook({ commentId: `comment-b${i}` }));
				}
				expect(resume).toHaveBeenCalledTimes(
					APP_MENTION_MAX_WAKEUPS_PER_WINDOW,
				);

				vi.setSystemTime(new Date("2026-12-12T11:00:01Z"));
				await send(worker, mentionWebhook({ commentId: "comment-later" }));
				expect(resume).toHaveBeenCalledTimes(
					APP_MENTION_MAX_WAKEUPS_PER_WINDOW + 1,
				);
			} finally {
				vi.useRealTimers();
			}
		});
	});

	describe("no session yet", () => {
		const NEW_SESSION = "session-made-1";

		it("creates a session on the comment and starts it (no created webhook)", async () => {
			const worker = makeWorker(APP_CLIENT);
			const init = spyNewSessionStart(worker);
			tracker.createAgentSessionOnComment.mockResolvedValue({
				success: true,
				agentSessionId: NEW_SESSION,
			});
			await send(worker, mentionWebhook());
			expect(tracker.createAgentSessionOnComment).toHaveBeenCalledWith({
				commentId: COMMENT_ID,
			});
			expect(init).toHaveBeenCalledOnce();
			const [agentSession, repos, workspaceId, , commentBody] =
				init.mock.calls[0]!;
			expect(agentSession.id).toBe(NEW_SESSION);
			expect(agentSession.issue.id).toBe(ISSUE_ID);
			expect(repos).toEqual([repository]);
			expect(workspaceId).toBe(WORKSPACE);
			expect(commentBody).toBe("please continue");
		});

		it("starts once when Linear's created webhook comes after the call returned", async () => {
			const worker = makeWorker(APP_CLIENT);
			const init = spyNewSessionStart(worker);
			tracker.createAgentSessionOnComment.mockResolvedValue({
				success: true,
				agentSessionId: NEW_SESSION,
			});
			await send(worker, mentionWebhook());
			await send(worker, createdWebhook(NEW_SESSION));
			expect(init).toHaveBeenCalledOnce();
		});

		it("starts once when Linear's created webhook comes before the call returned", async () => {
			const worker = makeWorker(APP_CLIENT);
			const init = spyNewSessionStart(worker);
			let finishCreate!: () => void;
			tracker.createAgentSessionOnComment.mockImplementation(
				() =>
					new Promise((resolve) => {
						finishCreate = () =>
							resolve({ success: true, agentSessionId: NEW_SESSION });
					}),
			);
			const mention = send(worker, mentionWebhook());
			await vi.waitFor(() =>
				expect(tracker.createAgentSessionOnComment).toHaveBeenCalled(),
			);
			await send(worker, createdWebhook(NEW_SESSION));
			expect(init).not.toHaveBeenCalled();
			finishCreate();
			await mention;
			expect(init).toHaveBeenCalledOnce();
			expect(init.mock.calls[0]![0].creator.id).toBe(APP_CLIENT);
		});

		it("refuses like a person's mention when the access list lacks the id", async () => {
			const worker = makeWorker(APP_CLIENT, {
				userAccessControl: {
					allowedUsers: ["person-1"],
					blockBehavior: "comment",
				},
			});
			const init = spyNewSessionStart(worker);
			tracker.createAgentSessionOnComment.mockResolvedValue({
				success: true,
				agentSessionId: NEW_SESSION,
			});
			await send(worker, mentionWebhook());
			expect(init).not.toHaveBeenCalled();
			expect(tracker.createAgentActivity).toHaveBeenCalledWith(
				expect.objectContaining({ agentSessionId: NEW_SESSION }),
			);
		});

		it("leaves created webhooks of person mentions alone", async () => {
			const worker = makeWorker(APP_CLIENT);
			const init = spyNewSessionStart(worker);
			await send(worker, createdWebhook("session-person", "comment-person"));
			expect(init).toHaveBeenCalledOnce();
		});
	});
});
