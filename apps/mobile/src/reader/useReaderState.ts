import { sameEpubSelection } from '@shudeng/core/domain';
import { defaultReaderSpacing } from '@shudeng/core/domain/reader-spacing';
/** Owns persisted EPUB state. SQLite annotation IDs are also the renderer IDs. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, AppState } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { getLegacyHighlightColor } from '../platform/pdfNative';
import {
  deleteReaderAnnotation, deleteReaderBookmarks, loadBookAnnotations, saveBookProgress, saveReaderAnnotation,
  updateReaderAnnotation, loadReaderPreferences, saveReaderPreferences,
  type AnnotationUpdate, type ReaderPreferences, type ShelfAnnotation, type StoredReaderLocator,
} from '../platform/library';
import type { ReaderEvent, ReaderWebViewHandle } from './ReaderWebView';
import { annotationSeedFromShelfAnnotation, storedLocatorFromReaderLocator, readerLocatorFromStoredLocator } from './readerMapping';
import type { ReaderAnnotationSeed, ReaderBookmarkContext, ReaderContentsItem, ReaderNavigationCommand, ReaderNavigationReceipt, ReaderSearchResult, SelectionRect } from './readerProtocol';

export type ReaderSelection = { readonly quote: string; readonly locator: StoredReaderLocator; readonly rects?: readonly SelectionRect[] };
type Options = {
  readonly bookId: string;
  readonly initialLocation?: string | undefined;
  readonly initialAnnotations?: readonly ShelfAnnotation[] | undefined;
  readonly onAnnotationsChanged?: ((annotations: readonly ShelfAnnotation[]) => void) | undefined;
};
type ReaderOwner = { active: boolean; readonly bookId: string };
type ReaderProgress = { locator: StoredReaderLocator; percent: number; chapter: string | null };
const progressSaveIntervalMs = 1200;

export function useReaderState({ bookId, initialLocation, initialAnnotations, onAnnotationsChanged }: Options) {
  const readerRef = useRef<ReaderWebViewHandle>(null);
  const [annotations, setAnnotations] = useState<readonly ShelfAnnotation[]>(initialAnnotations ?? []);
  const annotationsRef = useRef<readonly ShelfAnnotation[]>(initialAnnotations ?? []);
  const annotationsVersion = useRef(0);
  // Position is used by persistence/actions, not by the visible reader UI.
  const currentChapter = useRef<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelectionState] = useState<ReaderSelection | null>(null);
  const currentSelection = useRef<ReaderSelection | null>(null);
  const selectionRevision = useRef(0);
  const setSelection = useCallback((next: ReaderSelection | null) => {
    if (currentSelection.current !== next) selectionRevision.current++;
    currentSelection.current = next;
    setSelectionState(next);
  }, []);
  const selectionActionsEnabled = useRef(true);
  const [noteSelection, setNoteSelection] = useState<ReaderSelection | null>(null);
  const [selectedAnnotation, setSelectedAnnotation] = useState<ShelfAnnotation | null>(null);
  const preferredColor = useRef('yellow');
  const [editingAnnotation, setEditingAnnotation] = useState<ShelfAnnotation | null>(null);
  const [readerReady, setReaderReady] = useState(false);
  const [fixedLayout, setFixedLayout] = useState(false);
  const [readerError, setReaderError] = useState<string | null>(null);
  const [retry, setRetry] = useState<{ bookId: string; attempt: number; location?: string; citationLocation?: string } | null>(null);
  const currentRetry = retry?.bookId === bookId ? retry : null;
  const readerReload = currentRetry?.attempt ?? 0;
  const openingLocation = currentRetry ? currentRetry.location : initialLocation;
  const [noteBody, setNoteBody] = useState('');
  const [savingNote, setSavingNote] = useState(false);
  const savingNoteRef = useRef(false);
  const [contents, setContents] = useState<readonly ReaderContentsItem[]>([]);
  const currentTocHref = useRef<string | null>(null);
  const [contentsLoaded, setContentsLoaded] = useState(false);
  const [bookmarked, setBookmarked] = useState(false);
  const visibleBookmark = useRef(false);
  const updateBookmarkVisibility = useCallback((visible: boolean) => {
    if (visibleBookmark.current === visible) return;
    visibleBookmark.current = visible;
    setBookmarked(visible);
  }, []);
  const bookmarkRequest = useRef(0);
  const bookmarkRequests = useRef(new Map<number, { resolve: (context: ReaderBookmarkContext) => void; reject: (cause: Error) => void; timeout: ReturnType<typeof setTimeout> }>());
  const bookmarkSavingRef = useRef(false);
  const navigationRequests = useRef(new Map<string, (receipt: ReaderNavigationReceipt) => void>());
  const contentsRequest = useRef(0);
  const [contentsBusy, setContentsBusy] = useState(false);
  const activeContentsRequest = useRef<string | null>(null);
  const [contentsOrigin, setContentsOrigin] = useState<Extract<StoredReaderLocator, { type: 'epub' }> | null>(null);
  const [searchResults, setSearchResults] = useState<readonly ReaderSearchResult[]>([]);
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const searchRequest = useRef(0);
  const [preferences, setPreferences] = useState<ReaderPreferences>({ format: 'epub', theme: 'light', fontScale: 1, flow: 'paginated', ...defaultReaderSpacing });
  const [preferencesLoaded, setPreferencesLoaded] = useState(false);
  const latestProgress = useRef<ReaderProgress | null>(null);
  const openingProgress = useRef<ReaderProgress | null>(null);
  const progressWrite = useRef<{ owner: ReaderOwner; progress: ReaderProgress; write: Promise<boolean> } | null>(null);
  const recoveryCitation = useRef<string | undefined>(undefined);
  const failedRetryLocations = useRef(new Set<string>());
  const retryOpened = useRef(true);
  const fallbackPosition = useRef<string | true | undefined>(undefined);
  const lastSavedAt = useRef(0);
  const progressSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const readyRef = useRef(false);
  const loadedPreferencesBook = useRef<string | null>(null);
  const initializedReader = useRef<string | null>(null);
  const readerOwner = useRef<ReaderOwner>({ active: true, bookId });
  const currentBookId = useRef(bookId); currentBookId.current = bookId;
  const noteSaveOperation = useRef<object | null>(null);
  const bookmarkSaveOperation = useRef<object | null>(null);
  const ownsReaderUI = useCallback((owner: ReaderOwner) => owner.active && readerOwner.current === owner && owner.bookId === currentBookId.current, []);
  useEffect(() => {
    const owner = { active: true, bookId }; readerOwner.current = owner;
    noteSaveOperation.current = null; savingNoteRef.current = false;
    bookmarkSaveOperation.current = null; bookmarkSavingRef.current = false;
    setSavingNote(false); setNoteBody(''); setNoteSelection(null); setEditingAnnotation(null);
    setSelectedAnnotation(null); setSelection(null); setError(null); setNotice(null);
    currentTocHref.current = null; setContents([]); setContentsLoaded(false);
    latestProgress.current = null; openingProgress.current = null; lastSavedAt.current = 0; currentChapter.current = null;
    recoveryCitation.current = undefined;
    failedRetryLocations.current.clear();
    retryOpened.current = true;
    fallbackPosition.current = undefined;
    return () => { owner.active = false; };
  }, [bookId, setSelection]);

  useEffect(() => { void SecureStore.getItemAsync('shudeng.reader-highlight-color').then(color => {
    color ??= getLegacyHighlightColor();
    if (color === 'pink') color = 'rose';
    if (color && ['yellow', 'green', 'blue', 'rose'].includes(color)) preferredColor.current = color;
  }).catch(() => {}); }, []);

  useEffect(() => {
    if (loadedPreferencesBook.current === bookId) return;
    let active = true;
    setPreferencesLoaded(false);
    void loadReaderPreferences(bookId, { format: 'epub', theme: 'light' }).then(next => {
      if (active) setPreferences(next);
    }).catch(cause => {
      if (active) setError('阅读设置读取失败：' + message(cause));
    }).finally(() => { if (active) { loadedPreferencesBook.current = bookId; setPreferencesLoaded(true); } });
    return () => { active = false; };
    // EPUB defaults to light and keeps its saved theme independently of app appearance.
  }, [bookId]);

  useEffect(() => {
    const identity = bookId + ':' + readerReload;
    if (initializedReader.current !== identity) {
      initializedReader.current = identity;
      activeContentsRequest.current = null;
      setContentsBusy(false);
      setContentsOrigin(null);
      readyRef.current = false;
      setReaderReady(false);
      setReaderError(null);
      setContentsLoaded(false);
      updateBookmarkVisibility(false);
      for (const pending of bookmarkRequests.current.values()) { clearTimeout(pending.timeout); pending.reject(new Error('阅读器已关闭')); }
      bookmarkRequests.current.clear();
    }
    return () => {
      for (const pending of bookmarkRequests.current.values()) { clearTimeout(pending.timeout); pending.reject(new Error('阅读器已关闭')); }
      bookmarkRequests.current.clear();
      for (const [operationId, resolve] of navigationRequests.current) resolve({ operationId, status: 'failed', message: '阅读器已关闭' });
      navigationRequests.current.clear();
    };
  }, [bookId, readerReload, updateBookmarkVisibility]);

  const showNotice = useCallback((text: string, owner = readerOwner.current) => {
    if (!ownsReaderUI(owner) || owner.bookId !== bookId) return;
    setNotice(text);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => { if (ownsReaderUI(owner)) setNotice(null); }, 2400);
  }, [bookId, ownsReaderUI]);

  const refreshAnnotations = useCallback(async (owner = readerOwner.current) => {
    const version = ++annotationsVersion.current;
    const next = await loadBookAnnotations(bookId);
    if (ownsReaderUI(owner) && owner.bookId === bookId && annotationsVersion.current === version) {
      annotationsRef.current = next;
      setAnnotations(next);
      onAnnotationsChanged?.(next);
    }
    return annotationsRef.current;
  }, [bookId, onAnnotationsChanged, ownsReaderUI]);

  const refreshSavedAnnotations = useCallback(async (owner: ReaderOwner, title: string): Promise<readonly ShelfAnnotation[] | null> => {
    const refresh = async (): Promise<readonly ShelfAnnotation[] | null> => {
      if (!ownsReaderUI(owner)) return null;
      try { return await refreshAnnotations(owner); }
      catch (cause) {
        if (ownsReaderUI(owner)) Alert.alert(title, '显示更新失败：' + message(cause) + '。可以重试显示，无需再次保存。', [
          { text: '稍后', style: 'cancel' },
          { text: '重试显示', onPress: async () => { await refresh(); } },
        ]);
        return null;
      }
    };
    return refresh();
  }, [ownsReaderUI, refreshAnnotations]);

  useEffect(() => {
    ++annotationsVersion.current;
    annotationsRef.current = initialAnnotations ?? [];
    setAnnotations(annotationsRef.current);
  }, [bookId, initialAnnotations]);

  const replaceAnnotations = useCallback((update: AnnotationUpdate) => {
    const owner = readerOwner.current;
    if (!ownsReaderUI(owner) || owner.bookId !== bookId) return;
    ++annotationsVersion.current;
    const next = typeof update === 'function' ? update(annotationsRef.current) : update;
    annotationsRef.current = next;
    setAnnotations(next);
    onAnnotationsChanged?.(next);
  }, [bookId, onAnnotationsChanged, ownsReaderUI]);

  const saveProgress = useCallback((owner: ReaderOwner, progress: ReaderProgress | null) => {
    if (progressSaveTimer.current !== null) {
      clearTimeout(progressSaveTimer.current);
      progressSaveTimer.current = null;
    }
    if (!progress || fallbackPosition.current) return Promise.resolve(true);
    const pending = progressWrite.current;
    if (pending?.owner === owner && pending.progress === progress) return pending.write;
    lastSavedAt.current = Date.now();
    const write = (pending?.write ?? Promise.resolve()).then(async () => {
      try { await saveBookProgress(owner.bookId, progress); return true; }
      catch (cause) {
        if (ownsReaderUI(owner) && latestProgress.current === progress) setError('阅读位置尚未保存：' + message(cause));
        return false;
      }
    }).finally(() => { if (progressWrite.current?.write === write) progressWrite.current = null; });
    progressWrite.current = { owner, progress, write };
    return write;
  }, [ownsReaderUI]);

  const flushProgress = useCallback(async () => {
    const owner = readerOwner.current;
    if (owner.bookId !== bookId) return false;
    while (true) {
      const progress = latestProgress.current;
      const saved = await saveProgress(owner, progress);
      // A relocation during the save may still be waiting for its throttle timer.
      if (!ownsReaderUI(owner) || progress === latestProgress.current) return saved;
    }
  }, [bookId, ownsReaderUI, saveProgress]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => { if (state !== 'active') void flushProgress(); });
    return () => {
      subscription.remove();
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
      void flushProgress();
    };
  }, [flushProgress]);

  const persistProgress = useCallback((locator: StoredReaderLocator, percent: number, nextChapter: string | null) => {
    latestProgress.current = { locator, percent, chapter: nextChapter };
    if (fallbackPosition.current && locator.type === 'epub') {
      if (fallbackPosition.current === true) fallbackPosition.current = locator.cfi;
      if (fallbackPosition.current === locator.cfi) return;
      fallbackPosition.current = undefined;
    }
    const remaining = progressSaveIntervalMs - (Date.now() - lastSavedAt.current);
    if (remaining <= 0) {
      void saveProgress(readerOwner.current, latestProgress.current);
    } else if (progressSaveTimer.current === null) {
      // Save the final position even if there is no next relocation or close event.
      progressSaveTimer.current = setTimeout(() => { void saveProgress(readerOwner.current, latestProgress.current); }, remaining);
    }
  }, [saveProgress]);

  const bookmarkSeeds = useMemo(() => annotations.flatMap(annotation => {
    if (annotation.kind !== 'bookmark' || !annotation.locator) return [];
    const locator = readerLocatorFromStoredLocator(annotation.locator);
    return locator ? [{ id: annotation.id, locator }] : [];
  }), [annotations]);

  const captureBookmarkContext = useCallback((captureLocation = true): Promise<ReaderBookmarkContext> => {
    if (!readyRef.current || !readerRef.current) return Promise.reject(new Error('还没有可保存的阅读位置'));
    const requestId = ++bookmarkRequest.current;
    if (!captureLocation && bookmarkSeeds.length === 0) {
      updateBookmarkVisibility(false);
      return Promise.resolve({ requestId, locator: null, quote: '', visibleIds: [] });
    }
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { bookmarkRequests.current.delete(requestId); reject(new Error('当前阅读位置未能确认，请重试')); }, 3000);
      bookmarkRequests.current.set(requestId, { resolve, reject, timeout });
      readerRef.current?.captureBookmarkContext(bookmarkSeeds, requestId, captureLocation);
    });
  }, [bookmarkSeeds, updateBookmarkVisibility]);

  const saveHighlight = useCallback(async (locator: StoredReaderLocator, quote: string, color = preferredColor.current) => {
    const owner = readerOwner.current;
    if (!selectionActionsEnabled.current || !ownsReaderUI(owner) || owner.bookId !== bookId) return;
    const revision = selectionRevision.current;
    try {
      const saved = await saveReaderAnnotation(bookId, { kind: 'highlight', color, quote, format: 'EPUB', locator, chapter: annotationChapter(locator, currentChapter.current) });
      if (!ownsReaderUI(owner)) return;
      // The write is already durable; only selection and palette updates belong to its original interaction.
      const canOpenPalette = selectionActionsEnabled.current && selectionRevision.current === revision;
      if (canOpenPalette) setSelection(null);
      const paletteRevision = selectionRevision.current;
      if (canOpenPalette) readerRef.current?.clearSelection();
      showNotice('已保存高亮', owner);
      const next = await refreshSavedAnnotations(owner, '高亮已保存');
      if (canOpenPalette && selectionActionsEnabled.current && selectionRevision.current === paletteRevision && ownsReaderUI(owner)) {
        setSelectedAnnotation(next?.find(annotation => annotation.id === saved.annotationId) ?? null);
      }
    } catch (cause) { if (ownsReaderUI(owner)) setError('高亮保存失败：' + message(cause)); }
  }, [bookId, ownsReaderUI, refreshSavedAnnotations, setSelection, showNotice]);

  const onReaderEvent = useCallback((event: ReaderEvent) => {
    if (!ownsReaderUI(readerOwner.current) || readerOwner.current.bookId !== bookId) return;
    switch (event.type) {
      case 'navigated': {
        const pending = navigationRequests.current.get(event.receipt.operationId);
        if (!pending) break;
        if (event.receipt.status === 'arrived') recoveryCitation.current = undefined;
        const arrived = event.receipt.progress;
        const locator = arrived && storedLocatorFromReaderLocator(arrived.locator);
        if (event.receipt.status === 'arrived' && arrived && locator) {
          const percent = Math.min(1, Math.max(0, arrived.fraction));
          persistProgress(locator, percent, arrived.chapter ?? null);
          currentTocHref.current = arrived.locator.type === 'epub' ? arrived.locator.tocHref ?? null : null;
          currentChapter.current = arrived.chapter ?? null;
          void captureBookmarkContext(false).catch(() => {});
        }
        navigationRequests.current.delete(event.receipt.operationId);
        pending(event.receipt);
        break;
      }
      case 'bookmarkContext': {
        const pending = bookmarkRequests.current.get(event.context.requestId);
        if (!pending) break;
        clearTimeout(pending.timeout); bookmarkRequests.current.delete(event.context.requestId);
        if (event.context.requestId === bookmarkRequest.current) updateBookmarkVisibility(event.context.visibleIds.length > 0);
        pending.resolve(event.context);
        break;
      }
      case 'ready':
        readyRef.current = true;
        if (failedRetryLocations.current.size > 0 && currentRetry) {
          // Reopening at a fallback location must preserve the saved position until the reader moves.
          const locator = openingProgress.current?.locator;
          fallbackPosition.current = locator?.type === 'epub' ? locator.cfi || true : true;
        }
        retryOpened.current = true;
        failedRetryLocations.current.clear();
        setFixedLayout(event.fixedLayout === true);
        if (openingProgress.current) {
          latestProgress.current = openingProgress.current;
          openingProgress.current = null;
        }
        setReaderReady(true);
        setReaderError(null);
        readerRef.current?.requestContents();
        break;
      case 'restarting':
        recoveryCitation.current = event.citationLocation;
        readyRef.current = false;
        setReaderReady(false);
        setReaderError(null);
        setSelection(null);
        setContentsLoaded(false);
        updateBookmarkVisibility(false);
        for (const [operationId, resolve] of navigationRequests.current) resolve({ operationId, status: 'failed', message: '阅读器正在恢复' });
        navigationRequests.current.clear();
        break;
      case 'selection': {
        if (!selectionActionsEnabled.current) { setSelection(null); break; }
        const locator = storedLocatorFromReaderLocator(event.locator);
        setSelection(locator ? { quote: event.quote, locator, ...(event.rects ? { rects: event.rects } : {}) } : null);
        break;
      }
      case 'selectionCleared': setSelection(null); break;
      case 'progress': {
        const locator = storedLocatorFromReaderLocator(event.locator);
        if (!locator) break;
        const percent = Math.min(1, Math.max(0, event.percent));
        const label = event.locator?.type === 'epub' ? event.locator.chapter ?? null : null;
        currentTocHref.current = event.locator?.type === 'epub' ? event.locator.tocHref ?? null : null;
        currentChapter.current = label;
        if (readyRef.current) persistProgress(locator, percent, label);
        else openingProgress.current = { locator, percent, chapter: label };
        if (readyRef.current) void captureBookmarkContext(false).catch(() => {});
        break;
      }
      case 'annotationAdded': {
        if (!selectionActionsEnabled.current) break;
        const locator = storedLocatorFromReaderLocator(event.locator);
        if (locator) void saveHighlight(locator, event.quote);
        break;
      }
      case 'annotationSelected':
        selectionRevision.current++;
        setSelectedAnnotation(annotations.find(annotation => annotation.id === event.annotation.id) ?? null);
        break;
      case 'contents': setContents(event.items); setContentsLoaded(true); break;
      case 'searchResults':
        if (event.requestId !== searchRequest.current) break;
        setSearchResults(event.items);
        setSearchBusy(!event.done);
        setSearchError(event.error ?? null);
        break;
      case 'error':
        for (const [operationId, resolve] of navigationRequests.current) resolve({ operationId, status: 'failed', message: event.message });
        navigationRequests.current.clear();
        if (!readyRef.current) {
          if (!retryOpened.current && openingLocation) failedRetryLocations.current.add(openingLocation);
          setReaderError(event.message);
          openingProgress.current = null;
        }
        else setError('阅读器错误：' + event.message);
        break;
    }
  }, [annotations, bookId, captureBookmarkContext, currentRetry, openingLocation, ownsReaderUI, persistProgress, saveHighlight, setSelection, updateBookmarkVisibility]);

  const requestNavigation = useCallback((command: ReaderNavigationCommand): Promise<ReaderNavigationReceipt> => {
    if (!readyRef.current || !readerRef.current) return Promise.resolve({ operationId: command.operationId, status: 'failed', message: '阅读器尚未准备好' });
    if (navigationRequests.current.has(command.operationId)) return Promise.resolve({ operationId: command.operationId, status: 'failed', message: '重复的定位操作' });
    return new Promise(resolve => {
      const timeout = setTimeout(() => {
        navigationRequests.current.delete(command.operationId);
        resolve({ operationId: command.operationId, status: 'failed', message: '定位未能确认，请重试' });
      }, 30000);
      navigationRequests.current.set(command.operationId, receipt => { clearTimeout(timeout); resolve(receipt); });
      readerRef.current!.navigate(command);
    });
  }, []);

  const navigateReference = useCallback((command: { readonly operationId: string; readonly locator: StoredReaderLocator; readonly quote: string; readonly ordinal: number; readonly id: string; readonly citation: boolean }) =>
    requestNavigation({ operationId: command.operationId, locator: JSON.stringify(command.locator), citation: command.citation ? { quote: command.quote, ordinal: command.ordinal, id: command.id } : null }), [requestNavigation]);

  const navigateContents = useCallback(async (href?: string) => {
    const owner = readerOwner.current;
    const start = latestProgress.current?.locator;
    const target = href ?? (contentsOrigin && JSON.stringify(contentsOrigin));
    if (!target || activeContentsRequest.current || !ownsReaderUI(owner) || owner.bookId !== bookId) return;
    const operationId = 'contents:' + bookId + ':' + ++contentsRequest.current;
    activeContentsRequest.current = operationId;
    setContentsBusy(true);
    setError(null);
    try {
      const receipt = await requestNavigation({ operationId, locator: target, citation: null });
      if (!ownsReaderUI(owner) || activeContentsRequest.current !== operationId) return;
      const arrived = receipt.progress?.locator;
      if (receipt.status !== 'arrived' || arrived?.type !== 'epub' || !arrived.cfi) {
        setError(receipt.message ?? '原文位置未能确认，请重试');
      } else if (href === undefined || contentsOrigin?.cfi === arrived.cfi) {
        setContentsOrigin(null);
      } else if (start?.type === 'epub' && start.cfi && start.cfi !== arrived.cfi) {
        setContentsOrigin(previous => previous ?? start);
      }
    } finally {
      if (ownsReaderUI(owner) && activeContentsRequest.current === operationId) {
        activeContentsRequest.current = null;
        setContentsBusy(false);
      }
    }
  }, [bookId, contentsOrigin, ownsReaderUI, requestNavigation]);

  useEffect(() => {
    if (readerReady) void captureBookmarkContext(false).catch(() => {});
  }, [captureBookmarkContext, readerReady]);

  const saveBookmark = useCallback(async (mode: 'toggle' | 'add' = 'toggle'): Promise<boolean> => {
    const owner = readerOwner.current;
    if (bookmarkSavingRef.current || !ownsReaderUI(owner) || owner.bookId !== bookId) return false;
    const operation = {}; bookmarkSaveOperation.current = operation;
    bookmarkSavingRef.current = true;
    try {
      const context = await captureBookmarkContext();
      const locator = context.locator ? storedLocatorFromReaderLocator(context.locator) : null;
      if (!locator) throw new Error('当前没有可确认的原文位置，请返回正文后重试');
      const remove = mode === 'toggle' ? context.visibleIds : [];
      if (remove.length > 0) {
        await deleteReaderBookmarks(bookId, remove);
      } else {
        await saveReaderAnnotation(bookId, { kind: 'bookmark', quote: context.quote, format: 'EPUB', locator, chapter: annotationChapter(locator, currentChapter.current) });
      }
      showNotice(remove.length > 0 ? '已移除书签' : '已加入书签', owner);
      await refreshSavedAnnotations(owner, remove.length > 0 ? '书签已移除' : '书签已加入');
      return ownsReaderUI(owner);
    } catch (cause) { if (ownsReaderUI(owner)) setError('书签保存失败：' + message(cause)); return false; }
    finally { if (bookmarkSaveOperation.current === operation) { bookmarkSaveOperation.current = null; bookmarkSavingRef.current = false; } }
  }, [bookId, captureBookmarkContext, ownsReaderUI, refreshSavedAnnotations, showNotice]);

  const beginNoteSelection = useCallback((): boolean => {
    if (!selectionActionsEnabled.current || !selection) return false;
    const existing = annotations.find(annotation => annotation.kind !== 'bookmark' && sameEpubSelection(annotation.locator, selection.locator));
    if (existing?.kind === 'highlight') { showNotice('请先取消高亮，再添加笔记'); return false; }
    selectionRevision.current++;
    setNoteSelection(selection);
    setEditingAnnotation(existing?.kind === 'note' ? existing : null);
    setNoteBody(existing?.body ?? '');
    return true;
  }, [annotations, selection, showNotice]);

  const saveNote = useCallback(async (): Promise<boolean> => {
    const owner = readerOwner.current;
    if (!ownsReaderUI(owner) || owner.bookId !== bookId) return false;
    if (!selectionActionsEnabled.current && !editingAnnotation) return false;
    const capturedSelection = noteSelection ?? selection;
    if ((!capturedSelection && !editingAnnotation) || !noteBody.trim() || savingNoteRef.current) return false;
    savingNoteRef.current = true;
    const operation = {}; noteSaveOperation.current = operation;
    setSavingNote(true);
    try {
      if (editingAnnotation) await updateReaderAnnotation(editingAnnotation.id, { body: noteBody });
      else if (capturedSelection) await saveReaderAnnotation(bookId, { kind: 'note', body: noteBody, quote: capturedSelection.quote, format: 'EPUB', locator: capturedSelection.locator, chapter: annotationChapter(capturedSelection.locator, currentChapter.current) });
      if (!ownsReaderUI(owner)) return false;
      setNoteBody('');
      setSelection(null);
      setNoteSelection(null);
      setEditingAnnotation(null);
      readerRef.current?.clearSelection();
      showNotice('笔记已保存', owner);
      await refreshSavedAnnotations(owner, '笔记已保存');
      return ownsReaderUI(owner);
    } catch (cause) { if (ownsReaderUI(owner)) Alert.alert('保存失败', message(cause)); return false; }
    finally { if (noteSaveOperation.current === operation) { noteSaveOperation.current = null; savingNoteRef.current = false; if (ownsReaderUI(owner)) setSavingNote(false); } }
  }, [bookId, editingAnnotation, noteBody, noteSelection, ownsReaderUI, refreshSavedAnnotations, selection, setSelection, showNotice]);

  const removeAnnotation = useCallback(async (annotation: ShelfAnnotation) => {
    const owner = readerOwner.current;
    if (!ownsReaderUI(owner) || owner.bookId !== bookId) return false;
    try {
      await deleteReaderAnnotation(annotation.id);
      if (!ownsReaderUI(owner)) return false;
      setSelectedAnnotation(null);
      if (editingAnnotation?.id === annotation.id) setEditingAnnotation(null);
      showNotice('已删除标注', owner);
      await refreshSavedAnnotations(owner, '标注已删除');
      return ownsReaderUI(owner);
    } catch (cause) { if (ownsReaderUI(owner)) Alert.alert('删除失败', message(cause)); return false; }
  }, [bookId, editingAnnotation, ownsReaderUI, refreshSavedAnnotations, showNotice]);

  const changeHighlightColor = useCallback(async (annotation: ShelfAnnotation, color: string, keepOpen = false) => {
    const owner = readerOwner.current;
    if (!ownsReaderUI(owner) || owner.bookId !== bookId) return;
    try {
      await updateReaderAnnotation(annotation.id, { color });
      if (!ownsReaderUI(owner)) return;
      preferredColor.current = color;
      void SecureStore.setItemAsync('shudeng.reader-highlight-color', color).catch(() => {});
      if (!keepOpen) setSelectedAnnotation(null);
      const next = await refreshSavedAnnotations(owner, '高亮已更新');
      if (keepOpen && ownsReaderUI(owner)) setSelectedAnnotation(next?.find(item => item.id === annotation.id) ?? null);
    } catch (cause) { if (ownsReaderUI(owner)) Alert.alert('改色失败', message(cause)); }
  }, [bookId, ownsReaderUI, refreshSavedAnnotations]);

  const applyPreferences = useCallback(async (next: ReaderPreferences) => {
    const owner = readerOwner.current;
    if (!ownsReaderUI(owner) || owner.bookId !== bookId) return false;
    try { await saveReaderPreferences(bookId, next); if (!ownsReaderUI(owner)) return false; setPreferences(next); return true; }
    catch (cause) { if (ownsReaderUI(owner)) Alert.alert('设置尚未保存', message(cause)); return false; }
  }, [bookId, ownsReaderUI]);

  const search = useCallback((query: string) => {
    const requestId = ++searchRequest.current;
    setSearchResults([]); setSearchError(null); setSearchBusy(Boolean(query.trim()));
    readerRef.current?.search(query, requestId);
  }, []);

  const cancelSelection = useCallback(() => { readerRef.current?.clearSelection(); setSelection(null); }, [setSelection]);
  const setSelectionActionsEnabled = useCallback((enabled: boolean) => {
    selectionActionsEnabled.current = enabled;
    if (!enabled) { selectionRevision.current++; readerRef.current?.clearSelection(); setSelection(null); setNoteSelection(null); }
  }, [setSelection]);
  const highlightSelection = useCallback((color = preferredColor.current) => {
    if (selection && currentSelection.current === selection) void saveHighlight(selection.locator, selection.quote, color);
  }, [saveHighlight, selection]);
  const retryReader = useCallback(() => {
    const locator = latestProgress.current?.locator;
    const latestLocation = locator?.type === 'epub' && /^epubcfi\(.+\)$/.test(locator.cfi) ? locator.cfi : undefined;
    const location = [latestLocation, initialLocation].find(value => value && !failedRetryLocations.current.has(value));
    const citationLocation = recoveryCitation.current;
    readyRef.current = false;
    retryOpened.current = false;
    openingProgress.current = null;
    setReaderReady(false);
    setReaderError(null);
    setRetry(previous => ({
      bookId,
      attempt: previous?.bookId === bookId ? previous.attempt + 1 : 1,
      ...(location ? { location } : {}),
      ...(citationLocation ? { citationLocation } : {}),
    }));
  }, [bookId, initialLocation]);
  const getLatestLocator = useCallback(() => latestProgress.current?.locator ?? null, []);
  const seedAnnotations = useMemo<readonly ReaderAnnotationSeed[]>(() => annotations.flatMap(annotation => {
    const seed = annotationSeedFromShelfAnnotation(annotation, 'EPUB');
    return seed ? [seed] : [];
  }), [annotations]);

  return {
    readerRef, readerTheme: preferences.theme, preferences, preferencesLoaded, applyPreferences,
    annotations, replaceAnnotations, notice, error, setError, selection, readerReady, fixedLayout, readerError, readerReload,
    openingLocation, retryCitationLocation: currentRetry?.citationLocation,
    noteBody, setNoteBody, savingNote, saveBookmark, saveNote, beginNoteSelection, removeAnnotation, changeHighlightColor,
    highlightSelection, cancelSelection, setSelectionActionsEnabled, retryReader, getLatestLocator, seedAnnotations, onReaderEvent,
    selectedAnnotation, setSelectedAnnotation, editingAnnotation, setEditingAnnotation,
    noteSelection, setNoteSelection,
    contents, get currentTocHref() { return currentTocHref.current; }, contentsLoaded, searchResults, searchBusy, searchError, search, bookmarked, flushProgress, navigateReference,
    contentsBusy, canReturnFromContents: contentsOrigin !== null, navigateContents,
  };
}
function message(cause: unknown): string { return cause instanceof Error ? cause.message : String(cause); }
function annotationChapter(locator: StoredReaderLocator, fallback: string | null): string | null {
  return locator.type === 'epub' ? locator.chapter ?? fallback : null;
}
