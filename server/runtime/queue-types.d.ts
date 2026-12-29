export type QueueJob = {
	id: number;
	body: unknown;
	/** Counts from 1 and includes the current run. */
	attempts: number;
	/** How often the process died while this job was running. */
	interruptions: number;
};

export type QueueConsumer = (body: unknown, job: { attempts: number; interruptions: number }) => Promise<void>;

export type QueueOptions = {
	/** Jobs that may run at the same time. */
	concurrency: number;
	maxRetries?: number;
	retryDelaySeconds?: (attempts: number, error: unknown) => number;
	/** Runs once a job is out of attempts, before it is deleted. If it throws, the job is kept and tried again later. */
	giveUp?: (body: unknown, error: unknown) => Promise<void>;
};
