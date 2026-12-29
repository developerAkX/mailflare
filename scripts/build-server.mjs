import { existsSync, rmSync } from "node:fs";
import { build } from "esbuild";
import { escapeDirectory } from "./ascii-output.mjs";

// Bundle the self-hosted entrypoint (server/index.ts) and the app modules it
// pulls in. Next, native modules and network libraries stay external and are
// resolved from node_modules at runtime.
rmSync("dist/chunks", { recursive: true, force: true });
await build({
	entryPoints: { server: "server/index.ts" },
	outdir: "dist",
	outExtension: { ".js": ".mjs" },
	chunkNames: "chunks/[name]-[hash]",
	bundle: true,
	// Code behind a dynamic import (the spam model, the AI libraries) stays out of memory until it is used.
	splitting: true,
	// The source of a loaded file stays in memory too. Names are kept, so stack traces remain readable.
	minifyWhitespace: true,
	minifySyntax: true,
	// Node resolves an external ESM import literally, and Next has no "exports" map: it needs the file name.
	plugins: [
		{ name: "next-headers", setup: (builder) => builder.onResolve({ filter: /^next\/headers$/ }, () => ({ path: "next/headers.js", external: true })) },
		{
			// mailauth loads its BIMI logo checks, with a schema validator and a certificate parser, even when they are
			// turned off as in server/runtime/smtp-auth.ts. That is 10 MB of memory for code that never runs.
			name: "mailauth-without-bimi",
			setup(builder) {
				builder.onResolve({ filter: /\/bimi\/(index|validate-svg)\.js$/ }, ({ importer }) => (/[\\/]mailauth[\\/]/.test(importer) ? { path: "bimi", namespace: "without-bimi" } : undefined));
				builder.onLoad({ filter: /.*/, namespace: "without-bimi" }, () => ({ contents: "const off = () => { throw new Error('BIMI is not part of this build'); }; export { off as bimi, off as validateVMC, off as validateSvg };" }));
			},
		},
	],
	platform: "node",
	format: "esm",
	target: "node22",
	sourcemap: true,
	tsconfig: "tsconfig.json",
	external: [
		"next", "better-sqlite3", "nodemailer", "smtp-server", "ws", "react", "react-dom",
		// Database drivers, loaded only when DATABASE_URL selects them.
		"pg", "postgres", "mysql2", "@libsql/client", "@neondatabase/serverless", "@planetscale/database", "@electric-sql/pglite",
	],
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	// The first import runs before any other: `next/headers` needs this global, which Next only sets once it loads.
	banner: { js: "import \"data:text/javascript,import{AsyncLocalStorage}from'node:async_hooks';globalThis.AsyncLocalStorage??=AsyncLocalStorage\"; import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
	define: { "process.env.MAILFLARE_RUNTIME": '"node"' },
	logLevel: "info",
});

// The image ships this copy: for a TypeScript config Next loads its whole compiler at every start.
await build({
	entryPoints: { "next.config": "next.config.ts" },
	outdir: "dist",
	outExtension: { ".js": ".mjs" },
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	logLevel: "info",
});

const escaped = ["dist", ".next-node/server"].filter((directory) => existsSync(directory)).map(escapeDirectory);
console.log(`Escaped non-ASCII characters in ${escaped.reduce((total, count) => total + count, 0)} files`);
