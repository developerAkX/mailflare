import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { parse } from "node:url";
import next from "next";
import { WebSocketServer } from "ws";
import { getUserAndSessionId } from "@/lib/auth/session";
import { getSessionTokenFromRequest } from "@/lib/realtime/utils";
import { processInboundMessage } from "@/lib/email/incoming-service";
import { processAgentDraftJob } from "@/lib/agent/jobs/utils";
import { processOutboundQueue, type OutboundQueueMessage } from "@/lib/email/send";
import { processWebhookRetry, type WebhookRetryMessage } from "@/lib/email/webhooks";
import { processImportJob } from "@/lib/import/jobs";
import { handleDavRequest, isDavPath } from "@/lib/dav/handler";
import { guardMtaStsHost, hostnameOf, isMtaStsHost } from "@/lib/deliverability/mta-sts";
import { applyPendingMigrations } from "@/lib/migrations/service";
import { processPluginJob } from "@/lib/plugins/host";
import { applyPluginMigrations } from "@/lib/plugins/migrations";
import { INBOUND_MAX_RETRIES, isImportJobMessage, isInboundQueueMessage, isPluginJobMessage, isWebhookRetryMessage } from "../worker-utils";
import { createNodeRuntime, smtpMaxSize } from "./runtime/env";
import { resolveMaxHeaderSize } from "./runtime/http-options";
import { completeInterruptedInbound, inboundRetryDelay, setInboundMailAside } from "./runtime/inbound-recovery";
import { failOutboundJob, recoverOutboundJobs } from "./runtime/outbound-recovery";
import { isRealtimeOriginAllowed } from "./runtime/realtime-origin";
import { serveFetch } from "./runtime/fetch-adapter";
import { installPublicFetch } from "./runtime/public-fetch";
import { applyMigrations } from "./runtime/migrate";
import { startScheduler } from "./runtime/scheduler";
import { startSmtpListener } from "./runtime/smtp";

/** An external database may be shared with a server that is still sending, so its jobs count as abandoned only this late. */
const EXTERNAL_RECOVERY_DELAY_MS = 15 * 60_000;
/** Docker kills the container ten seconds after asking it to stop. */
const SHUTDOWN_LIMIT_MS = 8000;

const isScheduledSend = (body: unknown): body is OutboundQueueMessage => typeof body === "object" && body !== null && (body as { kind?: unknown }).kind === "email.scheduled";

/**
 * The self-hosted entrypoint: one Node process serving the Next app, the
 * realtime WebSocket, the SMTP listener, the job queues and the backup
 * schedule, the same jobs worker.ts spreads across Cloudflare products.
 */
async function main() {
	const port = Number(process.env.PORT ?? 3000);
	const host = process.env.HOST ?? "0.0.0.0";
	const dev = process.env.NODE_ENV !== "production";
	installPublicFetch();
	const runtime = createNodeRuntime();
	const { env } = runtime;
	globalThis.__mailflareNodeEnv = env;

	const migrated = runtime.database
		? [
			...(await applyMigrations(runtime.database, resolve(process.env.MIGRATIONS_DIR ?? join(process.cwd(), "drizzle", "migrations")))),
			...(await applyPluginMigrations(env.DB, "sqlite")),
		]
		: (await applyPendingMigrations(env.DB)).applied;
	if (migrated.length) console.log(`Applied ${migrated.length} migration(s): ${migrated.join(", ")}`);

	const startedAt = new Date();
	const recoverOutbound = () => recoverOutboundJobs(env, startedAt, new Set(runtime.outboundQueue.pending().filter(isScheduledSend).map(({ jobId }) => jobId)))
		.catch((error) => console.error("Recovering outgoing mail failed", error));
	if (runtime.database) await recoverOutbound();
	else setTimeout(recoverOutbound, EXTERNAL_RECOVERY_DELAY_MS).unref();

	runtime.inboundQueue.setConsumer(async (body, { interruptions }) => {
		if (!isInboundQueueMessage(body)) return;
		if (interruptions) await completeInterruptedInbound(env, body);
		const stored = await env.BUCKET.head(body.rawR2Key);
		await env.MAIL_MEMORY!.inTurn(stored?.size ?? 0, () => processInboundMessage(env, body), { patient: true });
	}, {
		concurrency: 2,
		maxRetries: INBOUND_MAX_RETRIES,
		retryDelaySeconds: inboundRetryDelay,
		giveUp: async (body, error) => {
			if (isInboundQueueMessage(body)) await setInboundMailAside(env, body, error);
		},
	});
	runtime.outboundQueue.setConsumer(async (body, { attempts }) => {
		if (isWebhookRetryMessage(body)) await processWebhookRetry(env, body as WebhookRetryMessage);
		else if (isImportJobMessage(body)) await processImportJob(env, { ...body, attempt: attempts });
		else if (isPluginJobMessage(body)) await processPluginJob(env, body);
		else await processOutboundQueue(env, body as OutboundQueueMessage);
	}, {
		concurrency: 4,
		giveUp: async (body, error) => {
			if (isScheduledSend(body)) await failOutboundJob(env, body.jobId, body.messageId, error, false);
		},
	});
	runtime.agentQueue.setConsumer(async (body) => {
		if (typeof body === "object" && body !== null && (body as { kind?: unknown }).kind === "agent.draft" && typeof (body as { jobId?: unknown }).jobId === "string") await processAgentDraftJob(env, (body as { jobId: string }).jobId);
	}, { concurrency: 1 });

	// Next attaches its own "upgrade" listener, which closes any socket whose path
	// matches a route (/api/realtime matches api/[...path]). Give it a server that
	// never listens, so only the listener below sees real upgrades.
	const nextUpgrades = createServer();
	const app = next({ dev, dir: process.cwd(), hostname: host, port, httpServer: nextUpgrades });
	const handle = app.getRequestHandler();
	await app.prepare();

	// Set TRUST_PROXY=1 when a reverse proxy terminates in front of this
	// process; the client IP it appended to x-forwarded-for is then trusted.
	// Direct exposure must leave it unset so only the socket IP is trusted.
	const trustProxy = ["1", "true", "yes"].includes((process.env.TRUST_PROXY ?? "").toLowerCase());

	const server = createServer({ maxHeaderSize: resolveMaxHeaderSize(process.env.MAX_HTTP_HEADER_SIZE) }, (request, response) => {
		// An mta-sts.<domain> host serves the policy file and nothing else of the app.
		const blocked = guardMtaStsHost({ hostname: hostnameOf(request.headers.host ?? ""), pathname: parse(request.url ?? "/").pathname ?? "/", method: request.method ?? "GET" });
		if (blocked) {
			void blocked.text().then((body) => {
				response.writeHead(blocked.status, Object.fromEntries(blocked.headers));
				response.end(request.method === "HEAD" ? undefined : body);
			});
			return;
		}
		// The only client IP that cannot be forged is the socket's. Next sees
		// re-serialized headers, so stamp the resolved IP into a private header
		// after removing every client-supplied forwarding header — otherwise a
		// direct attacker could rotate them to dodge the login rate limiter.
		const forwarded = request.headers["x-forwarded-for"];
		const hops = (Array.isArray(forwarded) ? forwarded.at(-1) : forwarded)
			?.split(",")
			.map((hop) => hop.trim())
			.filter(Boolean) ?? [];
		const clientIp = (trustProxy ? hops.at(-1) : undefined) ?? request.socket.remoteAddress;
		delete request.headers["cf-connecting-ip"];
		delete request.headers["x-forwarded-for"];
		delete request.headers["x-mailflare-client-ip"];
		if (clientIp) request.headers["x-mailflare-client-ip"] = clientIp;
		const parsedUrl = parse(request.url ?? "/", true);
		// CalDAV/CardDAV: PROPFIND and REPORT cannot be Next route handlers, so they are served before Next.
		if (isDavPath(parsedUrl.pathname ?? "")) return void serveFetch(handleDavRequest, request, response, env);
		void handle(request, response, parsedUrl);
	});

	const wss = new WebSocketServer({ noServer: true });
	server.on("upgrade", (request, socket, head) => {
		if (isMtaStsHost(hostnameOf(request.headers.host ?? ""))) {
			socket.destroy();
			return;
		}
		const { pathname } = parse(request.url ?? "/");
		if (pathname !== "/api/realtime") {
			// Next's own dev-mode HMR socket, or anything else, is not ours.
			// Next has no listener until it has served its first request.
			if (!dev || !nextUpgrades.emit("upgrade", request, socket, head)) socket.destroy();
			return;
		}
		if (!isRealtimeOriginAllowed(request.headers, { appUrl: env.APP_URL, trustProxy })) {
			socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
			socket.destroy();
			return;
		}
		const cookie = request.headers.cookie ?? "";
		const token = getSessionTokenFromRequest(new Request("http://localhost/", { headers: { cookie } }));
		void getUserAndSessionId(env, token).then((auth) => {
			if (!auth || auth.user.disabled || auth.user.deletedAt) {
				socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
				socket.destroy();
				return;
			}
			wss.handleUpgrade(request, socket, head, (ws) => runtime.realtime.attach(auth.user.id, ws, auth.sessionId));
		}).catch((error) => {
			// A failed session lookup must not leave the socket hanging.
			console.error("Realtime session lookup failed", error);
			socket.write("HTTP/1.1 500 Internal Server Error\r\n\r\n");
			socket.destroy();
		});
	});

	server.listen(port, host, () => {
		console.log(`Mailflare listening on http://${host}:${port} (data in ${runtime.dataDir})`);
	});

	const smtpPort = Number(process.env.SMTP_INBOUND_PORT ?? 25);
	let smtp: ReturnType<typeof startSmtpListener> | undefined;
	if (smtpPort > 0) {
		smtp = startSmtpListener(env, runtime.mailer, {
			port: smtpPort,
			host: process.env.SMTP_INBOUND_HOST,
			maxSize: smtpMaxSize(),
			hostname: process.env.MAIL_HOSTNAME,
			tls: process.env.SMTP_TLS_KEY && process.env.SMTP_TLS_CERT ? { keyPath: process.env.SMTP_TLS_KEY, certPath: process.env.SMTP_TLS_CERT } : null,
		});
	}
	const stopScheduler = startScheduler(env);

	let stopping = false;
	const shutdown = () => {
		if (stopping) return;
		stopping = true;
		setTimeout(() => process.exit(0), SHUTDOWN_LIMIT_MS).unref();
		stopScheduler();
		smtp?.close();
		// An open live-update socket would keep the server from closing.
		for (const socket of wss.clients) socket.terminate();
		void Promise.all([
			new Promise((done) => server.close(done)),
			runtime.inboundQueue.stop(),
			runtime.outboundQueue.stop(),
			runtime.agentQueue.stop(),
		]).then(() => process.exit(0));
	};
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
}

main().catch((error) => {
	console.error("Mailflare failed to start", error);
	process.exit(1);
});
