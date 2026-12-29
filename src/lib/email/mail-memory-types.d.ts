/** Memory counted for one message while it is being received. */
export type MailMemoryHold = {
	/** Counts bytes about to be kept. False when there is no room: drop the message and ask the sender to try again. */
	add(bytes: number): boolean;
	release(): void;
};

/** Set as `env.MAIL_MEMORY` on the self-hosted server, where all messages share one process. */
export type MailMemory = {
	hold(): MailMemoryHold;
	/** Handles large messages one at a time. Throws `MailMemoryBusyError` when the wait is too long, unless `patient`. */
	inTurn<T>(bytes: number, work: () => Promise<T>, options?: { patient?: boolean }): Promise<T>;
};
