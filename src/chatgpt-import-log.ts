import { fs, joinPath } from './import-utils';

const maxLogBytes = 1024 * 1024;
const logFileName = 'chatgpt-import.log';

function consoleLog(message: string): void {
	try {
		console.info(message.trimEnd());
	} catch {
		// Logging must not interrupt the import.
	}
}

class ImportLogFile {
	private pending = '';
	private pendingBytes = 0;
	private writing: Promise<void> | null = null;
	private size: number | undefined;
	public failed = false;
	private dropped = false;

	public constructor(public readonly path: string) {}

	public write(line: string): void {
		if (this.failed) {
			consoleLog(line);
			return;
		}
		const bytes = Buffer.byteLength(line);
		if (this.pendingBytes + bytes > maxLogBytes - 80) {
			this.dropped = true;
			this.pending = '';
			this.pendingBytes = 0;
		}
		this.pending += line;
		this.pendingBytes += bytes;
		if (!this.writing) this.writing = Promise.resolve().then(() => this.flush());
	}

	public async drain(): Promise<void> {
		await this.writing;
	}

	private async flush(): Promise<void> {
		try {
			while (this.pending) {
				const batch = this.pending + (this.dropped ? 'ChatGPT import: log buffer full; entries omitted.\n' : '');
				this.pending = '';
				this.pendingBytes = 0;
				this.dropped = false;
				try {
					if (this.size === undefined) {
						try {
							this.size = (await fs.stat(this.path)).size;
						} catch (error) {
							if (error.code !== 'ENOENT') throw error;
							this.size = 0;
						}
					}
					const bytes = Buffer.byteLength(batch);
					if (this.size + bytes > maxLogBytes) {
						try {
							await fs.rename(this.path, this.path + '.1');
							if (this.size > maxLogBytes) await fs.truncate(this.path + '.1', maxLogBytes);
						} catch (error) {
							if (error.code !== 'ENOENT') throw error;
						}
						this.size = 0;
					}
					await fs.appendFile(this.path, batch, { encoding: 'utf8', mode: 0o600 });
					this.size += bytes;
				} catch (error) {
					consoleLog(batch);
					throw error;
				}
			}
		} catch {
			this.failed = true;
			consoleLog('ChatGPT import: could not write the log file.');
			consoleLog(this.pending);
			this.pending = '';
			this.pendingBytes = 0;
		} finally {
			this.writing = null;
		}
	}
}

// Imports in the same profile share a queue so appends and rotation stay ordered.
let logFile: ImportLogFile | undefined;

export class ChatGptImportLog {
	private readonly startedAt = Date.now();
	private file: ImportLogFile | undefined;
	private started = false;
	private lastSaveError: unknown;
	public failedSaves = 0;
	public metadataWrites = 0;
	public auxiliaryJsonFound = 0;
	public auxiliaryJsonProcessed = 0;
	public errors = 0;

	public constructor(public readonly detailed: boolean) {}

	public open(dataDir?: string): void {
		if (this.started) return;
		this.started = true;
		if (dataDir) {
			const path = joinPath(dataDir, logFileName);
			if (logFile?.path !== path || logFile.failed) logFile = new ImportLogFile(path);
			this.file = logFile;
		}
		this.write('Import started', this.startedAt);
	}

	public debug(message: string): void {
		if (this.detailed) this.write(message);
	}

	public error(operation: string, error: unknown, recovered = false): void {
		if (!recovered) this.errors++;
		const message = `${recovered ? 'RECOVERED' : 'ERROR'}: ${operation}`;
		try {
			// Error messages and absolute stack paths may include user data.
			const stack = (error as Error)?.stack;
			const frames = typeof stack === 'string' ? stack.split('\n').slice(1, 21).flatMap(line => {
				const frame = /^\s+at .*?((?:index|chatgpt-[a-z-]+|import-utils)\.(?:js|ts):\d+:\d+)\)?$/.exec(line);
				return frame ? [`    at ${frame[1]}`] : [];
			}) : [];
			this.write([message, ...frames].join('\n'));
		} catch {
			this.write(message);
		}
	}

	public saveFailed(operation: string, error: unknown): void {
		this.failedSaves++;
		this.lastSaveError = error;
		this.error(operation, error);
	}

	public importFailed(operation: string, error: unknown): void {
		if (!this.failedSaves || error !== this.lastSaveError) this.error(operation, error);
	}

	public async finish(status: string, summary: string): Promise<void> {
		if (status === 'completed' && this.errors) status = 'completed-with-errors';
		this.write(`Import ended: status=${status}; durationMs=${Date.now() - this.startedAt}; ` +
			`${summary}; errors=${this.errors}; failedSaves=${this.failedSaves}`);
		await this.file?.drain();
	}

	private write(message: string, now = Date.now()): void {
		if (!this.started) this.open();
		const line = `${new Date(now).toISOString()} [ChatGPT import ${this.startedAt}] ${message}\n`;
		if (this.file) this.file.write(line);
		else consoleLog(line);
	}
}
