import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-sqlite-batch-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({ entryPoints: [join(root, "server/runtime/sqlite-database.ts")], outfile: join(directory, "database.mjs"), bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "silent" });
const { SqliteDatabase } = await import(pathToFileURL(join(directory, "database.mjs")).href);

function open(t) {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	database.db.exec("CREATE TABLE item (name TEXT UNIQUE)");
	return {
		database,
		insert: (name) => database.prepare("INSERT INTO item (name) VALUES (?)").bind(name),
		names: () => database.db.prepare("SELECT name FROM item ORDER BY name").pluck().all(),
	};
}

test("batches started together all commit", async (t) => {
	const { database, insert, names } = open(t);
	await Promise.all([database.batch([insert("a1"), insert("a2")]), database.batch([insert("b1"), insert("b2")])]);
	assert.deepEqual(names(), ["a1", "a2", "b1", "b2"]);
});

test("a failing batch rolls back its own writes and nobody else's", async (t) => {
	const { database, insert, names } = open(t);
	await insert("taken").run();
	// Plugins and tests may wrap statements, so a batch only relies on the public methods.
	const wrapped = { run: async () => insert("taken").run() };
	const failing = assert.rejects(database.batch([insert("lost"), wrapped, insert("also lost")]), /UNIQUE/);
	await Promise.all([failing, insert("other request").run()]);
	assert.deepEqual(names(), ["other request", "taken"]);
});

test("a batch returns each statement's rows and change count", async (t) => {
	const { database, insert } = open(t);
	const [written, read] = await database.batch([insert("x"), database.prepare("SELECT name FROM item")]);
	assert.equal(written.meta.changes, 1);
	assert.deepEqual(read.results, [{ name: "x" }]);
});
