import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const { outputFiles } = await build({ entryPoints: ["server/runtime/mail-memory.ts"], bundle: true, write: false, format: "esm", platform: "node", tsconfig: "tsconfig.json" });
const { NodeMailMemory } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

const MB = 1024 * 1024;

test("a message that does not fit is refused, small mail never is, and room comes back", () => {
	const memory = new NodeMailMemory(30 * MB);
	const first = memory.hold();
	assert.equal(first.add(20 * MB), true);
	const second = memory.hold();
	assert.equal(second.add(10 * MB), true);
	assert.equal(second.add(10 * MB), false);
	assert.equal(memory.hold().add(200 * 1024), true);

	second.release();
	first.release();
	first.release();
	assert.equal(memory.hold().add(30 * MB), true);
	assert.equal(memory.hold().add(2 * MB), false);
});

test("large messages are handled one at a time, also after a failure", async () => {
	const memory = new NodeMailMemory(30 * MB);
	let running = 0;
	let most = 0;
	const work = (fail) => async () => {
		most = Math.max(most, ++running);
		await new Promise((resolve) => setTimeout(resolve, 5));
		running -= 1;
		if (fail) throw new Error("broken message");
	};
	const results = await Promise.allSettled([true, false, false].map((fail) => memory.inTurn(5 * MB, work(fail))));
	assert.deepEqual(results.map(({ status }) => status), ["rejected", "fulfilled", "fulfilled"]);
	assert.equal(most, 1);
});

test("a wait that is too long ends as busy without letting a later message overtake", async () => {
	const memory = new NodeMailMemory(30 * MB, 10);
	let finish;
	const slow = memory.inTurn(5 * MB, () => new Promise((resolve) => { finish = resolve; }));
	await assert.rejects(memory.inTurn(5 * MB, async () => {}), { name: "MailMemoryBusyError" });
	assert.equal(await memory.inTurn(1024, async () => "small"), "small");
	let ran = false;
	const patient = memory.inTurn(5 * MB, async () => { ran = true; }, { patient: true });
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(ran, false);
	finish();
	await Promise.all([slow, patient]);
	assert.equal(ran, true);
});
