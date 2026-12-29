# Memory use of the Docker image

What the self-hosted container uses, how it was measured, and what is left to save.

## Results

Megabytes, as `docker stats` shows them (container memory minus inactive file cache). One arm64 container with SQLite, the starter plugins and no memory limit. The last column is the median and range of three runs; the first is one run.

| | v0.7.3 | Now |
| --- | --- | --- |
| Idle, 70 seconds after start | 146 | 64 (61 to 71) |
| Light use, median | 230 | 123 (116 to 143) |
| Light use, highest | 312 | 151 (143 to 165) |
| After light use | 312 | 136 (126 to 154) |

Idle stays below 100 MB; an installation in use does not. Memory does not return to the idle figure after use, because code that has been loaded stays loaded.

Light use is what `scripts/measure-memory.mjs` does in about ten seconds: sign in, open the app's screens, receive and send mail, read lists and messages. Large attachments, imports, backups and many people at once need more.

## Setting a limit

Limit the container to 384 MB or more. With that limit the server kept running while eight messages with 24 MB attachments arrived at once. A limit near 100 MB would stop it in the middle of work.

Large incoming messages are handled one after the other, and at most 72 MB of them is held while they arrive. A message that does not fit gets a temporary error (451 over SMTP, 503 to the relay), so the sending server tries again later. Messages below 256 KB are never held back.

## Measuring again

```bash
docker build -t mailflare:test .
node scripts/measure-memory.mjs mailflare:test --runs 3
```

It needs Docker with cgroup v2 and about a minute and a half per run. It uses throwaway data and sends mail only to itself. Close other heavy programs first, and compare images measured on the same machine.

## What keeps it low

| Measure | Where |
| --- | --- |
| Routes load on first use instead of all at start | `preloadEntriesOnStart` in `next.config.ts` |
| Server code is split, so a driver or library loads when it is needed | `scripts/build-server.mjs` |
| The Next.js configuration is compiled, so TypeScript is not loaded at start | `scripts/build-server.mjs` |
| BIMI logo validation, which Mailflare does not use, is left out of `mailauth` | `scripts/build-server.mjs` |
| Server code is stored with one byte per character | `scripts/ascii-output.mjs` |
| Screens behind the sign-in are rendered in the browser only; they never had content before that | `src/plugins/app-screens-server.ts` |
| Large incoming messages take turns | `server/runtime/mail-memory.ts` |
| The health check is a shell command, not a second Node process | `Dockerfile` |
| Node favours size over speed, and freed memory goes back to the system sooner | `CMD` and `MALLOC_*` in `Dockerfile` |

The cost: the first request to a route takes longer, for example 0.14 instead of 0.04 seconds for the message list. Requests after that take as long as before.

To favour speed, override the command with `node dist/server.mjs` and set `MALLOC_ARENA_MAX`, `MALLOC_TRIM_THRESHOLD_` and `MALLOC_MMAP_THRESHOLD_` to empty values.

A public screen (booking, calling cards, shared files) must import `AppPage` from `@/plugins/public-app-page`. The one in `@/plugins/app-pages` sends no content in the first HTML.

## What is left

| Step | Expected gain | Cost |
| --- | --- | --- |
| Store the spam model as a binary file and free the encoded copy | About 10 MB after the first message | A release of `plugin-email-spamml` |
| Run queue and timer code from the same modules as the web routes, which hold a second copy | Not measured | A change to how the server and Next.js are built together |
| Serve the API without Next.js pages | About 15 MB in use | A second build for the interface |

Tried without a reliable gain: heap limits, jemalloc, fewer threads and forced garbage collection. Turning off the optimising compiler saved memory but doubled response times.
