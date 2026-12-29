import { QueueStore } from "./queue-store";
import type { QueueConsumer, QueueJob, QueueOptions } from "./queue-types";

/** A job that was running this many times when the process died is given up instead of taking it down again. */
const MAX_INTERRUPTIONS = 3;
const KEEP_AFTER_FAILED_GIVE_UP_MS = 60 * 60_000;
/** Longest timer; also how soon a queue looks again after a clock change. */
const MAX_WAIT_MS = 60 * 60_000;

/** Queue bodies can carry a credential (an IMAP import's password), which never goes to the log or to disk. */
const hasSecret = (body: unknown): body is { imapPassword: unknown } => Boolean(body && typeof body === "object" && "imapPassword" in body);
const redactSecrets = (body: unknown): unknown => (hasSecret(body) ? { ...body, imapPassword: "[redacted]" } : body);

/**
 * The Queue producer API with an in-process consumer. Jobs are stored on disk before `send` returns and deleted when
 * they finish, so a restart or a crash runs them again: consumers must expect the same job twice, as on Cloudflare.
 */
export class InProcessQueue {
	private consumer: QueueConsumer | null = null;
	private options: QueueOptions = { concurrency: 1 };
	private timer: ReturnType<typeof setTimeout> | null = null;
	private stopped = false;
	private readonly running = new Set<Promise<void>>();
	private readonly memory = new QueueStore(":memory:");

	constructor(readonly name: string, private readonly disk: QueueStore) {}

	setConsumer(consumer: QueueConsumer, options: QueueOptions) {
		this.consumer = consumer;
		this.options = options;
		this.wake(0);
	}

	async send(body: unknown, options?: { delaySeconds?: number }) {
		const store = hasSecret(body) ? this.memory : this.disk;
		store.add(this.name, body, Date.now() + (options?.delaySeconds ?? 0) * 1000);
		this.wake(0);
	}

	async sendBatch(messages: Iterable<{ body: unknown; delaySeconds?: number }>) {
		for (const message of messages) await this.send(message.body, { delaySeconds: message.delaySeconds });
	}

	/** The bodies of all jobs that have not finished. */
	pending(): unknown[] {
		return [...this.disk.bodies(this.name), ...this.memory.bodies(this.name)];
	}

	async metrics() {
		return { backlogCount: this.pending().length };
	}

	/** Starts no more jobs and resolves when the running ones are done. The rest stay on disk for the next start. */
	async stop(): Promise<void> {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		await Promise.all(this.running);
	}

	private wake(delayMs: number) {
		if (this.stopped || !this.consumer) return;
		if (this.timer) clearTimeout(this.timer);
		this.timer = setTimeout(() => this.startDueJobs(), Math.min(Math.max(delayMs, 0), MAX_WAIT_MS));
	}

	private startDueJobs() {
		try {
			for (const store of [this.disk, this.memory]) {
				while (this.running.size < this.options.concurrency) {
					const job = store.claim(this.name, Date.now());
					if (!job) break;
					const run: Promise<void> = this.run(store, job)
						.catch((error) => console.error(`Queue ${this.name}: job bookkeeping failed`, error))
						.finally(() => {
							this.running.delete(run);
							this.wake(0);
						});
					this.running.add(run);
				}
			}
			// A full queue looks again when one of its jobs finishes.
			if (this.running.size >= this.options.concurrency) return;
			const due = [this.disk, this.memory].map((store) => store.nextDueAt(this.name)).filter((at) => at !== null);
			if (due.length) this.wake(Math.min(...due) - Date.now());
		} catch (error) {
			console.error(`Queue ${this.name}: reading jobs failed`, error);
			this.wake(10_000);
		}
	}

	private async run(store: QueueStore, job: QueueJob) {
		let failure: unknown;
		if (job.interruptions >= MAX_INTERRUPTIONS) {
			failure = new Error(`The server stopped ${job.interruptions} times while working on this job`);
		} else {
			try {
				await this.consumer!(job.body, { attempts: job.attempts, interruptions: job.interruptions });
				store.remove(job.id);
				return;
			} catch (error) {
				console.error(`Queue ${this.name}: job failed`, error);
				if (job.attempts <= (this.options.maxRetries ?? 3)) {
					store.release(job.id, Date.now() + (this.options.retryDelaySeconds?.(job.attempts, error) ?? 10) * 1000);
					return;
				}
				failure = error;
			}
		}
		console.error(`Queue ${this.name}: giving up after ${job.attempts} attempts`, redactSecrets(job.body), failure);
		try {
			await this.options.giveUp?.(job.body, failure);
			store.remove(job.id);
		} catch (error) {
			console.error(`Queue ${this.name}: could not set the job aside, keeping it`, error);
			store.release(job.id, Date.now() + KEEP_AFTER_FAILED_GIVE_UP_MS);
		}
	}
}

export function openQueue<T>(name: string, store: QueueStore): Queue<T> & InProcessQueue {
	return new InProcessQueue(name, store) as unknown as Queue<T> & InProcessQueue;
}
