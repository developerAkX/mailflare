import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * V8 keeps a script's source in memory, at two bytes per character once a single one is outside Latin-1. Escaping
 * those characters halves that. `\uXXXX` means the same in the strings, template literals, regular expressions and
 * identifiers of bundled code; only `String.raw` would notice, and files using it are left alone.
 */
export function escapeNonAscii(code) {
	if (!/[^\x00-\xff]/.test(code) || code.includes("String.raw")) return code;
	const escaped = code.replace(/[^\x00-\x7f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
	// Mostly non-Latin text, such as a Chinese translation, is smaller as it is.
	return escaped.length < code.length * 2 ? escaped : code;
}

/** Escapes the JavaScript files below a directory. Returns how many changed. */
export function escapeDirectory(directory) {
	let changed = 0;
	for (const name of readdirSync(directory, { recursive: true })) {
		if (!/\.m?js$/.test(name)) continue;
		const path = join(directory, name);
		const code = readFileSync(path, "utf8");
		const escaped = escapeNonAscii(code);
		if (escaped === code) continue;
		writeFileSync(path, escaped);
		changed += 1;
	}
	return changed;
}
