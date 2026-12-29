import type { MailMemory, MailMemoryHold } from "@/lib/email/mail-memory-types";
import { MailMemoryBusyError } from "@/lib/email/mail-memory-utils";

/** Below this a message is ordinary mail: it is never refused for lack of memory and never waits for a large one. */
const SMALL_MESSAGE_BYTES = 256 * 1024;
/** Well below the minute after which the SMTP listener closes a silent connection. */
const TURN_TIMEOUT_MS = 45_000;

/**
 * Bounds the memory large incoming messages take in this process. Checking and storing a message needs several times
 * its size, so a few 25 MB attachments arriving together used to end the process.
 */
export class NodeMailMemory implements MailMemory {
	private received = 0;
	private lastTurn: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly budgetBytes: number,
		private readonly turnTimeoutMs = TURN_TIMEOUT_MS,
	) {}

	hold(): MailMemoryHold {
		let size = 0;
		let charged = 0;
		return {
			add: (bytes) => {
				size += bytes;
				const needed = Math.max(size - SMALL_MESSAGE_BYTES, 0) - charged;
				if (needed <= 0) return true;
				if (this.received + needed > this.budgetBytes) return false;
				this.received += needed;
				charged += needed;
				return true;
			},
			release: () => {
				this.received -= charged;
				charged = 0;
				size = 0;
			},
		};
	}

	async inTurn<T>(bytes: number, work: () => Promise<T>, options: { patient?: boolean } = {}): Promise<T> {
		if (bytes <= SMALL_MESSAGE_BYTES) return work();
		const previous = this.lastTurn;
		let finish!: () => void;
		// Someone who gives up waiting still passes the turn on only after the ones before them are done.
		const finished = new Promise<void>((resolve) => { finish = resolve; });
		this.lastTurn = previous.then(() => finished);
		try {
			if (options.patient) await previous;
			else await this.waitFor(previous);
			return await work();
		} finally {
			finish();
		}
	}

	private async waitFor(previous: Promise<unknown>) {
		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new MailMemoryBusyError()), this.turnTimeoutMs);
		});
		await Promise.race([previous, timeout]).finally(() => clearTimeout(timer));
	}
}
