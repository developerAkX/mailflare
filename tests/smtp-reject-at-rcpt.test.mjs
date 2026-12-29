import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import nodemailer from "nodemailer";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-smtp-reject-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { startSmtpListener } from "./server/runtime/smtp.ts";
			export { NodeMailMemory } from "./server/runtime/mail-memory.ts";
		`,
		resolveDir: root,
		sourcefile: "smtp-reject-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
	alias: { "next/headers": "next/headers.js", "next/server": "next/server.js", "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	plugins: [{
		name: "mocks",
		setup(builder) {
			// SPF/DKIM lookups would hit the network; the verdicts do not matter here.
			builder.onResolve({ filter: /^\.\/smtp-auth$/ }, () => ({ path: "smtp-auth", namespace: "mock" }));
			builder.onResolve({ filter: /^@\/lib\/licenses\/service$/ }, () => ({ path: "licenses", namespace: "mock" }));
			builder.onLoad({ filter: /^smtp-auth$/, namespace: "mock" }, () => ({ loader: "js", contents: "export async function verifySmtpAuthentication() { return undefined; }" }));
			builder.onLoad({ filter: /^licenses$/, namespace: "mock" }, () => ({ loader: "js", contents: "export async function getLicenseEntitlements() { return { canForwardEmail: true }; } export async function getLicenseStatus() { return { active: false }; }" }));
		},
	}],
});
const { SqliteDatabase, applyMigrations, startSmtpListener, NodeMailMemory } = await import(pathToFileURL(join(directory, "entry.mjs")).href);

/** A listener on a fresh database holding the admin, plus whatever `rows` inserts. */
async function listen(t, rows, bindings = {}) {
	t.mock.method(console, "log", () => {});
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('admin', 'owner@one.test', 'hash', 'Owner', 'admin', 1, 1); ${rows}`);
	const queued = [];
	const env = {
		DB: database,
		BUCKET: { put: async () => {} },
		INBOUND_QUEUE: { send: async (payload) => { queued.push(payload.to); } },
		...bindings,
	};
	const mailer = { sendRaw: async () => true };
	const server = startSmtpListener(env, mailer, { port: 0, host: "127.0.0.1", maxSize: 1e6, hostname: "mx.test", tls: null });
	t.after(() => server.close());
	if (!server.server.listening) await once(server.server, "listening");
	const transport = nodemailer.createTransport({ host: "127.0.0.1", port: server.server.address().port, secure: false, ignoreTLS: true });
	const send = (to, text = "body") => transport.sendMail({ from: "a@ext.test", to, subject: "hi", text });
	return { database, queued, send, port: server.server.address().port };
}

test("a recipient blocked by a reject rule is refused at RCPT TO and the others still get the message", async (t) => {
	const { database, queued, send } = await listen(t, `
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('one', 'admin', 'one.test', 'z', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('me', 'admin', 'one', 'me', 1), ('blocked', 'admin', 'one', 'blocked', 1);
		INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, action, match_field, match_operator, match_value, reject_reason, enabled, priority, created_at)
			VALUES ('r', 'admin', 'one', 'domain', 'blocked@one.test', 'reject', 'recipient', 'exact', 'blocked@one.test', 'No mail for this address', 1, 10, 1);
	`);

	const info = await send(["me@one.test", "blocked@one.test"]);
	assert.deepEqual(info.accepted, ["me@one.test"]);
	assert.deepEqual(info.rejected, ["blocked@one.test"]);
	assert.match(info.rejectedErrors[0].response, /^550 No mail for this address/);
	assert.deepEqual(queued, ["me@one.test"]);
	const [rule] = database.db.prepare("SELECT match_count FROM routing_rules WHERE id = 'r'").all();
	assert.equal(rule.match_count, 1);

	// Every recipient blocked: nodemailer gives up before DATA.
	await assert.rejects(send("blocked@one.test"), /No mail for this address/);
	assert.deepEqual(queued, ["me@one.test"]);
});

test("an address nothing delivers is refused instead of accepted and dropped", async (t) => {
	const { queued, send } = await listen(t, `
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES
			('one', 'admin', 'one.test', 'z', 'active', 1), ('all', 'admin', 'all.test', 'z', 'active', 1),
			('bulk', 'admin', 'bulk.test', 'z', 'active', 1), ('new', 'admin', 'new.test', 'z', 'pending', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, disabled, created_at) VALUES ('me', 'admin', 'one', 'me', 0, 1), ('off', 'admin', 'one', 'off', 1, 1);
		INSERT INTO domain_deliverability (domain_id, reports_enabled, updated_at) VALUES ('one', 1, 1);
		INSERT INTO routing_rules (id, user_id, domain_id, mailbox_id, scope, pattern, action, match_field, match_operator, match_value, enabled, priority, created_at) VALUES
			('c', 'admin', 'all', 'me', 'domain', '*', 'store', 'recipient', 'contains', '*', 1, 0, 1),
			('b', 'admin', 'bulk', 'me', 'domain', '*', 'store', 'mail_type', 'exact', 'bulk', 1, 0, 1);
	`);
	await assert.rejects(send("typo@one.test"), { responseCode: 550 });
	await assert.rejects(send("off@one.test"), { responseCode: 550 });
	await assert.rejects(send("me@other.test"), { responseCode: 550 });
	// Not active yet: the sender keeps the message and tries again.
	await assert.rejects(send("me@new.test"), { responseCode: 451 });
	assert.deepEqual(queued, []);

	// A plus address, a catch-all, the report address and a rule that needs the headers all still take mail.
	const taken = ["me+tag@one.test", "anyone@all.test", "mailflare-reports@one.test", "list@bulk.test"];
	assert.deepEqual((await send(taken)).accepted, taken);
	assert.deepEqual(queued, taken);
});

test("a large message without room is put off, and one cut off in the middle gives its room back", async (t) => {
	const { queued, send, port } = await listen(t, `
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('one', 'admin', 'one.test', 'z', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('me', 'admin', 'one', 'me', 1);
	`, { MAIL_MEMORY: new NodeMailMemory(300 * 1024) });
	const text = (kilobytes) => `${"x".repeat(1022)}\r\n`.repeat(kilobytes);

	const socket = connect(port, "127.0.0.1");
	for (const command of ["EHLO ext.test", "MAIL FROM:<a@ext.test>", "RCPT TO:<me@one.test>", "DATA", text(500)]) {
		await once(socket, "data");
		socket.write(command.endsWith("\n") ? command : `${command}\r\n`);
	}
	// The unfinished message holds most of the room.
	await new Promise((resolve) => setTimeout(resolve, 100));
	await assert.rejects(send("me@one.test", text(500)), { responseCode: 451 });
	await send("me@one.test");
	socket.destroy();
	await new Promise((resolve) => setTimeout(resolve, 100));
	await send("me@one.test", text(500));
	assert.deepEqual(queued, ["me@one.test", "me@one.test"]);
});
