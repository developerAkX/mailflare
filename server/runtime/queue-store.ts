import Database from "better-sqlite3";
import type { QueueJob } from "./queue-types";

type Row = { id: number; body: string; attempts: number; interruptions: number };

const toJob = ({ body, ...row }: Row): QueueJob => ({ ...row, body: JSON.parse(body) as unknown });

/**
 * The jobs of every queue in one SQLite file, separate from the app's database so that it needs no migration there,
 * never ends up in a backup and works the same when DATABASE_URL names another database.
 */
export class QueueStore {
	private readonly db: Database.Database;

	constructor(filename: string) {
		this.db = new Database(filename);
		// A job is the only record that mail was accepted, so it must be on disk before the sender is told so.
		this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA cache_size = -512;");
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS jobs (
				id INTEGER PRIMARY KEY,
				queue TEXT NOT NULL,
				body TEXT NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0,
				interruptions INTEGER NOT NULL DEFAULT 0,
				due_at INTEGER NOT NULL,
				started_at INTEGER
			);
			CREATE INDEX IF NOT EXISTS jobs_due_idx ON jobs (queue, due_at);
		`);
		// Jobs still marked as started belong to a process that is gone. A job that keeps taking the process down
		// waits longer each time, so the server stays usable in between.
		this.db.prepare("UPDATE jobs SET started_at = NULL, due_at = ? + interruptions * 30000, interruptions = interruptions + 1 WHERE started_at IS NOT NULL").run(Date.now());
	}

	add(queue: string, body: unknown, dueAt: number): void {
		this.db.prepare("INSERT INTO jobs (queue, body, due_at) VALUES (?, ?, ?)").run(queue, JSON.stringify(body), dueAt);
	}

	/** Takes the next due job and counts the attempt, so that one which kills the process is still counted. */
	claim(queue: string, now: number): QueueJob | null {
		const row = this.db.prepare(`
			UPDATE jobs SET started_at = @now, attempts = attempts + 1
			WHERE id = (SELECT id FROM jobs WHERE queue = @queue AND started_at IS NULL AND due_at <= @now ORDER BY due_at, id LIMIT 1)
			RETURNING id, body, attempts, interruptions
		`).get({ queue, now }) as Row | undefined;
		return row ? toJob(row) : null;
	}

	release(id: number, dueAt: number): void {
		this.db.prepare("UPDATE jobs SET started_at = NULL, due_at = ? WHERE id = ?").run(dueAt, id);
	}

	remove(id: number): void {
		this.db.prepare("DELETE FROM jobs WHERE id = ?").run(id);
	}

	nextDueAt(queue: string): number | null {
		return this.db.prepare("SELECT min(due_at) FROM jobs WHERE queue = ? AND started_at IS NULL").pluck().get(queue) as number | null;
	}

	bodies(queue: string): unknown[] {
		return (this.db.prepare("SELECT body FROM jobs WHERE queue = ?").pluck().all(queue) as string[]).map((body) => JSON.parse(body) as unknown);
	}

	close(): void {
		this.db.close();
	}
}
