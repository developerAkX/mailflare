import Database from "better-sqlite3";

/**
 * The D1 database API over a local SQLite file. Drizzle's D1 driver and the
 * app's raw `env.DB.prepare(...)` calls both go through this, so the schema,
 * migrations, FTS index and triggers are identical to a Cloudflare deploy.
 */
type Row = Record<string, unknown>;

function meta(info?: Database.RunResult) {
	return {
		duration: 0,
		size_after: 0,
		rows_read: 0,
		rows_written: info?.changes ?? 0,
		last_row_id: Number(info?.lastInsertRowid ?? 0),
		changed_db: (info?.changes ?? 0) > 0,
		changes: info?.changes ?? 0,
	};
}

function normalizeParam(value: unknown): unknown {
	if (value instanceof Date) return Math.floor(value.getTime() / 1000);
	if (typeof value === "boolean") return value ? 1 : 0;
	if (value instanceof ArrayBuffer) return Buffer.from(value);
	if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
	return value;
}

/** `__failure` is the last error of a `run`, which `batch` reads to stop at once instead of awaiting a promise. */
type Connection = Database.Database & { __statements?: Map<string, Database.Statement>; __failure?: { error: unknown } };

class SqlitePreparedStatement {
	constructor(
		private readonly db: Connection,
		private readonly sql: string,
		private readonly params: unknown[] = [],
	) {}

	bind(...values: unknown[]) {
		return new SqlitePreparedStatement(this.db, this.sql, values.map(normalizeParam));
	}

	private statement() {
		const cache = (this.db as Database.Database & { __statements?: Map<string, Database.Statement> }).__statements
			?? ((this.db as Database.Database & { __statements?: Map<string, Database.Statement> }).__statements = new Map());
		let statement = cache.get(this.sql);
		if (!statement) {
			statement = this.db.prepare(this.sql);
			cache.set(this.sql, statement);
		}
		return statement;
	}

	private isRead(): boolean {
		return /^\s*(select|with|pragma|explain)\b/i.test(this.sql) || /\breturning\b/i.test(this.sql);
	}

	async first<T = Row>(column?: string): Promise<T | null> {
		const row = this.statement().raw(false).get(...this.params) as Row | undefined;
		if (!row) return null;
		return (column ? row[column] : row) as T;
	}

	/** Does all its work before it returns its promise; `batch` depends on that. */
	async run<T = Row>() {
		try {
			if (this.isRead()) {
				const results = this.statement().raw(false).all(...this.params) as T[];
				return { results, success: true as const, meta: meta() };
			}
			const info = this.statement().run(...this.params);
			return { results: [] as T[], success: true as const, meta: meta(info) };
		} catch (error) {
			this.db.__failure = { error };
			throw error;
		}
	}

	async all<T = Row>() {
		return this.run<T>();
	}

	async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]> {
		if (!this.isRead()) {
			this.statement().run(...this.params);
			return [];
		}
		const statement = this.statement();
		const rows = statement.raw(true).all(...this.params) as T[];
		if (options?.columnNames) {
			const names = statement.columns().map((column) => column.name) as unknown as T;
			return [names, ...rows];
		}
		return rows;
	}
}

export class SqliteDatabase {
	readonly db: Database.Database;

	constructor(filename: string) {
		this.db = new Database(filename) as Database.Database & { __statements?: Map<string, Database.Statement> };
		(this.db as Database.Database & { __statements?: Map<string, Database.Statement> }).__statements = new Map();
		this.db.pragma("journal_mode = WAL");
		this.db.pragma("foreign_keys = ON");
		this.db.pragma("busy_timeout = 5000");
		// Stock defaults are correct for the smallest installs, so tuning is
		// opt-in only — no mailbox-size assumptions baked into the tree.
		// Larger self-host databases can raise the page cache and mmap window
		// via env (mmap serves reads straight from the OS page cache), keep
		// sort materialization in memory, or drop synchronous to NORMAL —
		// under WAL that cannot corrupt the database, but a power loss can
		// still roll back the last committed transactions.
		const cacheKb = Number(process.env.SQLITE_CACHE_KB ?? 0);
		const mmapBytes = Number(process.env.SQLITE_MMAP_BYTES ?? 0);
		const synchronous = (process.env.SQLITE_SYNCHRONOUS ?? "").toUpperCase();
		if (Number.isFinite(cacheKb) && cacheKb > 0) this.db.pragma(`cache_size = -${Math.floor(cacheKb)}`);
		if (Number.isFinite(mmapBytes) && mmapBytes > 0) this.db.pragma(`mmap_size = ${Math.floor(mmapBytes)}`);
		if ((process.env.SQLITE_TEMP_STORE ?? "").toLowerCase() === "memory") this.db.pragma("temp_store = memory");
		if (synchronous === "NORMAL" || synchronous === "OFF") this.db.pragma(`synchronous = ${synchronous}`);
	}

	prepare(sql: string) {
		return new SqlitePreparedStatement(this.db as Database.Database & { __statements?: Map<string, Database.Statement> }, sql);
	}

	/**
	 * Run statements atomically, like D1's batch. All requests share this one connection, so nothing may be awaited
	 * between BEGIN and COMMIT: another request's write would join this transaction and be lost if it rolled back,
	 * and a second batch would fail to begin.
	 */
	async batch<T = Row>(statements: Pick<SqlitePreparedStatement, "run">[]) {
		const connection = this.db as Connection;
		return Promise.all(this.db.transaction(() => statements.map((statement) => {
			connection.__failure = undefined;
			const result = statement.run<T>();
			const failure = connection.__failure as Connection["__failure"];
			if (!failure) return result;
			result.catch(() => {});
			throw failure.error;
		}))());
	}

	async exec(sql: string) {
		this.db.exec(sql);
		return { count: 0, duration: 0 };
	}

	async dump(): Promise<ArrayBuffer> {
		const buffer = this.db.serialize();
		return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
	}

	withSession(_constraintOrBookmark?: string) {
		return this;
	}

	getBookmark(): string | null {
		return null;
	}
}

export function openSqliteDatabase(filename: string): D1Database {
	return new SqliteDatabase(filename) as unknown as D1Database;
}
