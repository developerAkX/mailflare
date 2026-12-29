/** Too many large messages at once. Temporary: the sender should try again. */
export class MailMemoryBusyError extends Error {
	constructor() {
		super("Too much mail at once, try again later");
		// The server bundle and Next each have their own copy of this class, so callers compare the name.
		this.name = "MailMemoryBusyError";
	}
}

export function isMailMemoryBusy(error: unknown): boolean {
	return error instanceof Error && error.name === "MailMemoryBusyError";
}
