import joplin from 'api';
import { fs, joinPath } from './import-utils';
import { ChatGptArchiveMetadata } from './chatgpt-archive-metadata';
import { importChatGptArchive } from './chatgpt-import';

jest.mock('api', () => ({
	default: { require: () => jest.requireActual('fs-extra') },
}), { virtual: true });
jest.mock('api/types', () => jest.requireActual('../api/types'), { virtual: true });

const api = joplin as any;
const archiveId = 'a'.repeat(32);
const metadataTitle = '_ChatGPT-Import-Metadaten';
const logName = 'chatgpt-import.log';
const maxLogBytes = 1024 * 1024;

let profile: string;
let logPath: string;
let notes: Record<string, any>[];
let folders: { id: string; parent_id?: string; title: string }[];

const conversation = (id: string, updated: number) => ({
	id, title: 'Private conversation title', create_time: 10, update_time: updated, mapping: {},
	project_id: 'g-p-test',
});

beforeEach(async () => {
	profile = await fs.mkdtemp(joinPath(require('os').tmpdir(), 'chatgpt-import-test-'));
	logPath = joinPath(profile, logName);
	folders = [{ id: archiveId, title: 'Archive' }];
	notes = [];
	let nextId = 0;
	const id = () => (++nextId).toString(16).padStart(32, '0');
	api.plugins = { dataDir: jest.fn(async () => profile) };
	api.settings = { value: jest.fn(async () => undefined) };
	api.views = { dialogs: {
		setHtml: jest.fn(async () => {}),
		open: jest.fn(async () => ({ id: 'ok', formData: { destination: { notebook: archiveId } } })),
		showMessageBox: jest.fn(async () => {}),
	} };
	api.data = {
		get: jest.fn(async ([collection, key, relation]) => {
			if (relation === 'notes') {
				return { items: notes.filter(note => note.parent_id === key), has_more: false };
			}
			if (collection === 'notes') return notes.find(note => note.id === key);
			return [{ ...folders[0], children: folders.slice(1) }];
		}),
		post: jest.fn(async ([collection], _query, fields) => {
			const stored = { id: id(), ...fields };
			(collection === 'folders' ? folders : notes).push(stored);
			return stored;
		}),
		put: jest.fn(async ([_collection, key], _query, fields) => {
			const note = notes.find(entry => entry.id === key);
			return Object.assign(note, fields);
		}),
		userDataSet: jest.fn(async () => {}),
	};
	api.fs = {
		archiveExtract: jest.fn(async (source, destination) => {
			const conversations = source === 'initial'
				? [conversation('one', 20), conversation('two', 30), conversation('three', 40)]
				: [conversation('one', 20), conversation('two', 31), conversation('three', 39), conversation('four', 40)];
			await fs.writeJson(joinPath(destination, 'conversations.json'), conversations);
			await fs.writeJson(joinPath(destination, 'projects.json'), [{ id: 'g-p-test', name: 'Private project name' }]);
			return [{ entryName: 'conversations.json' }, { entryName: 'projects.json' }];
		}),
	};
});

afterEach(async () => {
	jest.restoreAllMocks();
	await fs.remove(profile);
});

const run = (sourcePath: string, detailed = false) => importChatGptArchive({ sourcePath } as any, 'dialog', detailed);
const readLog = () => fs.readFile(logPath, 'utf8');

it('writes only the start and aggregate result by default, without preparing detailed metadata counts', async () => {
	const counts = jest.spyOn(ChatGptArchiveMetadata.prototype, 'mappingCounts');
	const write = jest.spyOn(fs, 'appendFile');
	const writeSync = jest.spyOn(fs, 'appendFileSync');
	await run('initial');
	await run('following');
	const log = await readLog();
	expect(log.trim().split('\n')).toHaveLength(4);
	expect(log).toMatch(/status=completed; durationMs=\d+; .*new=1; updated=1; unchanged=1; otherSkipped=1; skipReasons=\{"older-source-timestamp":1\}/);
	expect(counts).not.toHaveBeenCalled();
	expect(write.mock.calls.length).toBeLessThanOrEqual(4);
	expect(writeSync).not.toHaveBeenCalled();
	expect(api.plugins.dataDir).toHaveBeenCalledTimes(2);
	expect(api.settings.value.mock.calls.every(([key]) => key !== 'chatGptImportDiagnostics')).toBe(true);
	expect(api.data.get.mock.calls).toHaveLength(12);
	expect(notes).toHaveLength(5);
	expect(notes.find(note => note.title === metadataTitle).body).toContain('"four"');
});

it('writes detailed checkpoints without additional Joplin API calls', async () => {
	await run('initial');
	const firstApiCalls = Object.fromEntries(Object.entries(api.data).map(([key, mock]) => [key, (mock as jest.Mock).mock.calls.length]));
	await fs.remove(profile);
	await fs.ensureDir(profile);
	notes = [];
	folders = folders.slice(0, 1);
	jest.clearAllMocks();
	await run('initial', true);
	const log = await readLog();
	expect(log).toContain('Conversation JSON started: file=1');
	expect(log).toContain('Conversation JSON ended: file=1; status=completed; conversations=3');
	expect(log).toContain('Auxiliary JSON started: projects.json');
	expect(log).toContain('Central metadata load started');
	expect(log).toContain('Central metadata save ended: status=completed');
	expect(log).toContain('Central metadata at end of processing: projects=1; conversations=3; libraryFiles=0');
	expect(log).toContain('metadataWrites=5');
	expect(log).not.toMatch(/Private|g-p-test|conversationId=/);
	expect(Object.fromEntries(Object.entries(api.data).map(([key, mock]) => [
		key, (mock as jest.Mock).mock.calls.length,
	]))).toEqual(firstApiCalls);
	expect(api.plugins.dataDir).toHaveBeenCalledTimes(1);
});

it('logs storage errors and sanitized stack frames with diagnostics disabled', async () => {
	const failure = new Error('Private conversation title and body');
	failure.stack += '\n    at persist (/private/profile/chatgpt-import.ts:25:1)';
	api.data.userDataSet.mockRejectedValueOnce(failure);
	await run('initial');
	const log = await readLog();
	expect(log).toContain('ERROR: Note user data write failed');
	expect(log).toContain('at chatgpt-import.ts:25:1');
	expect(log).not.toMatch(/Private|\/private\/profile/);
	expect(log).toContain('status=completed-with-errors');
	expect(log).toContain('failedSaves=1');
	expect(notes).toHaveLength(4);
});

it('rotates a full log, bounds the backup and keeps the new summary', async () => {
	await fs.writeFile(logPath, Buffer.alloc(maxLogBytes + 42, 0x61));
	await fs.writeFile(logPath + '.1', 'previous backup');
	await run('initial');
	expect((await fs.stat(logPath + '.1')).size).toBe(maxLogBytes);
	expect((await fs.stat(logPath)).size).toBeLessThan(maxLogBytes);
	expect(await readLog()).toContain('Import ended: status=completed');
});

it('continues the import when log writes and console fallback both fail', async () => {
	jest.spyOn(fs, 'appendFile').mockRejectedValue(new Error('Cannot write log'));
	jest.spyOn(console, 'info').mockImplementation(() => { throw new Error('Cannot write console'); });
	await expect(run('initial', true)).resolves.toBeUndefined();
	expect(notes).toHaveLength(4);
	expect(api.views.dialogs.showMessageBox).toHaveBeenCalledTimes(1);
});

it('preserves the import error when writing the log fails', async () => {
	const failure = new Error('Cannot extract archive');
	api.fs.archiveExtract.mockRejectedValue(failure);
	jest.spyOn(fs, 'appendFile').mockRejectedValue(new Error('Cannot write log'));
	const fallback = jest.spyOn(console, 'info').mockImplementation(() => {});
	await expect(run('initial')).rejects.toThrow(failure.message);
	expect(fallback.mock.calls.join('\n')).toContain('Import ended: status=failed');
});

it('continues saving notes while the log destination is busy', async () => {
	let releaseWrite: () => void;
	const blockedWrite = new Promise<void>(resolve => { releaseWrite = resolve; });
	jest.spyOn(fs, 'appendFile').mockReturnValueOnce(blockedWrite);
	let showSummary: () => void;
	const reachedSummary = new Promise<void>(resolve => { showSummary = resolve; });
	api.views.dialogs.showMessageBox.mockImplementation(async () => { showSummary(); });

	const runningImport = run('initial', true);
	try {
		await reachedSummary;
		expect(notes).toHaveLength(4);
	} finally {
		releaseWrite();
		await runningImport;
	}
});

it('registers diagnostics off by default and uses the updated setting on the next import', async () => {
	let onStart: () => Promise<void>;
	let onChange: (event: { keys: string[] }) => Promise<void>;
	let onExec: (context: { sourcePath: string }) => Promise<void>;
	api.plugins.register = plugin => { onStart = plugin.onStart; };
	api.settings.registerSection = jest.fn(async () => {});
	api.settings.registerSettings = jest.fn(async () => {});
	api.settings.onChange = async handler => { onChange = handler; };
	api.interop = { registerImportModule: async format => {
		if (format.format === 'chatgpt') onExec = format.onExec;
	} };
	api.views.dialogs.create = async () => 'dialog';
	api.views.dialogs.setButtons = async () => {};
	jest.spyOn(console, 'info').mockImplementation(() => {});

	require('./index');
	await onStart();
	expect(api.settings.registerSettings.mock.calls[0][0].chatGptImportDiagnostics.value).toBe(false);

	await onExec({ sourcePath: 'initial' });
	expect(await readLog()).not.toContain('Central metadata load started');
	api.settings.value.mockImplementation(async key => key === 'chatGptImportDiagnostics');
	await onChange({ keys: ['chatGptImportDiagnostics'] });
	await onExec({ sourcePath: 'following' });
	expect(await readLog()).toContain('Central metadata load started');
	expect(api.settings.value.mock.calls.filter(([key]) => key === 'chatGptImportDiagnostics')).toHaveLength(2);
});
