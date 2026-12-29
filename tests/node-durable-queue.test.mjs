import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-durable-queue-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { openQueue } from "./server/runtime/queue.ts";
			export { QueueStore } from "./server/runtime/queue-store.ts";
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { openFileBucket } from "./server/runtime/file-bucket.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { recoverOutboundJobs } from "./server/runtime/outbound-recovery.ts";
			export { completeInterruptedInbound, setInboundMailAside } from "./server/runtime/inbound-recovery.ts";
			export { inboundMessageId } from "./src/lib/email/inbound-id.ts";
		`,
		resolveDir: root,
		sourcefile: "durable-queue-entry.ts",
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
});
const entry = pathToFileURL(join(directory, "entry.mjs")).href;
const m = await import(entry);

let files = 0;
const newFile = () => join(directory, `queue-${files++}.sqlite`);

/** Resolves with the arguments of the first call, so a test can wait for a consumer to run. */
function signal() {
	const { promise, resolve } = Promise.withResolvers();
	return { called: promise, call: (...args) => resolve(args) };
}

test("a job that was running when the process was killed runs again after a restart", async () => {
	const file = newFile();
	const child = spawn(process.execPath, ["--input-type=module", "-e", `
		const { openQueue, QueueStore } = await import(${JSON.stringify(entry)});
		const queue = openQueue("q", new QueueStore(${JSON.stringify(file)}));
		await queue.send({ mail: 1 });
		await queue.send({ mail: 2 }, { delaySeconds: 3600 });
		queue.setConsumer(() => { console.log("running"); return new Promise(() => setInterval(() => {}, 1000)); }, { concurrency: 1 });
	`], { stdio: ["ignore", "pipe", "inherit"] });
	await once(child.stdout, "data");
	child.kill("SIGKILL");
	await once(child, "exit");

	const queue = m.openQueue("q", new m.QueueStore(file));
	const run = signal();
	queue.setConsumer(async (body, job) => run.call(body, job), { concurrency: 1 });
	assert.deepEqual(await run.called, [{ mail: 1 }, { attempts: 2, interruptions: 1 }]);
	await queue.stop();
	assert.deepEqual(queue.pending(), [{ mail: 2 }]);
});

test("a job that keeps taking the process down is set aside instead of run again", async (t) => {
	t.mock.method(console, "error", () => {});
	const file = newFile();
	new m.QueueStore(file).add("q", { mail: "poison" }, 0);
	// Each start claims the job and ends without finishing it.
	for (let start = 0; start < 3; start += 1) assert.ok(new m.QueueStore(file).claim("q", Date.now() + 3_600_000));

	const store = new m.QueueStore(file);
	t.mock.method(Date, "now", () => 9e12);
	const queue = m.openQueue("q", store);
	const setAside = signal();
	queue.setConsumer(() => assert.fail("the job ran again"), { concurrency: 1, giveUp: async (body) => setAside.call(body) });
	assert.deepEqual(await setAside.called, [{ mail: "poison" }]);
	await queue.stop();
	assert.deepEqual(queue.pending(), []);
});

test("a job out of attempts is kept when it cannot be set aside", async (t) => {
	t.mock.method(console, "error", () => {});
	const queue = m.openQueue("q", new m.QueueStore(newFile()));
	const tried = signal();
	let runs = 0;
	await queue.send({ mail: 1 });
	queue.setConsumer(async () => { runs += 1; throw new Error("no"); }, {
		concurrency: 1,
		maxRetries: 2,
		retryDelaySeconds: () => 0,
		giveUp: async () => { tried.call(); throw new Error("disk full"); },
	});
	await tried.called;
	await queue.stop();
	assert.equal(runs, 3);
	assert.deepEqual(queue.pending(), [{ mail: 1 }]);
});

test("a job with a password still runs but is never written to disk", async () => {
	const file = newFile();
	const queue = m.openQueue("q", new m.QueueStore(file));
	await queue.send({ jobId: "imp", imapPassword: "hunter2-secret" });
	const written = readdirSync(directory).filter((name) => join(directory, name).startsWith(file)).map((name) => readFileSync(join(directory, name), "latin1")).join("");
	assert.ok(written.length > 0);
	assert.doesNotMatch(written, /hunter2-secret/);
	const run = signal();
	queue.setConsumer(async (body) => run.call(body.imapPassword), { concurrency: 1 });
	assert.deepEqual(await run.called, ["hunter2-secret"]);
	await queue.stop();
});

async function openMail(t) {
	const database = new m.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await m.applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('u', 'me@one.test', 'hash', 'Me', 'admin', 1, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d', 'u', 'one.test', 'z', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb', 'u', 'd', 'me', 1);
	`);
	return database;
}

test("a restart settles outgoing mail without sending anything twice", async (t) => {
	const database = await openMail(t);
	const now = Math.floor(Date.now() / 1000);
	const jobs = {
		interrupted: { status: "sending" },
		"never-started": { status: "queued" },
		"provider-took-it": { status: "sending", provider: "<x@y>", message: "sent" },
		due: { status: "queued", at: now - 60 },
		future: { status: "queued", at: now + 600 },
		"already-queued": { status: "queued", at: now + 600 },
		"two-days-late": { status: "queued", at: now - 2 * 86400 },
		done: { status: "sent", provider: "<z@y>", message: "sent" },
	};
	for (const [id, { status, at = null, provider = null, message = "queued" }] of Object.entries(jobs)) {
		database.db.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, provider_message_id, created_at) VALUES (?, 'u', 'mb', 'outbound', 'me@one.test', 'a@ext.test', ?, ?, 1)").run(`m-${id}`, message, provider);
		database.db.prepare("INSERT INTO outbound_jobs (id, user_id, message_id, status, payload, scheduled_at, created_at, updated_at) VALUES (?, 'u', ?, ?, '{}', ?, 1, 1)").run(id, `m-${id}`, status, at);
	}
	const sent = [];
	const env = { DB: database, OUTBOUND_QUEUE: { send: async ({ jobId }) => { sent.push(jobId); } } };
	await m.recoverOutboundJobs(env, new Date(), new Set(["already-queued"]));

	assert.deepEqual(sent.sort(), ["due", "future"]);
	const rows = database.db.prepare("SELECT j.id, j.status job, m.status message, json_extract(j.error, '$.kind') kind, json_extract(j.error, '$.retrySafe') safe FROM outbound_jobs j JOIN messages m ON m.id = j.message_id ORDER BY j.id").raw().all();
	assert.deepEqual(rows, [
		["already-queued", "queued", "queued", null, null],
		["done", "sent", "sent", null, null],
		["due", "queued", "queued", null, null],
		["future", "queued", "queued", null, null],
		["interrupted", "failed", "failed", "unconfirmed", 0],
		["never-started", "failed", "failed", "unconfirmed", 0],
		["provider-took-it", "sent", "sent", null, null],
		["two-days-late", "failed", "failed", "preparation", 1],
	]);
});

test("a message whose job died halfway gets all its attachments, once", async (t) => {
	const database = await openMail(t);
	const env = { DB: database, BUCKET: m.openFileBucket(mkdtempSync(join(directory, "blobs-"))) };
	const part = (name) => `--b\r\nContent-Type: text/plain; name=${name}\r\nContent-Disposition: attachment; filename=${name}\r\n\r\n${name} content\r\n`;
	const raw = `From: a@ext.test\r\nTo: me@one.test\r\nSubject: hi\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nbody\r\n${part("one.txt")}${part("two.txt")}--b--\r\n`;
	const payload = { from: "a@ext.test", to: "me@one.test", rawR2Key: "inbound/x.eml", headers: {} };
	await env.BUCKET.put(payload.rawR2Key, raw);
	const id = await m.inboundMessageId(payload.rawR2Key);
	database.db.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, raw_r2_key, created_at) VALUES (?, 'u', 'mb', 'inbound', 'a@ext.test', 'me@one.test', 'received', ?, 1)").run(id, payload.rawR2Key);
	// Only the first file was saved before the process died.
	await env.BUCKET.put("attachments/old/one.txt", "one.txt content");
	database.db.prepare("INSERT INTO message_attachments (id, message_id, filename, content_type, size, disposition, r2_key, created_at) VALUES ('old', ?, 'one.txt', 'text/plain', 15, 'attachment', 'attachments/old/one.txt', 1)").run(id);

	for (let run = 0; run < 2; run += 1) {
		await m.completeInterruptedInbound(env, payload);
		const files = database.db.prepare("SELECT filename, r2_key FROM message_attachments ORDER BY filename").all();
		assert.deepEqual(files.map((file) => file.filename), ["one.txt", "two.txt"]);
		for (const file of files) assert.match(await (await env.BUCKET.get(file.r2_key)).text(), new RegExp(`^${file.filename} content`));
	}
	assert.equal(await env.BUCKET.head("attachments/old/one.txt"), null);
});
