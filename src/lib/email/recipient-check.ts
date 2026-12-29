import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { domains, routingRules } from "@/db/schema";
import { matchReportAddress } from "@/lib/deliverability/report-address";
import type { MailHeaders } from "@/lib/email/bulk-mail";
import { resolveInboundAddress } from "@/lib/email/routing";

export type RecipientRefusal = {
	/** Set when the sender's server should try again later instead of bouncing the message. */
	temporary?: boolean;
	reason: string;
	/** The reject rule that refused it, for `recordRuleMatch`. */
	ruleId?: string;
};

/**
 * Why mail for `to` cannot be delivered, or null to accept it. Asked while the sender can still be told: the queue
 * consumer deletes mail that no mailbox or rule takes, so accepting it here would lose it without a trace.
 *
 * Without `headers` (at RCPT TO they have not arrived) a domain with a `mail_type` rule accepts every address, because
 * that rule may still take the message.
 */
export async function findRecipientRefusal(
	env: Pick<CloudflareEnv, "DB">,
	from: string,
	to: string,
	headers?: MailHeaders,
): Promise<RecipientRefusal | null> {
	const db = getDb(env);
	const hostname = to.slice(to.lastIndexOf("@") + 1).toLowerCase();
	const [domain] = await db.select({ id: domains.id, status: domains.status }).from(domains).where(eq(domains.hostname, hostname)).limit(1);
	if (!domain) return { reason: "Relay access denied" };
	if (await matchReportAddress(env, to)) return null;
	if (domain.status === "pending") return { temporary: true, reason: "This domain is not set up to receive mail yet" };
	const decision = await resolveInboundAddress(db, to, from, { headers });
	if (decision?.action === "reject") return { reason: decision.rejectReason ?? "Message rejected by routing rule", ruleId: decision.ruleId };
	if (decision) return null;
	if (!headers) {
		const [bulkRule] = await db.select({ id: routingRules.id }).from(routingRules).where(and(
			eq(routingRules.domainId, domain.id),
			eq(routingRules.scope, "domain"),
			eq(routingRules.enabled, true),
			eq(routingRules.matchField, "mail_type"),
		)).limit(1);
		if (bulkRule) return null;
	}
	return { reason: "No mailbox here by that name" };
}
