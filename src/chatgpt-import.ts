import joplin from 'api';
import { ImportContext, ViewHandle } from 'api/types';
import { Conversation, convertConversation, parseConversationsJson, escapeLinkText } from './chatgpt-converter';
import { AssetIndex, LibraryFile, collectAttachments } from './asset-index';
import { selectImportNotebook, readProjectNames, chatGptProjectId } from './chatgpt-notebooks';
import { loadArchive, markConversation, readConversationOwner } from './chatgpt-archive-metadata';
import {
	fs, joinPath, basename, dirname, getAllFiles, readOptionalJson, createTempDir, extractZip,
	readConversionOptions, setNoteUserData,
} from './import-utils';

// Replace every occurrence of a literal string. The same file can be
// referenced several times in one conversation.
function replaceAll(text: string, search: string, replacement: string): string {
	return text.split(search).join(replacement);
}

// Recover the file id from an indexed blob path (file_<hex>.dat)
function fileIdOf(filePath: string): string {
	const match = /^(file_[0-9a-fA-F]+)\.dat$/.exec(basename(filePath));
	return match ? match[1] : '';
}

// Read the first bytes of a file, for magic byte sniffing
function readHeaderSync(filePath: string): Uint8Array | null {
	try {
		const fd = fs.openSync(filePath, 'r');
		try {
			const buffer = Buffer.alloc(512);
			const bytesRead = fs.readSync(fd, buffer, 0, 512, 0);
			return new Uint8Array(buffer.slice(0, bytesRead));
		} finally {
			fs.closeSync(fd);
		}
	} catch (error) {
		return null;
	}
}

// Extract the archive and return the directory holding its content, which
// may be nested inside a single root folder.
async function extractZipToTemp(zipPath: string, tempDir: string): Promise<string> {
	const entries = await extractZip(zipPath, tempDir);

	const topLevelDirs = new Set<string>();
	for (const entry of entries) {
		const firstPart = entry.entryName.split('/')[0];
		if (firstPart) {
			topLevelDirs.add(firstPart);
		}
	}

	if (topLevelDirs.size === 1) {
		const rootDir = Array.from(topLevelDirs)[0];
		const rootPath = joinPath(tempDir, rootDir);
		const stat = await fs.stat(rootPath);
		if (stat.isDirectory()) {
			return rootPath;
		}
	}

	return tempDir;
}

let importInProgress = false;

export async function importChatGptArchive(context: ImportContext, dialog: ViewHandle): Promise<void> {
	if (importInProgress) throw new Error('A ChatGPT import is already running');
	importInProgress = true;
	let tempDir = '';
	let importedCount = 0;
	let updatedCount = 0;
	let skippedCount = 0;
	let projectCount = 0;
	let errorCount = 0;
	const summary = () => [
		'ChatGPT import',
		`New conversations: ${importedCount}`,
		`Updated conversations: ${updatedCount}`,
		`Skipped conversations: ${skippedCount}`,
		`New project notebooks: ${projectCount}`,
		`Errors: ${errorCount}`,
	].join('\n');
	try {
		tempDir = await createTempDir('chatgpt-import');
		const sourceDir = await extractZipToTemp(context.sourcePath, tempDir);

		// Read conversations JSON file(s)
		// ChatGPT exports may have either a single conversations.json
		// or multiple conversations-XXX.json files
		const dirFiles = await fs.readdir(sourceDir);
		const conversationFiles = dirFiles
			.filter((f: string) => f.startsWith('conversations') && f.endsWith('.json'))
			.sort();

		if (conversationFiles.length === 0) {
			throw new Error('No conversations JSON files found in archive');
		}

		let conversations: Conversation[] = [];
		for (const file of conversationFiles) {
			const filePath = joinPath(sourceDir, file);
			const jsonContent = await fs.readFile(filePath, 'utf8');
			const parsed = parseConversationsJson(jsonContent);
			conversations = conversations.concat(parsed);
		}

		const notebook = await selectImportNotebook(dialog);
		if (!notebook) return;
		const { metadata, notes, noteIds } = await loadArchive(notebook);
		const projectNames = await readProjectNames(sourceDir, conversations);
		const childIds = new Set((notebook.children ?? []).map(folder => folder.id));
		const projectNotebooks = new Map<string, string>();
		for (const [projectId, folderId] of metadata.projects) {
			if (childIds.has(folderId)) projectNotebooks.set(projectId, folderId);
		}
		for (const conv of conversations) {
			const projectId = chatGptProjectId(conv);
			if (metadata.projects.has(projectId) && !projectNames.has(projectId)) {
				projectNames.set(projectId, projectId);
			}
		}
		await metadata.save();
		for (const [projectId, title] of projectNames) {
			if (projectNotebooks.has(projectId)) continue;
			const folder = await joplin.data.post(['folders'], null, { title, parent_id: notebook.id });
			projectNotebooks.set(projectId, folder.id);
			metadata.projects.set(projectId, folder.id);
			projectCount++;
			await metadata.save();
		}
		const options = await readConversionOptions('assistantName');

		const totalCount = conversations.length;

		console.info(`ChatGPT import: Starting import of ${totalCount} conversations...`);
		console.info(`ChatGPT import: Scanning files in archive...`);
		const allFiles = await getAllFiles(sourceDir);
		console.info(`ChatGPT import: Found ${allFiles.length} files in archive`);

		// Build the asset index. Newer exports flatten attachments
		// into opaque file_<hex>.dat blobs, so the real names and
		// types have to be recovered from the manifests.
		const assetFileNames = await readOptionalJson<Record<string, string>>(
			joinPath(sourceDir, 'conversation_asset_file_names.json'), {});
		const libraryFiles = await readOptionalJson<LibraryFile[]>(
			joinPath(sourceDir, 'library_files.json'), []);

		const attachments = [];
		const knownThreads: Record<string, boolean> = {};
		for (const conv of conversations) {
			const convId = conv.id || conv.conversation_id;
			if (convId) knownThreads[convId] = true;
			for (const attachment of collectAttachments(conv)) attachments.push(attachment);
		}

		const assetIndex = new AssetIndex({
			allFiles,
			assetFileNames,
			libraryFiles,
			attachments,
			readHeader: readHeaderSync,
		});

		// File ids referenced by at least one conversation, used to
		// work out which blobs are left over at the end.
		const referencedFiles: Record<string, boolean> = {};
		// Resource ids by file id, so a file shared by several
		// conversations is only imported once.
		const resourceCache: Record<string, string> = {};

		const attachAsset = async (fileId: string): Promise<string | null> => {
			if (resourceCache[fileId]) return resourceCache[fileId];

			const asset = assetIndex.resolve(fileId);
			if (!asset) return null;

			// Joplin derives the resource mime type and extension
			// from the file path alone - createResourceFromPath
			// ignores file_extension and mime in the props, and
			// only honours title - so the blob has to reach it
			// under a name that ends with the right extension.
			// A hard link avoids duplicating the bytes; it only
			// fails across filesystems, which cannot happen here
			// as the link sits next to the file it points to.
			let uploadPath = asset.path;
			if (basename(asset.path) !== asset.fileName) {
				uploadPath = joinPath(dirname(asset.path), `res-${fileId}-${asset.fileName}`);
				try {
					await fs.link(asset.path, uploadPath);
				} catch (linkError) {
					await fs.copy(asset.path, uploadPath);
				}
			}

			const resource = await joplin.data.post(
				['resources'], null, { title: asset.fileName }, [{ path: uploadPath }]);
			resourceCache[fileId] = resource.id;
			return resource.id;
		};

		console.info(`ChatGPT import: Processing conversations...`);

		for (const conv of conversations) {
			try {
				const converted = convertConversation(conv, options);
				// Skipped conversations still own their attachments.
				for (const asset of converted.assets) referencedFiles[asset.fileId] = true;
				const conversationId = converted.conversationId;
				if (typeof conversationId !== 'string' || !conversationId) throw new Error('Missing conversation ID');

				const candidates = notes.get(conversationId) ?? [];
				const [existing] = candidates;
				const entry = metadata.conversations.get(conversationId);
				if (candidates.length > 1 || (existing && entry?.noteId !== existing.id)) {
					throw new Error('Conflicting ChatGPT conversation assignments');
				}
				if (!existing && entry && noteIds.has(entry.noteId)) {
					if (!entry.legacy) throw new Error('The mapped note does not have a matching ChatGPT import marker');
					skippedCount++;
					continue;
				}

				const sourceTime = typeof conv.update_time === 'number' ? conv.update_time * 1000 : NaN;
				const updatedTime = Number.isFinite(sourceTime) && sourceTime > 0 ? sourceTime : null;
				const previousTime = entry?.updatedTime;
				const projectId = chatGptProjectId(conv);
				const folderId = projectNotebooks.get(projectId);
				const owner = { archiveId: notebook.id, conversationId, projectId: folderId ? projectId : '', updatedTime };
				const destinationId = folderId ?? notebook.id;
				const newer = updatedTime !== null && previousTime != null && updatedTime > previousTime;
				const sameVersion = updatedTime !== null && updatedTime === previousTime;
				const move = sameVersion && owner.projectId !== entry?.projectId;
				const older = previousTime != null && (updatedTime === null || updatedTime < previousTime);
				if (older || (existing && (!newer && !move))) {
					skippedCount++;
					continue;
				}

				let currentBody = '';
				if (existing) {
					const current = await joplin.data.get(['notes', existing.id], {
						fields: ['body', 'parent_id', 'deleted_time'],
					});
					const currentOwner = readConversationOwner(current.body);
					if (!currentOwner || currentOwner.archiveId !== notebook.id ||
						currentOwner.conversationId !== conversationId || currentOwner.updatedTime !== previousTime ||
						currentOwner.projectId !== entry?.projectId ||
						current.parent_id !== existing.folderId || current.deleted_time) {
						throw new Error('The mapped ChatGPT conversation changed during import');
					}
					currentBody = current.body;
				}

				let noteId = existing?.id;
				if (existing && !newer) {
					const body = currentBody.replace(/^.*\r?\n(?:\r?\n)?/, '');
					await joplin.data.put(['notes', existing.id], null, {
						parent_id: destinationId,
						body: markConversation(body, owner),
						user_updated_time: updatedTime,
					});
				} else {
					// Process and attach assets
					let updatedBody = converted.body;
					const usedInConversation: Record<string, boolean> = {};

					for (const assetRef of converted.assets) {
						usedInConversation[assetRef.fileId] = true;
						const placeholder = `asset://${assetRef.fileId}`;

						try {
							const resourceId = await attachAsset(assetRef.fileId);
							if (resourceId) {
								// Images referenced by an asset pointer are
								// emitted with an empty label, as the real
								// file name is only known here. Fill it in
								// so the note shows the original name.
								const asset = assetIndex.resolve(assetRef.fileId);
								if (asset) {
									updatedBody = replaceAll(updatedBody, `![](${placeholder})`,
										`![${escapeLinkText(asset.fileName)}](${placeholder})`);
								}
								updatedBody = replaceAll(updatedBody, placeholder, `:/${resourceId}`);
							} else {
								// The export references a file whose bytes
								// are missing. Leave something readable
								// rather than a broken link.
								updatedBody = replaceAll(updatedBody, `](${placeholder})`,
									`] (missing from export: ${assetRef.name || assetRef.fileId})`);
							}
						} catch (resourceError) {
							console.error(`Failed to attach resource ${assetRef.fileId}:`, resourceError);
							throw resourceError;
						}
					}

					// Images generated in this conversation but stored
					// in the ChatGPT library are not referenced by any
					// message, so append them at the end of the note.
					const libraryAssets = converted.conversationId
						? assetIndex.libraryFilesForThread(
							converted.conversationId, (id) => !!usedInConversation[id])
						: [];

					if (libraryAssets.length) {
						const links: string[] = [];
						for (const asset of libraryAssets) {
							const fileId = fileIdOf(asset.path);
							if (!fileId) continue;
							referencedFiles[fileId] = true;
							try {
								const resourceId = await attachAsset(fileId);
								if (resourceId) {
									const prefix = asset.isImage ? '!' : '';
									links.push(`${prefix}[${asset.fileName}](:/${resourceId})`);
								}
							} catch (resourceError) {
								console.error(`Failed to attach library file ${fileId}:`, resourceError);
								throw resourceError;
							}
						}
						if (links.length) {
							updatedBody += `\n\n# Files from the ChatGPT library\n\n${links.join('\n\n')}\n`;
						}
					}

					const content = {
						body: markConversation(updatedBody, owner),
						parent_id: destinationId,
						user_updated_time: converted.updatedTime,
					};
					const note = existing
						? await joplin.data.put(['notes', existing.id], null, content)
						: await joplin.data.post(['notes'], null, {
							...content, title: converted.title, user_created_time: converted.createdTime,
						});

					// The archive is deleted after import, so record the
					// ids that would otherwise be lost. The project id in
					// particular cannot be recovered from anywhere else.
					noteId = existing?.id ?? note.id;
					await setNoteUserData(noteId, {
						'chatgpt.conversationId': converted.conversationId,
						'chatgpt.projectId': converted.projectId,
					});

				}
				metadata.conversations.set(conversationId, { noteId, projectId: owner.projectId, updatedTime });
				notes.set(conversationId, [{ id: noteId, folderId: destinationId, owner }]);
				noteIds.add(noteId);
				if (existing) {
					updatedCount++;
				} else {
					importedCount++;
				}
			} catch (convError) {
				console.error(`Error converting conversation "${conv.title}":`, convError);
				errorCount++;
				continue;
			}
			await metadata.save();
		}

		// Anything left over belongs to the ChatGPT library or to a
		// project rather than to a conversation. There is no
		// conversation to attach it to, so collect it in one note
		// so that the import stays lossless.
		const leftovers = assetIndex.unreferenced(
			(fileId) => !!referencedFiles[fileId],
			(threadId) => !!knownThreads[threadId]);

		if (leftovers.length) {
			const links: string[] = [];
			const fileIds: string[] = [];
			for (const asset of leftovers) {
				const fileId = fileIdOf(asset.path);
				if (!fileId || metadata.libraryFiles.has(fileId)) continue;
				try {
					const resourceId = await attachAsset(fileId);
					if (resourceId) {
						const prefix = asset.isImage ? '!' : '';
						links.push(`${prefix}[${asset.fileName}](:/${resourceId})`);
						fileIds.push(fileId);
					}
				} catch (resourceError) {
					console.error(`Failed to attach library file ${fileId}:`, resourceError);
					errorCount++;
				}
			}

			if (links.length) {
				await joplin.data.post(['notes'], null, {
					title: 'ChatGPT Library',
					body: `These files were in the export but are not linked to any conversation.\n\n${links.join('\n\n')}\n`,
					parent_id: notebook.id,
				});
				for (const fileId of fileIds) metadata.libraryFiles.add(fileId);
				await metadata.save();
				console.info(`ChatGPT import: ${links.length} unlinked files added to the ChatGPT Library note`);
			}
		}

		await joplin.views.dialogs.showMessageBox(summary());
	} catch (error) {
		errorCount++;
		throw new Error(`${summary()}\n\n${error.message}`);
	} finally {
		// Clean up temp directory
		try {
			if (tempDir) await fs.remove(tempDir);
		} catch (cleanupError) {
			console.error('Failed to clean up temp directory:', cleanupError);
		}
		importInProgress = false;
	}
}
