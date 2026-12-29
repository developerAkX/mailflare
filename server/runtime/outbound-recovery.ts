import { and, eq, inArray, isNull, lte } from "drizzle-orm";
import { getDb } from "@/db";
import { messages, outboundJobs } from "@/db/schema";
import { createOutboundFailure } from "@/lib/email/outbound-failure";
import { enqueueOutboundJob } from "@/lib/email/send";

/** Scheduled mail this late is shown as failed for its author to decide, instead of going out as a surprise. */
const MAX_LATE_MS = 24 * 60 * 60_000;

export async function failOutboundJob(env: CloudflareEnv, jobId: string, messageId: string, error: unknown, providerStarted: boolean) {
	const db = getDb(env);
	await db.update(outboundJobs)
		.set({ status: "failed", error: JSON.stringify(createOutboundFailure(error, providerStarted)), updatedAt: new Date() })
		.where(and(eq(outboundJobs.id, jobId), inArray(outboundJobs.status, ["queued", "sending"])));
	await db.update(messages).set({ status: "failed" }).where(and(eq(messages.id, messageId), eq(messages.status, "queued"), isNull(messages.providerMessageId)));
}

/**
 * Settles outgoing mail an earlier process left behind. `before` is when this process started: older jobs that are
 * still being sent belong to a process that died. Those are never sent again, because the provider may already have
 * taken the message; the author sees an unconfirmed failure. Scheduled mail that `queued` does not hold (job ids with
 * a waiting queue job) is queued again.
 */
export async function recoverOutboundJobs(env: CloudflareEnv, before: Date, queued: Set<string>): Promise<void> {
	const db = getDb(env);
	const jobs = await db
		.select({ id: outboundJobs.id, status: outboundJobs.status, scheduledAt: outboundJobs.scheduledAt, messageId: messages.id, providerMessageId: messages.providerMessageId })
		.from(outboundJobs)
		.innerJoin(messages, eq(messages.id, outboundJobs.messageId))
		.where(and(inArray(outboundJobs.status, ["queued", "sending"]), lte(outboundJobs.updatedAt, before)));
	for (const job of jobs) {
		if (job.providerMessageId) {
			await db.update(outboundJobs).set({ status: "sent", error: null, updatedAt: new Date() }).where(eq(outboundJobs.id, job.id));
		} else if (job.status === "sending" || !job.scheduledAt) {
			await failOutboundJob(env, job.id, job.messageId, new Error("The server stopped while sending this message. It may or may not have been delivered."), true);
		} else if (job.scheduledAt.getTime() < Date.now() - MAX_LATE_MS) {
			await failOutboundJob(env, job.id, job.messageId, new Error("The server was not running when this message was due."), false);
		} else if (!queued.has(job.id)) {
			await enqueueOutboundJob(env, job.id, job.messageId, job.scheduledAt);
		}
	}
}
