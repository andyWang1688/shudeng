/** Validated import, repeat import/restoration, and the two distinct removal lifecycles. */
import type { DocumentPickerAsset } from 'expo-document-picker';
import { Directory, File, Paths } from 'expo-file-system';
import { assertNotAborted, type BookIdentity } from '@shudeng/core';
import {
  cancelBookIndexing,
  readBookContent,
  startBookPreparation,
  resumeAvailableBookIndexes,
  type BookContent,
  type BookIndexOptions,
  type BookImportProgress,
} from '../ai/bookIndex';
import { detectBookFormat, engineFormatOf, formatOf, formatProgressLabel } from './pure';
import { ensureProgressTable, loadAllBookProgress } from './progress';
import { cancelConversationRun, listConversationIdsForBook, markConversationsDeleted } from './conversations';
import { deleteBookRecords, lockBookFileOperation, markBookFileReplacing, preserveConflictingBookFile, recoverBookFileIntent, recoverBookFileOperations, removeBookIndexRecords, saveBookFileIntent, type BookFileIntent } from './bookFileOperations';
import { loadBookCover } from './bookCovers';
import type { ImportBookResult, ShelfBookRecord } from './types';
import { pdfImportConfirmation, type PdfImportInfo } from './pdfImport';

export type { BookImportProgress };

export interface ShelfLoadOptions {
  readonly includeRemoved?: boolean;
  readonly onlyRemoved?: boolean;
}

export interface ImportBookOptions extends BookIndexOptions {
  readonly confirmScannedPdf?: (info: PdfImportInfo) => Promise<boolean>;
}

export async function loadShelfBooks(options: ShelfLoadOptions = {}): Promise<readonly ShelfBookRecord[]> {
  const layer = await ensureProgressTable();
  const pending = await recoverBookFileOperations();
  const [rows, removedRows, progress] = await Promise.all([
    layer.store.listBooks(),
    layer.driver.all<{ id: string }>('SELECT id FROM books WHERE removed_at IS NOT NULL'),
    loadAllBookProgress(),
  ]);
  const removed = new Set(removedRows.map((row) => row.id));
  const visible = rows.filter((row) => options.onlyRemoved ? removed.has(row.id) : options.includeRemoved || !removed.has(row.id));
  const records: ShelfBookRecord[] = [];
  // First migration may need to inspect several publications. Avoid inflating all of them concurrently.
  for (const row of visible) {
    const format = formatOf(row.format);
    const item = progress.get(row.id) ?? null;
    const percent = item ? Math.floor(item.percent * 100) : null;
    const page = item?.page ?? null;
    const coverUri = pending.get(row.id)?.conflict ? undefined : await loadBookCover(row).catch(() => undefined);
    records.push({
      id: row.id,
      title: row.title,
      author: row.author ?? null,
      format,
      sourceHash: row.sourceHash,
      removed: removed.has(row.id),
      ...(coverUri ? { coverUri } : {}),
      progressPercent: percent,
      progressPage: page,
      progressLabel: formatProgressLabel(format, page, percent),
      progressChapter: item?.chapter ?? null,
      progressUpdatedAt: item?.updatedAt ?? null,
    });
  }
  void resumeAvailableBookIndexes(rows.filter(row => !pending.get(row.id)?.conflict)).catch(error => console.warn('书内文字恢复失败', error));
  return records;
}

const importing = new Map<string, Promise<ImportBookResult>>();

function recoveryFilesReappeared(intent: BookFileIntent | undefined): boolean {
  return Boolean(intent && (new File(intent.targetUri).exists || new File(intent.stagingUri).exists));
}

/** Picker-independent boundary: provider failures and import failures share the same cleanup. */
export async function importBookAsset(asset: DocumentPickerAsset, options: ImportBookOptions = {}): Promise<ImportBookResult> {
  const format = detectBookFormat(asset.name, asset.mimeType);
  if (!format) throw new Error('仅支持 EPUB 或 PDF 文件');
  if (!asset.name) throw new Error('无法读取文件名');
  const source = new File(asset.uri);
  if (!source.exists) throw new Error('无法读取所选文件');
  assertNotAborted(options.signal);
  // Hash failure must stop import; random IDs silently break deduplication and restoration.
  const digest = (await source.digest('SHA-256')).toLowerCase();
  if (!/^[a-f0-9]{64}$/i.test(digest)) throw new Error('无法核对书籍文件，请重新选择后重试');
  const pending = importing.get(digest);
  if (pending) return pending;
  const operation = (async (): Promise<ImportBookResult> => {
    const layer = await ensureProgressTable();
    const recovery = await recoverBookFileOperations();
    const existing = (await layer.store.listBooks()).find((book) => book.sourceHash.toLowerCase() === digest);
    const pendingImport = existing ? recovery.get(existing.id) : recovery.get(digest) ??
      [...recovery.values()].find(item => item.intent.book.sourceHash.toLowerCase() === digest);
    const interrupted = pendingImport?.intent;
    const repairingConflict = Boolean(pendingImport?.conflict);
    const engineFormat = engineFormatOf(format);
    if (interrupted && (interrupted.book.sourceHash.toLowerCase() !== digest || interrupted.book.format !== engineFormat))
      throw new Error('所选文件与待恢复书籍不一致，请重新选择原文件');
    const id = existing?.id ?? interrupted?.book.id ?? digest;
    const booksDirectory = new Directory(Paths.document, 'Books');
    if (!booksDirectory.exists) booksDirectory.create({ intermediates: true });
    const target = new File(booksDirectory, id + '.' + engineFormat);
    // Reserve the operation exclusively while checking bytes; indexing may still read the same file.
    const releaseLock = lockBookFileOperation(id, false);
    let duplicate: boolean;
    const resumeExistingIndex = () => {
      if (existing) void resumeAvailableBookIndexes([{ ...existing, removedAt: null }], true).catch(error => console.warn('书内文字恢复失败', error));
    };
    const finish = (resume: boolean) => {
      releaseLock();
      if (resume) resumeExistingIndex();
    };
    try {
      assertNotAborted(options.signal);
      if (repairingConflict) {
        const [saved] = await layer.driver.all<{ payload_json: string }>('SELECT payload_json FROM book_file_operations WHERE id = ? AND kind = ?', [id, 'import']);
        const intent = saved ? JSON.parse(saved.payload_json) as BookFileIntent : undefined;
        if (intent?.phase !== 'ready' || intent.book?.sourceHash.toLowerCase() !== digest || intent.book.format !== engineFormat)
          throw new Error('书籍恢复状态已变化，请重新导入');
      } else if (recoveryFilesReappeared(interrupted)) throw new Error('书籍恢复状态已变化，请重新导入');
      duplicate = Boolean(!repairingConflict && existing && target.exists &&
        (await target.digest('SHA-256').catch(() => '')).toLowerCase() === digest);
      assertNotAborted(options.signal);
    } catch (error) {
      finish(false);
      throw error;
    }
    if (existing && duplicate) {
      let restored = false;
      try {
        await layer.store.restoreRemovedBook(id);
        restored = true;
        const book = (await loadShelfBooks()).find((row) => row.id === id);
        if (!book) throw new Error('无法读取已导入的书籍');
        return { status: 'imported', book, isDuplicate: true };
      } finally {
        finish(restored || existing.removedAt === null);
      }
    }
    const staging = new File(booksDirectory, '.importing-' + id + '.' + engineFormat);
    let intent: BookFileIntent = interrupted
      ? { ...interrupted, phase: 'staging' }
      : { kind: 'import', targetUri: target.uri, stagingUri: staging.uri, phase: 'staging', existing: !!existing };
    const stagingIntent = intent;
    let stagingSaved = false;
    let ready = false;
    let preparation: { readonly book: BookIdentity; readonly content: BookContent } | undefined;
    try {
      // Only a replacement needs to stop native reads before changing publication files.
      markBookFileReplacing(id);
      await cancelBookIndexing(id);
      assertNotAborted(options.signal);
      if (repairingConflict && staging.exists) {
        // Reopen the old recovery intent on cancellation, with its conflicting bytes preserved.
        await preserveConflictingBookFile(new File(staging.uri), id, engineFormat);
        assertNotAborted(options.signal);
      }
      await saveBookFileIntent(id, intent);
      stagingSaved = true;
      if (staging.exists) staging.delete();
      await source.copy(staging);
      if ((await staging.digest('SHA-256')).toLowerCase() !== digest.toLowerCase()) throw new Error('所选文件在读取时发生变化，请重新选择后重试');
      const content = await readBookContent(staging.uri, engineFormat, options);
      if (content.pdf && pdfImportConfirmation(content.pdf) && options.confirmScannedPdf && !(await options.confirmScannedPdf(content.pdf))) {
        await recoverBookFileIntent(id, stagingIntent);
        return { status: 'cancelled' };
      }
      assertNotAborted(options.signal);
      const filenameTitle = asset.name.replace(/\.(epub|pdf)$/i, '').trim() || '未命名书籍';
      // Match the native import contract: PDF names come from the selected document; EPUB uses publication metadata.
      const title = existing?.title ?? interrupted?.book.title ?? (format === 'PDF' ? filenameTitle : content.title ?? filenameTitle);
      const author = existing?.author ?? interrupted?.book.author ?? (format === 'PDF' ? null : content.author);
      const book = { id, title, author, format: engineFormat, sourceHash: digest };
      assertNotAborted(options.signal);
      if (repairingConflict && target.exists) {
        await preserveConflictingBookFile(new File(target.uri), id, engineFormat);
        assertNotAborted(options.signal);
      }
      intent = { ...intent, phase: 'ready', book, indexState: { status: 'building', detail: '已导入，可以阅读；正在准备书内文字' } };
      await saveBookFileIntent(id, intent);
      ready = true;
      await recoverBookFileIntent(id, intent);
      preparation = { book, content: content.epub ? { ...content, epub: { ...content.epub, fileUri: target.uri } } : content };
      const record = (await loadShelfBooks()).find((row) => row.id === id);
      if (!record) throw new Error('无法读取导入结果');
      return { status: 'imported', book: record, isDuplicate: existing !== undefined };
    } catch (error) {
      // A validated publication is recoverable, even if promotion/save fails. Keep its durable intent.
      if (!ready && stagingSaved) await recoverBookFileIntent(id, stagingIntent).catch(() => undefined);
      throw error;
    } finally {
      finish(!preparation && existing?.removedAt === null);
      if (preparation) startBookPreparation(preparation.book, preparation.content);
    }
  })().finally(() => { importing.delete(digest); });
  importing.set(digest, operation);
  return operation;
}

export async function importBookFromPicker(options: ImportBookOptions = {}): Promise<ImportBookResult> {
  const DocumentPicker = await import('expo-document-picker');
  const picked = await DocumentPicker.getDocumentAsync({
    type: ['application/epub+zip', 'application/pdf'],
    copyToCacheDirectory: true,
    multiple: false,
  });
  if (picked.canceled || !picked.assets[0]) return { status: 'cancelled' };
  const asset = picked.assets[0];
  try { return await importBookAsset(asset, options); }
  finally {
    // Only the picker's cache copy is disposable; an original provider document is never removed.
    if (asset.uri.startsWith(Paths.cache.uri.replace(/\/$/, '') + '/')) {
      try { const cached = new File(asset.uri); if (cached.exists) cached.delete(); } catch { /* Cache cleanup is safe to retry by the OS. */ }
    }
  }
}

/** Remove only the publication; keep positions, annotations, questions and citation snapshots. */
export async function removeShelfBook(bookId: string): Promise<void> {
  const layer = await ensureProgressTable();
  const pending = await recoverBookFileOperations();
  const interrupted = pending.get(bookId);
  if (interrupted?.conflict) throw new Error(interrupted.conflict);
  const book = await layer.store.getBook(bookId);
  if (!book) throw new Error('书籍不存在或已删除');
  const file = new File(Paths.document, 'Books', book.id + '.' + book.format);
  const staging = new File(Paths.document, 'Books', '.removing-' + book.id + '.' + book.format);
  const intent: BookFileIntent = { kind: 'remove', targetUri: file.uri, stagingUri: staging.uri };
  const unlock = lockBookFileOperation(bookId);
  let intentSaved = false;
  try {
    if (recoveryFilesReappeared(interrupted?.intent)) throw new Error('书籍恢复状态已变化，请重试');
    const conversations = await listConversationIdsForBook(bookId);
    for (const conversationId of conversations) cancelConversationRun(conversationId);
    await cancelBookIndexing(bookId);
    await saveBookFileIntent(bookId, intent);
    intentSaved = true;
    if (file.exists) await file.move(staging);
    await layer.driver.transaction(async tx => {
      await removeBookIndexRecords(tx, bookId);
      await tx.run('UPDATE books SET removed_at = ?, updated_at = ? WHERE id = ?', [Date.now(), Date.now(), bookId]);
    });
    await recoverBookFileIntent(bookId, intent);
  } catch (error) {
    if (intentSaved) await recoverBookFileIntent(bookId, intent).catch(() => undefined);
    throw error;
  } finally {
    unlock();
  }
}

/** Permanent removal is a separate destructive UI action. */
export async function deleteShelfBook(bookId: string): Promise<void> {
  const layer = await ensureProgressTable();
  const pending = await layer.driver.all<{ id: string }>('SELECT id FROM book_file_operations WHERE id = ? AND kind = ?', [bookId, 'delete']);
  const recovery = await recoverBookFileOperations();
  const interrupted = recovery.get(bookId);
  if (interrupted?.conflict) throw new Error(interrupted.conflict);
  const book = await layer.store.getBook(bookId);
  if (!book && pending.length > 0) return;
  if (!book) throw new Error('书籍不存在或已删除');
  const file = new File(Paths.document, 'Books', book.id + '.' + book.format);
  const staging = new File(Paths.document, 'Books', '.deleting-' + book.id + '.' + book.format);
  const intent: BookFileIntent = { kind: 'delete', targetUri: file.uri, stagingUri: staging.uri };
  const unlock = lockBookFileOperation(bookId);
  let intentSaved = false;
  let committed = false;
  let rollbackDeleted = (): void => {};
  try {
    if (recoveryFilesReappeared(interrupted?.intent)) throw new Error('书籍恢复状态已变化，请重试');
    await cancelBookIndexing(bookId);
    const ids = await listConversationIdsForBook(bookId);
    rollbackDeleted = markConversationsDeleted(ids);
    await saveBookFileIntent(bookId, intent);
    intentSaved = true;
    if (file.exists) await file.move(staging);
    await layer.driver.transaction(async (tx) => {
      await deleteBookRecords(tx, bookId, ids);
    });
    committed = true;
    await recoverBookFileIntent(bookId, intent);
  } catch (error) {
    if (!committed) rollbackDeleted();
    if (intentSaved) await recoverBookFileIntent(bookId, intent).catch(() => undefined);
    throw error;
  } finally {
    unlock();
  }
}
