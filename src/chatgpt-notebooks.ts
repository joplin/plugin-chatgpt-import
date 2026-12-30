import joplin from 'api';
import { ViewHandle } from 'api/types';
import type { ChatGptImportLog } from './chatgpt-import-log';
import type { Conversation } from './chatgpt-converter';
import { joinPath, readOptionalJson } from './import-utils';
import { escapeHtml } from './markdown-utils';

export interface Notebook {
	id: string;
	title: string;
	children?: Notebook[];
}

interface ExportProject {
	id?: string;
	project_id?: string;
	name?: string;
	title?: string;
}

const defaultTitle = 'ChatGPT Import';

export async function selectImportNotebook(dialog: ViewHandle, log: ChatGptImportLog): Promise<Notebook | null> {
	const folders: Notebook[] = await joplin.data.get(['folders'], {
		as_tree: 1,
		fields: ['id', 'title', 'parent_id'],
	});
	const defaultId = folders.find(folder => folder.title === defaultTitle)?.id;
	const notebookOptions = folders.map(folder => {
		const value = escapeHtml(folder.id).replace(/"/g, '&quot;');
		return `<option value="${value}"${folder.id === defaultId ? ' selected' : ''}>${escapeHtml(folder.title)}</option>`;
	});

	await joplin.views.dialogs.setHtml(dialog, `
		<form name="destination">
			<p>
				<label for="notebook">Destination notebook</label><br>
				<select id="notebook" name="notebook">
					<option value="">Create a new notebook</option>
					${notebookOptions.join('\n')}
				</select>
			</p>
			<p>
				<label for="title">Name when creating a notebook</label><br>
				<input id="title" name="title" type="text" value="${defaultTitle}">
			</p>
		</form>
	`);

	const result = await joplin.views.dialogs.open(dialog);
	if (result.id !== 'ok') return null;

	const destination = result.formData?.destination;
	if (!destination || typeof destination.notebook !== 'string') {
		throw new Error('No destination notebook was selected');
	}
	if (destination.notebook) {
		const folder = folders.find(item => item.id === destination.notebook);
		if (!folder) throw new Error('The selected notebook is unavailable');
		return folder;
	}
	const title = destination.title?.trim() || defaultTitle;
	try {
		return await joplin.data.post(['folders'], null, { title });
	} catch (error) {
		log.saveFailed('Main notebook creation failed', error);
		throw error;
	}
}

function firstNonBlankString(...values: unknown[]): string {
	return values.find((value): value is string => typeof value === 'string' && !!value.trim()) ?? '';
}

export function chatGptProjectId(conversation: Conversation): string {
	const gizmoId = conversation.gizmo_id;
	return firstNonBlankString(conversation.project_id, conversation.project_uuid, conversation.project?.id,
		conversation.conversation_template_id, typeof gizmoId === 'string' && gizmoId.startsWith('g-p-') ? gizmoId : '');
}

export async function readProjectNames(
	sourceDir: string, conversations: Conversation[], log: ChatGptImportLog,
): Promise<Map<string, string>> {
	const names = new Map<string, string>();
	for (const filename of ['projects.json', 'chatgpt_projects.json']) {
		const catalog = await readOptionalJson<ExportProject[] | Record<string, ExportProject> | null>(
			joinPath(sourceDir, filename), null, log);
		if (!catalog || typeof catalog !== 'object') continue;
		for (const project of Object.values(catalog)) {
			const id = firstNonBlankString(project?.id, project?.project_id);
			const name = firstNonBlankString(project?.name, project?.title);
			if (id) names.set(id, name || names.get(id) || id);
		}
	}

	// Inline project names also apply to other conversations with the same ID.
	for (const conversation of conversations) {
		const id = chatGptProjectId(conversation);
		if (!id) continue;
		const name = firstNonBlankString(conversation.project?.name, conversation.project?.title);
		if (name) {
			names.set(id, name);
		} else if (!names.has(id) && (id.startsWith('g-p-') ||
			id === conversation.project_id || id === conversation.project_uuid || id === conversation.project?.id)) {
			// A conversation template ID can also refer to a custom GPT.
			names.set(id, id);
		}
	}

	return names;
}
