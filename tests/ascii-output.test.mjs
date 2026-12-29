import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { escapeNonAscii } from "../scripts/ascii-output.mjs";

test("escaped server code is ASCII and evaluates to the same values", () => {
	const code = "[\"→ 😀 é\", `a–${1 + 1}–b`, /^[\u2010-\u2015]+$/u.test('–'), /😀/u.test('😀'), { naïve_ł: 1 }.naïve_ł]" + " ".repeat(200);
	const escaped = escapeNonAscii(code);
	assert.match(escaped, /^[\x00-\x7f]*$/);
	assert.equal(JSON.stringify(runInNewContext(escaped)), JSON.stringify(runInNewContext(code)));
});

test("code that would change or grow is left alone", () => {
	const raw = "String.raw`→`" + " ".repeat(200);
	assert.equal(escapeNonAscii(raw), raw);
	const chinese = `"${"邮件".repeat(50)}"`;
	assert.equal(escapeNonAscii(chinese), chinese);
});
