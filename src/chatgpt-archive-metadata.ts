import joplin from 'api';
import { ModelType } from 'api/types';
import type { ChatGptImportLog } from './chatgpt-import-log';
import type { Notebook } from './chatgpt-notebooks';

const metadataTitle = '_ChatGPT-Import-Metadaten';
const format = 'joplin.chatgpt-zip-import';
const metadataMarker = `<!-- ${format}:metadata -->`;
const conversationMarker = /^<!-- joplin\.chatgpt-zip-import:conversation ([A-Za-z0-9+/=]+) -->\r?\n/;
const version = 1;

interface SourceVersion {
	projectId: string;
	updatedTime: number | null;
}

export interface ConversationEntry extends SourceVersion {
	noteId: string;
	legacy?: true;
}

interface OwnedConversation extends SourceVersion {
	archiveId: string;
	conversationId: string;
}

interface ArchiveNote {
	id: string;
	parent_id: string;
	title: string;
	body: string;
}

function isJoplinId(value: unknown): value is string {
	return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
}

function isSourceVersion(value: any): boolean {
	return value && typeof value.projectId === 'string' &&
		(value.updatedTime === null || (Number.isFinite(value.updatedTime) && value.updatedTime > 0));
}

function objectEntries(value: unknown): [string, any][] {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new Error('Invalid mapping table');
	}
	return Object.entries(value);
}

// The index belongs to the archive. A normal note is visible, portable with the
// archive in JEX, and independent of how or where the plugin is installed.
export class ChatGptArchiveMetadata {
	public readonly projects = new Map<string, string>();
	public readonly conversations = new Map<string, ConversationEntry>();
	public readonly libraryFiles = new Set<string>();
	private noteId = '';
	private savedBody = '';

	private nextSaveLog = 0;

	public constructor(private readonly archiveId: string, private readonly log: ChatGptImportLog) {}

	public mappingCounts(): string {
		return `projects=${this.projects.size}; conversations=${this.conversations.size}; libraryFiles=${this.libraryFiles.size}`;
	}

	public load(note: ArchiveNote): void {
		try {
			const json = /^<!-- joplin\.chatgpt-zip-import:metadata -->\r?\n[^]*?\r?\n```json\r?\n([^]*?)\r?\n```\s*$/.exec(note.body)?.[1];
			if (!json) throw new Error('missing metadata marker or JSON block');
			const data = JSON.parse(json);
			if (data?.format !== format || data.version !== version) throw new Error('unknown format or version');
			if (data.archiveId !== this.archiveId) throw new Error('the stored archive ID differs from the selected notebook ID');
			const folderIds = new Set<string>();
			for (const [id, folderId] of objectEntries(data.projects)) {
				if (!id || !isJoplinId(folderId) || folderIds.has(folderId) || folderId === this.archiveId) {
					throw new Error('invalid or duplicate project mapping');
				}
				this.projects.set(id, folderId);
				folderIds.add(folderId);
			}
			const noteIds = new Set<string>();
			for (const [id, entry] of objectEntries(data.conversations)) {
				if (!id || !isJoplinId(entry?.noteId) || noteIds.has(entry.noteId) || entry.noteId === note.id ||
					(entry.legacy !== undefined && (entry.legacy !== true || entry.updatedTime !== null)) ||
					!isSourceVersion(entry)) {
					throw new Error('invalid or duplicate conversation mapping');
				}
				this.conversations.set(id, entry);
				noteIds.add(entry.noteId);
			}
			if (!Array.isArray(data.libraryFiles) || data.libraryFiles.some(id => typeof id !== 'string' || !id)) {
				throw new Error('invalid library file list');
			}
			for (const id of data.libraryFiles) this.libraryFiles.add(id);
		} catch (error) {
			this.log.error('Central metadata parsing or validation failed', error);
			throw new Error(`Cannot read ChatGPT import metadata: ${error.message}`);
		}
		this.noteId = note.id;
		this.savedBody = note.body;
	}

	public resetSaveLogInterval(): void {
		this.nextSaveLog = 0;
	}

	public async save(): Promise<void> {
		const report = this.log.detailed && Date.now() >= this.nextSaveLog;
		if (report) {
			this.log.debug(`Central metadata save started: ${this.mappingCounts()}`);
			this.nextSaveLog = Date.now() + 5000;
		}
		let completed = false;
		try {
			const json = JSON.stringify({
				format,
				version,
				archiveId: this.archiveId,
				projects: Object.fromEntries(this.projects),
				conversations: Object.fromEntries(this.conversations),
				libraryFiles: Array.from(this.libraryFiles),
			}, null, 2);
			const body = [
				metadataMarker,
				'This note is managed by AI Chat Import. Please do not edit or delete it.',
				'',
				'```json',
				json,
				'```',
				'',
			].join('\n');
			if (body === this.savedBody) {
				completed = true;
				return;
			}
			if (this.noteId) {
				const current = await joplin.data.get(['notes', this.noteId], {
					fields: ['body', 'parent_id', 'deleted_time'],
				});
				if (current.body !== this.savedBody || current.parent_id !== this.archiveId || current.deleted_time) {
					throw new Error('The ChatGPT import metadata note changed during the import');
				}
				await joplin.data.put(['notes', this.noteId], null, { body });
			} else {
				const note = await joplin.data.post(['notes'], null, {
					title: metadataTitle, parent_id: this.archiveId, body,
				});
				this.noteId = note.id;
			}
			this.savedBody = body;
			this.log.metadataWrites++;
			completed = true;
		} catch (error) {
			this.log.saveFailed(this.log.detailed ? `Central metadata save failed: ${this.mappingCounts()}`
				: 'Central metadata save failed', error);
			throw error;
		} finally {
			if (report) {
				this.log.debug(`Central metadata save ended: status=${completed ? 'completed' : 'failed'}; ` +
					`${this.mappingCounts()}; writes=${this.log.metadataWrites}`);
			}
		}
	}
}

// Write the provenance with the note body so an interruption between writing
// the note and saving the index cannot lose the identity or its source version.
export function markConversation(body: string, owner: OwnedConversation): string {
	const encoded = Buffer.from(JSON.stringify(owner), 'utf8').toString('base64');
	return `<!-- ${format}:conversation ${encoded} -->\n\n${body}`;
}

export function readConversationOwner(
	body: string, log: ChatGptImportLog,
): OwnedConversation | null {
	const encoded = conversationMarker.exec(body)?.[1];
	if (!encoded) return null;
	try {
		const owner = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
		if (isJoplinId(owner?.archiveId) && typeof owner.conversationId === 'string' &&
			owner.conversationId && isSourceVersion(owner)) return owner;
	} catch (error) {
		log.error('Unreadable conversation marker', error);
	}
	return null;
}

export interface ConversationNote {
	id: string;
	folderId: string;
	owner: OwnedConversation;
}

export async function loadArchive(target: Notebook, log: ChatGptImportLog): Promise<{
	metadata: ChatGptArchiveMetadata;
	notes: Map<string, ConversationNote[]>;
	noteIds: Set<string>;
}> {
	const metadata = new ChatGptArchiveMetadata(target.id, log);
	const notes = new Map<string, ConversationNote[]>();
	const noteIds = new Set<string>();
	const legacyNotes: { id: string; folderId: string }[] = [];
	let metadataFound = false;
	let nextProgress = log.detailed ? Date.now() + 5000 : 0;
	for (const folder of [target, ...(target.children ?? [])]) {
		let page = 1;
		while (true) {
			if (log.detailed && Date.now() >= nextProgress) {
				log.debug(`Central metadata load progress: notesScanned=${noteIds.size}; currentFolderPage=${page}`);
				nextProgress = Date.now() + 5000;
			}
			const result = await joplin.data.get(['folders', folder.id, 'notes'], {
				fields: ['id', 'parent_id', 'title', 'body'], page,
			});
			for (const note of result.items as ArchiveNote[]) {
				noteIds.add(note.id);
				if (folder.id === target.id && (note.body?.startsWith(metadataMarker) || note.title === metadataTitle)) {
					if (metadataFound) throw new Error('More than one ChatGPT import metadata note was found');
					metadata.load(note);
					if (log.detailed) log.debug(`Central metadata note read: ${metadata.mappingCounts()}`);
					metadataFound = true;
					continue;
				}
				const owner = readConversationOwner(note.body, log);
				if (owner?.archiveId === target.id) {
					const matches = notes.get(owner.conversationId) ?? [];
					matches.push({ id: note.id, folderId: note.parent_id, owner });
					notes.set(owner.conversationId, matches);
				} else if (!owner && !metadataFound) {
					legacyNotes.push({ id: note.id, folderId: note.parent_id });
				}
			}
			if (!result.has_more) break;
			page++;
		}
	}
	if (!metadataFound) {
		if (log.detailed) log.debug(`Central metadata note absent; checking legacy notes: candidates=${legacyNotes.length}`);
		await adoptLegacyNotes(metadata, target.id, legacyNotes);
	}
	for (const [conversationId, matches] of notes) {
		if (matches.length !== 1) continue;
		const [{ id, owner }] = matches;
		const entry = metadata.conversations.get(conversationId);
		const atLeastAsNew = entry?.updatedTime == null ||
			(owner.updatedTime !== null && owner.updatedTime >= entry.updatedTime);
		if (!entry || (!entry.legacy && entry.noteId === id && atLeastAsNew)) {
			metadata.conversations.set(conversationId, {
				noteId: id, projectId: owner.projectId, updatedTime: owner.updatedTime,
			});
		}
	}
	return { metadata, notes, noteIds };
}

async function adoptLegacyNotes(
	metadata: ChatGptArchiveMetadata, archiveId: string, notes: { id: string; folderId: string }[],
): Promise<void> {
	const foldersByProject = new Map<string, Set<string>>();
	const projectsByFolder = new Map<string, Set<string>>();
	for (const { id, folderId } of notes) {
		const conversationId = await joplin.data.userDataGet<string>(ModelType.Note, id, 'chatgpt.conversationId');
		if (typeof conversationId !== 'string' || !conversationId) continue;
		if (metadata.conversations.has(conversationId)) {
			throw new Error('Duplicate conversation IDs in the previous ChatGPT archive. Select a new main notebook.');
		}
		const value = await joplin.data.userDataGet<string>(ModelType.Note, id, 'chatgpt.projectId');
		const projectId = typeof value === 'string' && value.startsWith('g-p-') ? value : '';
		// The old importer did not store the export timestamp independently.
		metadata.conversations.set(conversationId, { noteId: id, projectId, updatedTime: null, legacy: true });
		if (projectId) {
			const folders = foldersByProject.get(projectId) ?? new Set<string>();
			folders.add(folderId);
			foldersByProject.set(projectId, folders);
		}
		const projects = projectsByFolder.get(folderId) ?? new Set<string>();
		projects.add(projectId);
		projectsByFolder.set(folderId, projects);
	}
	for (const [projectId, folders] of foldersByProject) {
		if (folders.size !== 1) continue;
		const [folderId] = folders;
		if (folderId !== archiveId && projectsByFolder.get(folderId)?.size === 1) {
			metadata.projects.set(projectId, folderId);
		}
	}
}
