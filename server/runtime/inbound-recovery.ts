import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { messageAttachments, messages } from "@/db/schema";
import { deadLetterInboundMail } from "@/lib/email/dead-letter";
import { storeMessageAttachments } from "@/lib/email/attachments";
import type { InboundQueueMessage } from "@/lib/email/inbound";
import { inboundMessageId } from "@/lib/email/inbound-id";
import { boundParsedEmail } from "@/lib/email/inbound-limits";
import { parseRawMime } from "@/lib/email/parse";
import { settleFailedInboundMessage } from "../../worker-utils";

export function inboundRetryDelay(attempts: number, error: unknown): number {
	let delay = 10;
	settleFailedInboundMessage({ attempts, retry: ({ delaySeconds }) => { delay = delaySeconds; } }, error);
	return delay;
}

/** Keeps the raw mail under `dead/`, because the nightly sweep deletes an original that no message refers to. */
export async function setInboundMailAside(env: CloudflareEnv, payload: InboundQueueMessage, error: unknown): Promise<void> {
	const deadKey = await deadLetterInboundMail(env, payload, error);
	if (deadKey) console.error("Inbound mail dead-lettered", { rawR2Key: payload.rawR2Key, deadKey, recipient: payload.to });
	else console.error("Inbound mail is missing from storage", { rawR2Key: payload.rawR2Key, recipient: payload.to });
}

/**
 * Stores the attachments of a message whose job died after the message was saved and before all its files were.
 * Processing skips a message that is already stored, so without this they would stay missing.
 */
export async function completeInterruptedInbound(env: CloudflareEnv, payload: InboundQueueMessage): Promise<void> {
	const db = getDb(env);
	const messageId = await inboundMessageId(payload.rawR2Key);
	const [message] = await db.select({ id: messages.id }).from(messages).where(eq(messages.id, messageId)).limit(1);
	const raw = message ? await env.BUCKET.get(payload.rawR2Key) : null;
	if (!raw) return;
	const { attachments } = boundParsedEmail(await parseRawMime(await raw.arrayBuffer()));
	const partial = await db.select({ id: messageAttachments.id, r2Key: messageAttachments.r2Key }).from(messageAttachments).where(eq(messageAttachments.messageId, messageId));
	if (partial.length >= attachments.length) return;
	await storeMessageAttachments(env, messageId, attachments);
	for (const { id, r2Key } of partial) {
		await db.delete(messageAttachments).where(eq(messageAttachments.id, id));
		await env.BUCKET.delete(r2Key);
	}
}
