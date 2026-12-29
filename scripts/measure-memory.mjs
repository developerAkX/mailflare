/**
 * Measures the self-hosted container's memory, idle and under a fixed light load, in about a minute and a half.
 *
 *   node scripts/measure-memory.mjs <image> [--runs 1] [--env KEY=VALUE ...] [--json out.json]
 *
 * Needs Docker with cgroup v2. Uses a throwaway container and volume, local mail only: outgoing mail goes to a
 * sink inside this process. "working set" is what `docker stats` shows (cgroup memory minus inactive file cache).
 * See docs/memory.md for the method and the recorded results.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { SMTPServer } from "smtp-server";

const args = process.argv.slice(2);
const image = args[0];
if (!image || image.startsWith("--")) throw new Error("Usage: node scripts/measure-memory.mjs <image> [--runs n] [--env K=V] [--json file]");
const options = { runs: 1, env: [], json: null, settle: 70 };
for (let index = 1; index < args.length; index += 2) {
	const value = args[index + 1];
	if (args[index] === "--runs") options.runs = Number(value);
	else if (args[index] === "--env") options.env.push(value);
	else if (args[index] === "--json") options.json = value;
	else if (args[index] === "--settle") options.settle = Number(value);
	else throw new Error(`Unknown option ${args[index]}`);
}

// Long enough for the every-minute jobs and two health checks to have run, which load code of their own.
const SETTLE_MS = options.settle * 1000;
const MB = 1024 * 1024;
const docker = (...command) => execFileSync("docker", command, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Reads the container's cgroup and process figures five times a second from a helper outside the container. */
function startSampler(id, pid) {
	const script = `
		cg=$(find /cg -type d -name "*${id}*" | head -1)
		while [ -d "$cg" ]; do
			eval $(awk '$1=="anon"||$1=="file"||$1=="kernel"||$1=="inactive_file"||$1=="shmem"{printf "%s=%s ",$1,$2}' $cg/memory.stat)
			eval $(awk '/^RssAnon|^RssFile/{sub(":","",$1);printf "%s=%s ",$1,$2}' /proc/${pid}/status 2>/dev/null)
			echo "$(cat $cg/memory.current) $anon $file $kernel $inactive_file $RssAnon $RssFile $(cat $cg/pids.current)"
			sleep 0.2
		done`;
	const child = spawn("docker", ["run", "--rm", "--privileged", "--pid=host", "--cgroupns=host", "-v", "/sys/fs/cgroup:/cg:ro", "alpine:3", "sh", "-c", script], { stdio: ["ignore", "pipe", "ignore"] });
	const samples = [];
	let rest = "";
	child.stdout.on("data", (chunk) => {
		const lines = (rest + chunk).split("\n");
		rest = lines.pop();
		for (const line of lines) {
			const [current, anon, file, kernel, inactive, rssAnon, rssFile] = line.split(" ").map(Number);
			if (Number.isFinite(rssFile)) samples.push({ at: Date.now(), workingSet: (current - inactive) / MB, current: current / MB, anon: anon / MB, file: file / MB, kernel: kernel / MB, rss: (rssAnon + rssFile) / 1024, rssAnon: rssAnon / 1024 });
		}
	});
	return { samples, stop: () => child.kill() };
}

const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
const FIELDS = ["workingSet", "current", "anon", "file", "kernel", "rss", "rssAnon"];
const summarise = (samples, pick) => Object.fromEntries(FIELDS.map((field) => [field, Math.round(pick(samples.map((sample) => sample[field])) * 10) / 10]));

/** A minimal SMTP client: one message, resolves once the server accepted it. */
function deliver(port, from, to, message) {
	return new Promise((resolve, reject) => {
		const socket = createConnection(port, "127.0.0.1");
		const steps = ["EHLO load.test", `MAIL FROM:<${from}>`, `RCPT TO:<${to}>`, "DATA", `${message.replace(/^\./gm, "..")}\r\n.`, "QUIT"];
		let buffer = "";
		socket.setTimeout(20_000, () => socket.destroy(new Error("SMTP timeout")));
		socket.on("error", reject);
		socket.on("data", (chunk) => {
			buffer += chunk;
			if (!/^\d{3} .*\r\n$/m.test(buffer)) return;
			if (/^[45]/.test(buffer)) return socket.destroy(new Error(`SMTP refused: ${buffer}`));
			buffer = "";
			const next = steps.shift();
			if (next) socket.write(`${next}\r\n`);
			else {
				socket.end();
				resolve();
			}
		});
	});
}

function mail(index, to, attachmentBytes = 0) {
	const head = [`From: Sender ${index} <sender${index}@example.net>`, `To: ${to}`, `Subject: Load message ${index}`, `Message-ID: <load-${index}-${Date.now()}@example.net>`, `Date: ${new Date().toUTCString()}`, "MIME-Version: 1.0"];
	const html = `<html><body><h1>Message ${index}</h1>${"<p>Hello, this is an ordinary message with a paragraph of text and a <a href=\"https://example.net/\">link</a>.</p>".repeat(40)}</body></html>`;
	if (!attachmentBytes) return [...head, "Content-Type: text/html; charset=utf-8", "", html].join("\r\n");
	const data = randomBytes(attachmentBytes).toString("base64").replace(/.{76}/g, "$&\r\n");
	return [...head, "Content-Type: multipart/mixed; boundary=b1", "", "--b1", "Content-Type: text/html; charset=utf-8", "", html, "--b1", "Content-Type: application/pdf; name=file.pdf", "Content-Disposition: attachment; filename=file.pdf", "Content-Transfer-Encoding: base64", "", data, "--b1--"].join("\r\n");
}

async function measure() {
	const outbox = [];
	const sink = new SMTPServer({ authOptional: true, disabledCommands: ["STARTTLS"], onData: (stream, session, done) => { stream.resume(); stream.on("end", () => { outbox.push(session.envelope.rcptTo.map((entry) => entry.address)); done(); }); } });
	await new Promise((resolve) => sink.listen(0, "0.0.0.0", resolve));
	const web = 20_000 + Math.floor(Math.random() * 20_000);
	const base = `http://127.0.0.1:${web}`;
	const name = `mailflare-memory-${process.pid}`;
	// Page cache left by an earlier container of the same image would not be charged to this one.
	docker("run", "--rm", "--privileged", "alpine:3", "sh", "-c", "sync; echo 3 > /proc/sys/vm/drop_caches");
	const id = docker("run", "-d", "--name", name, "-p", `127.0.0.1:${web}:3000`, "-p", `127.0.0.1:${web + 1}:25`, "-e", `APP_URL=${base}`, "-e", "MAIL_HOSTNAME=mail.example.test", "-e", `SMTP_URL=smtp://host.docker.internal:${sink.server.address().port}`, ...options.env.flatMap((entry) => ["-e", entry]), image);
	const pid = docker("inspect", "-f", "{{.State.Pid}}", name);
	const sampler = startSampler(id, pid);
	const bootedAt = Date.now();
	let cookie = "";
	const request = async (path, init = {}) => {
		const response = await fetch(base + path, { redirect: "manual", ...init, headers: { cookie, origin: base, ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers } });
		const set = response.headers.getSetCookie().map((entry) => entry.split(";")[0]).filter((entry) => !entry.endsWith("="));
		if (set.length) cookie = set.join("; ");
		const text = await response.text();
		if (response.status >= 400) throw new Error(`${init.method ?? "GET"} ${path} answered ${response.status}: ${text.slice(0, 300)}`);
		return response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text;
	};
	const post = (path, body) => request(path, { method: "POST", body: JSON.stringify(body) });
	try {
		for (;;) {
			if (await fetch(`${base}/api/setup/status`).then((response) => response.ok, () => false)) break;
			if (Date.now() - bootedAt > 60_000) throw new Error(`The container did not start:\n${docker("logs", name)}`);
			await sleep(100);
		}
		const startMs = Date.now() - bootedAt;
		await sleep(SETTLE_MS);
		const idle = summarise(sampler.samples.filter((sample) => sample.at > Date.now() - 8000), median);

		const loadStart = Date.now();
		const password = "throwaway-Passw0rd!";
		await post("/api/auth/register", { name: "Load", domain: "example.test", username: "admin", password, resetEmail: "reset@example.net" });
		await post("/api/auth/login", { email: "admin@example.test", password });
		const { mailboxes } = await request("/api/mailboxes");
		const pages = ["/", "/inbox", "/sent", "/drafts", "/contacts", "/calendar", "/drive", "/admin", "/domains", "/mailboxes", "/general", "/inbox"];
		for (const page of pages) {
			await request(page);
			await Promise.all(["/api/auth/me", "/api/messages/counts", "/api/mailboxes?view=selection", "/api/messages?status=received&group=thread"].map((path) => request(path)));
			await sleep(250);
		}
		// Ten messages, two at a time; the last carries a 3 MB attachment.
		for (let index = 0; index < 10; index += 2) await Promise.all([index, index + 1].map((item) => deliver(web + 1, `sender${item}@example.net`, "admin@example.test", mail(item, "admin@example.test", item === 9 ? 3 * MB : 0))));
		let received = [];
		for (let attempt = 0; attempt < 100 && received.length < 10; attempt += 1) {
			await sleep(200);
			received = [...(await request("/api/messages?status=received")).messages, ...(await request("/api/messages?status=spam")).messages];
		}
		if (received.length < 10) throw new Error(`Only ${received.length} of 10 messages arrived`);
		for (const message of received.slice(0, 5)) await request(`/api/messages/${message.id}`);
		for (let index = 0; index < 2; index += 1) await post("/api/send", { from: "admin@example.test", to: ["friend@example.net"], subject: `Reply ${index}`, html: "<p>Thanks</p>", text: "Thanks", mailboxId: mailboxes[0].id });
		if (outbox.length !== 2) throw new Error(`The sink received ${outbox.length} of 2 messages`);
		const loadEnd = Date.now();
		await sleep(Math.min(SETTLE_MS, 15_000));
		const load = sampler.samples.filter((sample) => sample.at >= loadStart && sample.at <= loadEnd + 1000);
		return {
			startMs, loadSeconds: Math.round((loadEnd - loadStart) / 1000), idle,
			peak: summarise(load, (values) => Math.max(...values)),
			loadMedian: summarise(load, median),
			after: summarise(sampler.samples.filter((sample) => sample.at > Date.now() - 8000), median),
			restarts: Number(docker("inspect", "-f", "{{.RestartCount}}", name)),
		};
	} finally {
		sampler.stop();
		if (process.env.KEEP_CONTAINER !== "1") docker("rm", "-fv", name);
		sink.close();
	}
}

const results = [];
for (let run = 0; run < options.runs; run += 1) {
	const result = await measure();
	results.push(result);
	console.log(`run ${run + 1}: started in ${result.startMs} ms, load took ${result.loadSeconds} s`);
	console.table({ idle: result.idle, "light load, median": result.loadMedian, "light load, peak": result.peak, "idle after load": result.after });
}
if (options.json) writeFileSync(options.json, `${JSON.stringify({ image, env: options.env, results }, null, "\t")}\n`);
process.exit(0);
