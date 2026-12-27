import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import { openDatabase, type SQLiteDatabaseLike } from '../data/database';
import { ArticleRepository } from '../data/repositories/article-repository';
import { CatalogRepository } from '../data/repositories/catalog-repository';
import {
  DEFAULT_AUTO_SCROLL_SPEED_INDEX,
  DEFAULT_READER_FONT_SIZE,
  DEFAULT_READER_LINE_HEIGHT,
  DEFAULT_USER_PREFETCH_BATCH_SIZE,
  DEFAULT_WEBVIEW_DARK_MODE,
  SettingsRepository,
  type WebViewDarkModePreference,
} from '../data/repositories/settings-repository';
import {
  isSafeCssSelector,
  normalizeAdBlockDomain,
} from '../domain/adblock-rules';
import { isInterestKeywordLongEnough } from '../domain/curation';
import type { PrefetchCandidateOptions } from '../domain/purge-policy';
import type {
  Article,
  BookmarkFolder,
  CacheEntry,
  CustomAdBlockRule,
  CustomAdBlockRuleType,
  CustomFeed,
  InterestKeyword,
  NgWord,
  RemoteCatalog,
  ResolvedFeed,
  UserFeedOverride,
  UserPackSetting,
} from '../domain/types';
import { registerBackgroundTasks } from '../services/background-tasks';
import {
  createTimeoutFetcher,
  getRemoteConfig,
  syncAndCompileAdBlockRules,
  type AdBlockRulesCacheStore,
  type RemoteConfig,
} from '../services/remote-config';
import {
  createExpoFileStore,
  createExpoNetworkStateProvider,
  getArticlePrefetchDir,
  runWifiPrefetchAndPurge,
  type NetworkStateLike,
  type WifiPrefetchAndPurgeResult,
} from '../services/prefetch-service';
import {
  configureNotificationHandler,
  ensureNotificationPermissions,
  syncAllFeeds,
  type SyncAllFeedsResult,
} from '../services/sync-service';
import { perfLog, perfSpan, startJsStallMonitor } from '../utils/perf-logger';

export const FOREGROUND_SYNC_COOLDOWN_MS = 15 * 60 * 1000;

export interface AppRuntimeOverrides {
  db?: SQLiteDatabaseLike;
  catalogRepo?: CatalogRepository;
  articleRepo?: ArticleRepository;
  settingsRepo?: SettingsRepository;
  syncFn?: (signal?: AbortSignal) => Promise<SyncAllFeedsResult>;
  prefetchFn?: (
    options?: PrefetchCandidateOptions & { signal?: AbortSignal }
  ) => Promise<WifiPrefetchAndPurgeResult>;
  registerBackgroundFn?: () => Promise<void>;
  configureNotificationsFn?: () => Promise<void>;
  requestNotificationPermissionsFn?: () => Promise<boolean>;
  subscribeAppState?: (
    listener: (nextState: AppStateStatus) => void
  ) => () => void;
  remoteConfig?: RemoteConfig;
  fetcher?: typeof fetch;
  adBlockCacheStore?: AdBlockRulesCacheStore;
  getNetworkStateFn?: () => Promise<NetworkStateLike>;
  deleteCachePathFn?: (targetPath: string) => Promise<void>;
  now?: () => number;
}

interface ResolvedRuntime {
  catalogRepo: CatalogRepository;
  articleRepo: ArticleRepository;
  settingsRepo: SettingsRepository;
  syncFn: (signal?: AbortSignal) => Promise<SyncAllFeedsResult>;
  prefetchFn: (
    options?: PrefetchCandidateOptions & { signal?: AbortSignal }
  ) => Promise<WifiPrefetchAndPurgeResult>;
  registerBackgroundFn: () => Promise<void>;
  configureNotificationsFn: () => Promise<void>;
  requestNotificationPermissionsFn: () => Promise<boolean>;
  refreshCatalogFn: (signal?: AbortSignal) => Promise<void>;
  syncAdBlockRulesFn: () => Promise<void>;
  getNetworkStateFn: () => Promise<NetworkStateLike>;
  deleteCachePathFn: (targetPath: string) => Promise<void>;
  now: () => number;
}

export interface AppDataContextValue {
  isReady: boolean;
  initError: string | null;
  catalog: RemoteCatalog | null;
  resolvedFeeds: ResolvedFeed[];
  packSettings: UserPackSetting[];
  feedOverrides: UserFeedOverride[];
  customFeeds: CustomFeed[];
  customAdBlockRules: CustomAdBlockRule[];
  interestKeywords: InterestKeyword[];
  ngWords: NgWord[];
  bookmarkFolders: BookmarkFolder[];
  cacheEntries: CacheEntry[];
  networkState: NetworkStateLike | null;
  isSyncing: boolean;
  lastSyncResult: SyncAllFeedsResult | null;
  lastSyncError: string | null;
  isPrefetching: boolean;
  lastPrefetchResult: WifiPrefetchAndPurgeResult | null;
  lastPrefetchError: string | null;
  prefetchBatchSize: number;
  totalBlockedAds: number;
  readerFontSize: number;
  readerLineHeight: number;
  readerModeEnabled: boolean;
  autoScrollEnabled: boolean;
  autoScrollSpeedIndex: number;
  webViewDarkMode: WebViewDarkModePreference;
  contentNoticeAcknowledged: boolean;
  dataVersion: number;
  sessionReadIds: ReadonlySet<string>;
  sessionUnreadIds: ReadonlySet<string>;
  refreshSnapshot: () => Promise<void>;
  refreshNetworkState: () => Promise<void>;
  syncNow: () => Promise<SyncAllFeedsResult | null>;
  prefetchNow: (
    options?: PrefetchCandidateOptions
  ) => Promise<WifiPrefetchAndPurgeResult | null>;
  syncAndPrefetchNow: (
    options?: PrefetchCandidateOptions
  ) => Promise<WifiPrefetchAndPurgeResult | null>;
  cancelSyncAndPrefetch: () => void;
  setPrefetchBatchSize: (count: number) => Promise<void>;
  setReaderFontSize: (size: number) => Promise<void>;
  setReaderLineHeight: (lineHeight: number) => Promise<void>;
  setReaderModeEnabled: (enabled: boolean) => Promise<void>;
  setAutoScrollEnabled: (enabled: boolean) => Promise<void>;
  setAutoScrollSpeedIndex: (index: number) => Promise<void>;
  setWebViewDarkMode: (mode: WebViewDarkModePreference) => Promise<void>;
  acknowledgeContentNotice: () => Promise<void>;
  recordBlockedAds: (delta: number) => Promise<void>;
  clearPrefetchCache: () => Promise<void>;
  listArticlesByPackAndCategory: (
    packId: string,
    category?: string | readonly string[]
  ) => Promise<Article[]>;
  listArticlesByPacksAndCategory: (
    packIds: readonly string[],
    category?: string | readonly string[]
  ) => Promise<Article[]>;
  listPickupArticles: () => Promise<
    Array<{ article: Article; matchedKeywords: string[] }>
  >;
  listSavedArticles: () => Promise<Article[]>;
  getArticleById: (articleId: string) => Promise<Article | null>;
  getCacheEntry: (articleId: string) => Promise<CacheEntry | null>;
  recordArticleRead: (articleId: string, category: string) => Promise<void>;
  toggleArticleRead: (
    articleId: string,
    nextIsRead: boolean,
    category?: string
  ) => Promise<void>;
  markArticlesRead: (articleIds: readonly string[]) => Promise<void>;
  toggleSaved: (articleId: string) => Promise<void>;
  createBookmarkFolder: (name: string) => Promise<BookmarkFolder | null>;
  deleteBookmarkFolder: (folderId: string) => Promise<void>;
  setArticleBookmarkFolder: (
    articleId: string,
    folderId: string | null
  ) => Promise<void>;
  muteSite: (siteId: string, isCustom?: boolean) => Promise<void>;
  unmuteSite: (siteId: string, isCustom?: boolean) => Promise<void>;
  setPackEnabled: (packId: string, enabled: boolean) => Promise<void>;
  addInterestKeyword: (word: string) => Promise<boolean>;
  deleteInterestKeyword: (id: string) => Promise<void>;
  addNgWord: (word: string) => Promise<boolean>;
  deleteNgWord: (id: string) => Promise<void>;
  addCustomFeed: (input: {
    name: string;
    rssUrl: string;
    category?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  deleteCustomFeed: (siteId: string) => Promise<void>;
  addCustomAdBlockRule: (input: {
    ruleType: CustomAdBlockRuleType;
    pattern: string;
    siteHost?: string;
    sampleUrl?: string;
  }) => Promise<boolean>;
  deleteCustomAdBlockRule: (ruleId: string) => Promise<void>;
}

const AppDataContext = createContext<AppDataContextValue | null>(null);

function makeRuleId(prefix: string, word: string, nowMs: number): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < word.length; i += 1) {
    hash ^= word.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${prefix}-${nowMs}-${hash.toString(16)}`;
}

function makeCustomSiteId(rssUrl: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < rssUrl.length; i += 1) {
    hash ^= rssUrl.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `custom-${hash.toString(16).padStart(8, '0')}`;
}

async function buildRuntime(
  overrides?: AppRuntimeOverrides
): Promise<ResolvedRuntime> {
  const db =
    overrides?.catalogRepo && overrides?.articleRepo && overrides?.settingsRepo
      ? null
      : await openDatabase(overrides?.db);

  const catalogRepo =
    overrides?.catalogRepo ?? new CatalogRepository(db!);
  const articleRepo =
    overrides?.articleRepo ?? new ArticleRepository(db!);
  const settingsRepo =
    overrides?.settingsRepo ?? new SettingsRepository(db!);

  const now = overrides?.now ?? Date.now;
  const fetcher = overrides?.fetcher ?? fetch;
  const remoteConfig = overrides?.remoteConfig ?? getRemoteConfig();
  const networkProvider = createExpoNetworkStateProvider();

  return {
    catalogRepo,
    articleRepo,
    settingsRepo,
    syncFn:
      overrides?.syncFn ??
      ((signal?: AbortSignal) =>
        syncAllFeeds({ catalogRepo, articleRepo, settingsRepo, fetcher, now, signal })),
    prefetchFn:
      overrides?.prefetchFn ??
      (async (options?: PrefetchCandidateOptions & { signal?: AbortSignal }) => {
        const maxBatch = await settingsRepo.getPrefetchBatchSize();
        return runWifiPrefetchAndPurge({
          catalogRepo,
          articleRepo,
          settingsRepo,
          fetcher,
          now,
          maxBatch,
          preferredPackId: options?.preferredPackId,
          preferredCategory: options?.preferredCategory,
          preferredCategories: options?.preferredCategories,
          signal: options?.signal,
        });
      }),
    registerBackgroundFn:
      overrides?.registerBackgroundFn ?? (() => registerBackgroundTasks()),
    configureNotificationsFn:
      overrides?.configureNotificationsFn ??
      (() => configureNotificationHandler()),
    requestNotificationPermissionsFn:
      overrides?.requestNotificationPermissionsFn ??
      (() => ensureNotificationPermissions()),
    refreshCatalogFn: async (signal?: AbortSignal) => {
      if (!remoteConfig.catalogUrl || signal?.aborted) {
        return;
      }
      await catalogRepo
        .refreshFromRemote(
          remoteConfig.catalogUrl,
          createTimeoutFetcher(fetcher, undefined, signal)
        )
        .catch(() => {});
    },
    syncAdBlockRulesFn: async () => {
      const customRules = await settingsRepo
        .listCustomAdBlockRules()
        .catch(() => []);
      await syncAndCompileAdBlockRules({
        url: remoteConfig.adBlockRulesUrl,
        fetcher,
        cacheStore: overrides?.adBlockCacheStore,
        customRules,
      }).catch(() => {});
    },
    getNetworkStateFn:
      overrides?.getNetworkStateFn ??
      (() => networkProvider.getNetworkStateAsync()),
    deleteCachePathFn:
      overrides?.deleteCachePathFn ??
      (async (articleIdOrPath: string) => {
        const fileStore = await createExpoFileStore();
        const dir = articleIdOrPath.includes('/')
          ? articleIdOrPath
          : getArticlePrefetchDir(fileStore.cacheDirectory, articleIdOrPath);
        await fileStore.deletePath(dir);
      }),
    now,
  };
}

export function AppDataProvider({
  children,
  runtime: runtimeOverrides,
}: {
  children: React.ReactNode;
  runtime?: AppRuntimeOverrides;
}) {
  const runtimeRef = useRef<ResolvedRuntime | null>(null);
  const mountedRef = useRef(true);
  const syncInFlightRef = useRef<Promise<SyncAllFeedsResult | null> | null>(null);
  const prefetchInFlightRef = useRef<Promise<WifiPrefetchAndPurgeResult | null> | null>(null);
  const syncAbortRef = useRef<AbortController | null>(null);
  const prefetchAbortRef = useRef<AbortController | null>(null);
  const operationGenRef = useRef(0);
  const pendingResyncRef = useRef(false);
  const readSnapshotTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSyncAttemptAtRef = useRef<number>(0);
  const appStateRef = useRef<AppStateStatus>(
    (AppState?.currentState as AppStateStatus | undefined) ?? 'active'
  );

  const [isReady, setIsReady] = useState(false);
  const [initError, setInitError] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<RemoteCatalog | null>(null);
  const [resolvedFeeds, setResolvedFeeds] = useState<ResolvedFeed[]>([]);
  const [packSettings, setPackSettings] = useState<UserPackSetting[]>([]);
  const [feedOverrides, setFeedOverrides] = useState<UserFeedOverride[]>([]);
  const [customFeeds, setCustomFeeds] = useState<CustomFeed[]>([]);
  const [customAdBlockRules, setCustomAdBlockRules] = useState<
    CustomAdBlockRule[]
  >([]);
  const [interestKeywords, setInterestKeywords] = useState<InterestKeyword[]>(
    []
  );
  const [ngWords, setNgWords] = useState<NgWord[]>([]);
  const [bookmarkFolders, setBookmarkFolders] = useState<BookmarkFolder[]>([]);
  const [cacheEntries, setCacheEntries] = useState<CacheEntry[]>([]);
  const [networkState, setNetworkState] = useState<NetworkStateLike | null>(
    null
  );
  const [isSyncing, setIsSyncing] = useState(false);
  const [lastSyncResult, setLastSyncResult] =
    useState<SyncAllFeedsResult | null>(null);
  const [lastSyncError, setLastSyncError] = useState<string | null>(null);
  const [isPrefetching, setIsPrefetching] = useState(false);
  const [lastPrefetchResult, setLastPrefetchResult] =
    useState<WifiPrefetchAndPurgeResult | null>(null);
  const [lastPrefetchError, setLastPrefetchError] = useState<string | null>(
    null
  );
  const [prefetchBatchSize, setPrefetchBatchSizeState] = useState<number>(
    DEFAULT_USER_PREFETCH_BATCH_SIZE
  );
  const [totalBlockedAds, setTotalBlockedAds] = useState<number>(0);
  const [readerFontSize, setReaderFontSizeState] = useState<number>(
    DEFAULT_READER_FONT_SIZE
  );
  const [readerLineHeight, setReaderLineHeightState] = useState<number>(
    DEFAULT_READER_LINE_HEIGHT
  );
  const [readerModeEnabled, setReaderModeEnabledState] =
    useState<boolean>(false);
  const [autoScrollEnabled, setAutoScrollEnabledState] =
    useState<boolean>(false);
  const [autoScrollSpeedIndex, setAutoScrollSpeedIndexState] = useState<number>(
    DEFAULT_AUTO_SCROLL_SPEED_INDEX
  );
  const [webViewDarkMode, setWebViewDarkModeState] =
    useState<WebViewDarkModePreference>(DEFAULT_WEBVIEW_DARK_MODE);
  const [contentNoticeAcknowledged, setContentNoticeAcknowledgedState] =
    useState(true);
  const [dataVersion, setDataVersion] = useState(0);
  const [sessionReadIds, setSessionReadIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [sessionUnreadIds, setSessionUnreadIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );

  const loadSnapshot = useCallback(async (rt: ResolvedRuntime, reason = 'unknown') => {
    const done = perfSpan('loadSnapshot', reason);
    // Seed/load the effective catalog before concurrent repository reads so first-launch
    // initialization never races `getResolvedFeeds()` on an empty database.
    const effectiveCatalog = await rt.catalogRepo.getEffectiveCatalog();
    const [
      feeds,
      packs,
      overrides,
      custom,
      keywords,
      ngs,
      folders,
      caches,
      batchSize,
      blockedTotal,
      savedReaderFontSize,
      savedReaderLineHeight,
      savedReaderModeEnabled,
      savedAutoScrollEnabled,
      savedAutoScrollSpeedIndex,
      savedWebViewDarkMode,
      savedContentNoticeAcknowledged,
      savedCustomAdBlockRules,
    ] = await Promise.all([
      rt.catalogRepo.getResolvedFeeds(),
      rt.settingsRepo.listPackSettings(),
      rt.settingsRepo.listFeedOverrides(),
      rt.settingsRepo.listCustomFeeds(),
      rt.settingsRepo.listInterestKeywords(),
      rt.settingsRepo.listNgWords(),
      rt.articleRepo.listBookmarkFolders(),
      rt.articleRepo.listCacheEntries(),
      rt.settingsRepo.getPrefetchBatchSize(),
      rt.settingsRepo.getTotalBlockedAds(),
      rt.settingsRepo.getReaderFontSize(),
      rt.settingsRepo.getReaderLineHeight(),
      rt.settingsRepo.getReaderModeEnabled(),
      rt.settingsRepo.getAutoScrollEnabled(),
      rt.settingsRepo.getAutoScrollSpeedIndex(),
      rt.settingsRepo.getWebViewDarkMode(),
      rt.settingsRepo.getContentNoticeAcknowledged(),
      rt.settingsRepo.listCustomAdBlockRules(),
    ]);

    if (!mountedRef.current) {
      return;
    }

    setCatalog(effectiveCatalog);
    setResolvedFeeds(feeds);
    setPackSettings(packs);
    setFeedOverrides(overrides);
    setCustomFeeds(custom);
    setCustomAdBlockRules(savedCustomAdBlockRules);
    setInterestKeywords(keywords);
    setNgWords(ngs);
    setBookmarkFolders(folders);
    setCacheEntries(caches);
    setPrefetchBatchSizeState(batchSize);
    setTotalBlockedAds(blockedTotal);
    setReaderFontSizeState(savedReaderFontSize);
    setReaderLineHeightState(savedReaderLineHeight);
    setReaderModeEnabledState(savedReaderModeEnabled);
    setAutoScrollEnabledState(savedAutoScrollEnabled);
    setAutoScrollSpeedIndexState(savedAutoScrollSpeedIndex);
    setWebViewDarkModeState(savedWebViewDarkMode);
    setContentNoticeAcknowledgedState(savedContentNoticeAcknowledged);
    setDataVersion((v) => v + 1);
    done(`feeds=${feeds.length} caches=${caches.length}`);
  }, []);

  const refreshNetworkState = useCallback(async () => {
    const rt = runtimeRef.current;
    if (!rt) {
      return;
    }
    try {
      const state = await rt.getNetworkStateFn();
      if (mountedRef.current) {
        setNetworkState(state);
      }
    } catch {
      // Ignore transient network state errors
    }
  }, []);

  const refreshSnapshot = useCallback(async () => {
    const rt = runtimeRef.current;
    if (!rt) {
      return;
    }
    await loadSnapshot(rt);
  }, [loadSnapshot]);

  const syncNow = useCallback(async (): Promise<SyncAllFeedsResult | null> => {
    const rt = runtimeRef.current;
    if (!rt) {
      return null;
    }
    if (syncInFlightRef.current) {
      return syncInFlightRef.current;
    }

    lastSyncAttemptAtRef.current = rt.now();
    const myGen = operationGenRef.current;
    const controller = new AbortController();
    syncAbortRef.current = controller;

    const task = (async () => {
      if (mountedRef.current) {
        setIsSyncing(true);
      }
      try {
        const doneCatalog = perfSpan('syncNow.refreshCatalog');
        await rt.refreshCatalogFn(controller.signal);
        doneCatalog();
        if (operationGenRef.current !== myGen || controller.signal.aborted) {
          return null;
        }
        const doneSync = perfSpan('syncNow.syncFn');
        const result = await rt.syncFn(controller.signal);
        doneSync(`fetched=${result.fetchedFeeds} new=${result.newArticles}`);
        if (operationGenRef.current !== myGen || controller.signal.aborted) {
          return null;
        }
        await loadSnapshot(rt, 'syncNow');
        if (
          mountedRef.current &&
          operationGenRef.current === myGen &&
          !controller.signal.aborted
        ) {
          setLastSyncResult(result);
          if (result.fetchedFeeds === 0 && result.failedFeeds > 0) {
            setLastSyncError(
              'フィードを取得できませんでした。通信状態を確認して再度お試しください。'
            );
          } else if (result.failedFeeds > 0) {
            setLastSyncError(
              `${result.failedFeeds}件のフィードを取得できませんでした。`
            );
          } else {
            setLastSyncError(null);
          }
        }
        return result;
      } catch {
        if (mountedRef.current && operationGenRef.current === myGen) {
          setLastSyncError(
            '記事の更新に失敗しました。通信状態を確認して再度お試しください。'
          );
        }
        return null;
      } finally {
        if (syncAbortRef.current === controller) {
          syncAbortRef.current = null;
        }
        if (operationGenRef.current === myGen) {
          syncInFlightRef.current = null;
          if (mountedRef.current) {
            setIsSyncing(false);
          }
          if (pendingResyncRef.current && mountedRef.current) {
            pendingResyncRef.current = false;
            void syncNow();
          }
        }
      }
    })();

    syncInFlightRef.current = task;
    return task;
  }, [loadSnapshot]);

  const prefetchNow = useCallback(
    async (
      options?: PrefetchCandidateOptions
    ): Promise<WifiPrefetchAndPurgeResult | null> => {
      const rt = runtimeRef.current;
      if (!rt) {
        return null;
      }
      if (prefetchInFlightRef.current) {
        return prefetchInFlightRef.current;
      }

      const myGen = operationGenRef.current;
      const controller = new AbortController();
      prefetchAbortRef.current = controller;

      const task = (async () => {
        if (mountedRef.current) {
          setIsPrefetching(true);
        }
        try {
          const result = await rt.prefetchFn({
            ...options,
            signal: controller.signal,
          });
          if (operationGenRef.current !== myGen || controller.signal.aborted) {
            return null;
          }
          await loadSnapshot(rt);
          await refreshNetworkState();
          if (
            mountedRef.current &&
            operationGenRef.current === myGen &&
            !controller.signal.aborted
          ) {
            setLastPrefetchResult(result);
            setLastPrefetchError(null);
          }
          return result;
        } catch {
          if (mountedRef.current && operationGenRef.current === myGen) {
            setLastPrefetchError(
              'ダウンロードに失敗しました。Wi-Fi接続を確認して再度お試しください。'
            );
          }
          return null;
        } finally {
          if (prefetchAbortRef.current === controller) {
            prefetchAbortRef.current = null;
          }
          if (operationGenRef.current === myGen) {
            prefetchInFlightRef.current = null;
            if (mountedRef.current) {
              setIsPrefetching(false);
            }
          }
        }
      })();

      prefetchInFlightRef.current = task;
      return task;
    },
    [loadSnapshot, refreshNetworkState]
  );

  useEffect(() => {
    const stopStallMonitor = startJsStallMonitor();
    mountedRef.current = true;
    let cancelled = false;

    (async () => {
      try {
        if (mountedRef.current) {
          setInitError(null);
        }
        const rt = await buildRuntime(runtimeOverrides);
        if (cancelled || !mountedRef.current) {
          return;
        }
        runtimeRef.current = rt;

        // Immediately seed bundled default-packs.json & load local data first so UI renders immediately.
        await loadSnapshot(rt);
        await refreshNetworkState();
        if (cancelled || !mountedRef.current) {
          return;
        }
        setIsReady(true);

        // Configure foreground notifications, pre-compile ad-block rules, register OS background tasks,
        // and trigger non-blocking initial sync + prefetch (abortable as one generation).
        void rt.configureNotificationsFn().catch(() => {});
        void rt.syncAdBlockRulesFn().catch(() => {});
        rt.registerBackgroundFn().catch(() => {});
        const startupGen = operationGenRef.current;
        void (async () => {
          await syncNow();
          if (operationGenRef.current !== startupGen || cancelled || !mountedRef.current) {
            return;
          }
          await prefetchNow();
        })();
      } catch (err) {
        runtimeRef.current = null;
        if (!cancelled && mountedRef.current) {
          const message =
            err instanceof Error && err.message
              ? err.message
              : 'データベースの初期化に失敗しました';
          setInitError(message);
          setIsReady(true);
        }
      }
    })();

    return () => {
      stopStallMonitor();
      cancelled = true;
      mountedRef.current = false;
      if (readSnapshotTimerRef.current) {
        clearTimeout(readSnapshotTimerRef.current);
        readSnapshotTimerRef.current = null;
      }
    };
  }, [
    runtimeOverrides,
    loadSnapshot,
    refreshNetworkState,
    syncNow,
    prefetchNow,
  ]);

  useEffect(() => {
    const handleAppStateChange = (nextState: AppStateStatus) => {
      const prevState = appStateRef.current;
      appStateRef.current = nextState;

      const resumedToForeground =
        (prevState === 'background' || prevState === 'inactive') &&
        nextState === 'active';
      if (!resumedToForeground) {
        return;
      }

      void refreshNetworkState();

      const rt = runtimeRef.current;
      if (!rt) {
        return;
      }
      const elapsed = rt.now() - lastSyncAttemptAtRef.current;
      if (elapsed >= FOREGROUND_SYNC_COOLDOWN_MS) {
        const resumeGen = operationGenRef.current;
        void (async () => {
          await syncNow();
          if (operationGenRef.current !== resumeGen || !mountedRef.current) {
            return;
          }
          await prefetchNow();
        })();
      }
    };

    if (runtimeOverrides?.subscribeAppState) {
      return runtimeOverrides.subscribeAppState(handleAppStateChange);
    }

    const subscription = AppState?.addEventListener?.(
      'change',
      handleAppStateChange
    );
    return () => {
      subscription?.remove?.();
    };
  }, [runtimeOverrides, refreshNetworkState, syncNow, prefetchNow]);

  const listArticlesByPackAndCategory = useCallback(
    async (
      packId: string,
      category?: string | readonly string[]
    ): Promise<Article[]> => {
      const rt = runtimeRef.current;
      if (!rt) {
        return [];
      }
      return rt.articleRepo.listByPackAndCategory(packId, category);
    },
    []
  );

  const listArticlesByPacksAndCategory = useCallback(
    async (
      packIds: readonly string[],
      category?: string | readonly string[]
    ): Promise<Article[]> => {
      const rt = runtimeRef.current;
      if (!rt) {
        return [];
      }
      return rt.articleRepo.listByPacksAndCategory(packIds, category);
    },
    []
  );

  const listPickupArticles = useCallback(async () => {
    const rt = runtimeRef.current;
    if (!rt) {
      return [];
    }
    return rt.articleRepo.listPickup();
  }, []);

  const listSavedArticles = useCallback(async (): Promise<Article[]> => {
    const rt = runtimeRef.current;
    if (!rt) {
      return [];
    }
    return rt.articleRepo.listSaved();
  }, []);

  const getArticleById = useCallback(
    async (articleId: string): Promise<Article | null> => {
      const rt = runtimeRef.current;
      if (!rt) {
        return null;
      }
      return rt.articleRepo.getById(articleId);
    },
    []
  );

  const getCacheEntry = useCallback(
    async (articleId: string): Promise<CacheEntry | null> => {
      const rt = runtimeRef.current;
      if (!rt) {
        return null;
      }
      return rt.articleRepo.getCacheEntry(articleId);
    },
    []
  );

  const recordArticleRead = useCallback(
    async (articleId: string, category: string): Promise<void> => {
      const rt = runtimeRef.current;
      if (!rt) {
        return;
      }
      if (mountedRef.current) {
        setSessionReadIds((prev) => {
          if (prev.has(articleId)) {
            return prev;
          }
          const next = new Set(prev);
          next.add(articleId);
          return next;
        });
        setSessionUnreadIds((prev) => {
          if (!prev.has(articleId)) {
            return prev;
          }
          const next = new Set(prev);
          next.delete(articleId);
          return next;
        });
      }
      const doneRead = perfSpan('recordArticleRead', articleId);
      await rt.articleRepo.recordRead(articleId, category, rt.now());
      doneRead();
    },
    []
  );

  const toggleArticleRead = useCallback(
    async (
      articleId: string,
      nextIsRead: boolean,
      category?: string
    ): Promise<void> => {
      const rt = runtimeRef.current;
      if (!rt || !articleId) {
        return;
      }
      if (mountedRef.current) {
        if (nextIsRead) {
          setSessionReadIds((prev) => {
            if (prev.has(articleId)) return prev;
            const next = new Set(prev);
            next.add(articleId);
            return next;
          });
          setSessionUnreadIds((prev) => {
            if (!prev.has(articleId)) return prev;
            const next = new Set(prev);
            next.delete(articleId);
            return next;
          });
        } else {
          setSessionUnreadIds((prev) => {
            if (prev.has(articleId)) return prev;
            const next = new Set(prev);
            next.add(articleId);
            return next;
          });
          setSessionReadIds((prev) => {
            if (!prev.has(articleId)) return prev;
            const next = new Set(prev);
            next.delete(articleId);
            return next;
          });
        }
      }
      await rt.articleRepo.setArticleRead(
        articleId,
        nextIsRead,
        category,
        rt.now()
      );
    },
    []
  );

  const markArticlesRead = useCallback(
    async (articleIds: readonly string[]): Promise<void> => {
      const rt = runtimeRef.current;
      const uniqueIds = Array.from(new Set(articleIds.filter(Boolean)));
      if (!rt || uniqueIds.length === 0) {
        return;
      }
      if (mountedRef.current) {
        setSessionReadIds((prev) => {
          let changed = false;
          for (const id of uniqueIds) {
            if (!prev.has(id)) {
              changed = true;
              break;
            }
          }
          if (!changed) return prev;
          const next = new Set(prev);
          for (const id of uniqueIds) {
            next.add(id);
          }
          return next;
        });
        setSessionUnreadIds((prev) => {
          let changed = false;
          for (const id of uniqueIds) {
            if (prev.has(id)) {
              changed = true;
              break;
            }
          }
          if (!changed) return prev;
          const next = new Set(prev);
          for (const id of uniqueIds) {
            next.delete(id);
          }
          return next;
        });
      }
      await rt.articleRepo.markArticlesRead(uniqueIds, rt.now());
    },
    []
  );

  const toggleSaved = useCallback(
    async (articleId: string) => {
      const rt = runtimeRef.current;
      if (!rt) {
        return;
      }
      await rt.articleRepo.toggleSaved(articleId);
      await loadSnapshot(rt);
    },
    [loadSnapshot]
  );

  const createBookmarkFolder = useCallback(
    async (rawName: string): Promise<BookmarkFolder | null> => {
      const rt = runtimeRef.current;
      const name = rawName.trim();
      if (!rt || !name) {
        return null;
      }
      const existing = await rt.articleRepo.listBookmarkFolders();
      const duplicate = existing.find(
        (folder) => folder.name.toLowerCase() === name.toLowerCase()
      );
      if (duplicate) {
        return duplicate;
      }
      const folder: BookmarkFolder = {
        id: makeRuleId('folder', name, rt.now()),
        name,
        createdAt: rt.now(),
      };
      await rt.articleRepo.upsertBookmarkFolder(folder);
      await loadSnapshot(rt);
      return folder;
    },
    [loadSnapshot]
  );

  const deleteBookmarkFolder = useCallback(
    async (folderId: string): Promise<void> => {
      const rt = runtimeRef.current;
      if (!rt) {
        return;
      }
      await rt.articleRepo.deleteBookmarkFolder(folderId);
      await loadSnapshot(rt);
    },
    [loadSnapshot]
  );

  const setArticleBookmarkFolder = useCallback(
    async (articleId: string, folderId: string | null): Promise<void> => {
      const rt = runtimeRef.current;
      if (!rt) {
        return;
      }
      await rt.articleRepo.setBookmarkFolder(articleId, folderId);
      await loadSnapshot(rt);
    },
    [loadSnapshot]
  );

  const muteSite = useCallback(
    async (siteId: string, isCustom = false) => {
      const rt = runtimeRef.current;
      if (!rt) {
        return;
      }
      if (isCustom) {
        await rt.settingsRepo.setCustomFeedMuted(siteId, true);
      } else {
        await rt.settingsRepo.upsertFeedOverride({
          siteId,
          muted: true,
          updatedAt: rt.now(),
        });
      }
      await loadSnapshot(rt);
    },
    [loadSnapshot]
  );

  const unmuteSite = useCallback(
    async (siteId: string, isCustom = false) => {
      const rt = runtimeRef.current;
      if (!rt) {
        return;
      }
      if (isCustom) {
        await rt.settingsRepo.setCustomFeedMuted(siteId, false);
      } else {
        await rt.settingsRepo.upsertFeedOverride({
          siteId,
          muted: false,
          updatedAt: rt.now(),
        });
      }
      await loadSnapshot(rt);
    },
    [loadSnapshot]
  );

  const setPackEnabled = useCallback(
    async (packId: string, enabled: boolean) => {
      const rt = runtimeRef.current;
      if (!rt) {
        return;
      }
      await rt.settingsRepo.upsertPackSetting({
        packId,
        enabled,
        updatedAt: rt.now(),
      });
      await loadSnapshot(rt);
      if (enabled) {
        if (syncInFlightRef.current) {
          pendingResyncRef.current = true;
        } else {
          void syncNow();
        }
      }
    },
    [loadSnapshot, syncNow]
  );

  const addInterestKeyword = useCallback(
    async (word: string): Promise<boolean> => {
      const rt = runtimeRef.current;
      const trimmed = word.trim();
      if (!rt || !trimmed || !isInterestKeywordLongEnough(trimmed)) {
        return false;
      }
      const existing = await rt.settingsRepo.listInterestKeywords();
      if (
        existing.some(
          (item) => item.word.toLowerCase() === trimmed.toLowerCase()
        )
      ) {
        return false;
      }
      const nowMs = rt.now();
      await rt.settingsRepo.upsertInterestKeyword({
        id: makeRuleId('kw', trimmed, nowMs),
        word: trimmed,
        enabled: true,
        createdAt: nowMs,
      });
      await loadSnapshot(rt);
      await rt.requestNotificationPermissionsFn().catch(() => false);
      return true;
    },
    [loadSnapshot]
  );

  const deleteInterestKeyword = useCallback(
    async (id: string) => {
      const rt = runtimeRef.current;
      if (!rt) {
        return;
      }
      await rt.settingsRepo.deleteInterestKeyword(id);
      await loadSnapshot(rt);
    },
    [loadSnapshot]
  );

  const addNgWord = useCallback(
    async (word: string): Promise<boolean> => {
      const rt = runtimeRef.current;
      const trimmed = word.trim();
      if (!rt || !trimmed) {
        return false;
      }
      const existing = await rt.settingsRepo.listNgWords();
      if (
        existing.some(
          (item) => item.word.toLowerCase() === trimmed.toLowerCase()
        )
      ) {
        return false;
      }
      const nowMs = rt.now();
      await rt.settingsRepo.upsertNgWord({
        id: makeRuleId('ng', trimmed, nowMs),
        word: trimmed,
        enabled: true,
        createdAt: nowMs,
      });
      await loadSnapshot(rt);
      return true;
    },
    [loadSnapshot]
  );

  const deleteNgWord = useCallback(
    async (id: string) => {
      const rt = runtimeRef.current;
      if (!rt) {
        return;
      }
      await rt.settingsRepo.deleteNgWord(id);
      await loadSnapshot(rt);
    },
    [loadSnapshot]
  );

  const addCustomFeed = useCallback(
    async (input: {
      name: string;
      rssUrl: string;
      category?: string;
    }): Promise<{ ok: boolean; error?: string }> => {
      const rt = runtimeRef.current;
      if (!rt) {
        return { ok: false, error: '初期化中です' };
      }

      const rawUrl = input.rssUrl.trim();
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return {
            ok: false,
            error: 'http:// または https:// のURLを入力してください',
          };
        }
      } catch {
        return {
          ok: false,
          error: '有効なRSSフィードURLを入力してください',
        };
      }

      const normalizedUrl = parsed.toString();
      const siteName = input.name.trim() || parsed.hostname;
      const category = input.category?.trim() || 'マイRSS';

      await rt.settingsRepo.upsertCustomFeed({
        siteId: makeCustomSiteId(normalizedUrl),
        name: siteName,
        rssUrl: normalizedUrl,
        category,
        muted: false,
        createdAt: rt.now(),
      });
      await loadSnapshot(rt);
      if (syncInFlightRef.current) {
        pendingResyncRef.current = true;
      } else {
        void syncNow();
      }
      return { ok: true };
    },
    [loadSnapshot, syncNow]
  );

  const deleteCustomFeed = useCallback(
    async (siteId: string) => {
      const rt = runtimeRef.current;
      if (!rt) {
        return;
      }
      await rt.settingsRepo.deleteCustomFeed(siteId);
      await rt.articleRepo.deleteUnsavedArticlesBySite(siteId);
      await loadSnapshot(rt);
    },
    [loadSnapshot]
  );

  const addCustomAdBlockRule = useCallback(
    async (input: {
      ruleType: CustomAdBlockRuleType;
      pattern: string;
      siteHost?: string;
      sampleUrl?: string;
    }): Promise<boolean> => {
      const rt = runtimeRef.current;
      if (!rt) {
        return false;
      }
      const normalizedPattern =
        input.ruleType === 'domain'
          ? normalizeAdBlockDomain(input.pattern)
          : isSafeCssSelector(input.pattern)
            ? input.pattern.trim()
            : null;
      if (!normalizedPattern) {
        return false;
      }
      const normalizedHost = input.siteHost
        ? (normalizeAdBlockDomain(input.siteHost) ?? '')
        : '';
      const existing = await rt.settingsRepo.listCustomAdBlockRules();
      const duplicate = existing.some(
        (r) =>
          r.ruleType === input.ruleType &&
          r.pattern === normalizedPattern &&
          r.siteHost === normalizedHost
      );
      if (duplicate) {
        return false;
      }
      const nowMs = rt.now();
      const rule: CustomAdBlockRule = {
        id: makeRuleId(
          `adblock-${input.ruleType}`,
          `${normalizedHost}:${normalizedPattern}`,
          nowMs
        ),
        ruleType: input.ruleType,
        pattern: normalizedPattern,
        siteHost: normalizedHost,
        sampleUrl: (input.sampleUrl ?? '').trim(),
        createdAt: nowMs,
      };
      await rt.settingsRepo.upsertCustomAdBlockRule(rule);
      const updated = await rt.settingsRepo.listCustomAdBlockRules();
      if (mountedRef.current) {
        setCustomAdBlockRules(updated);
      }
      void rt.syncAdBlockRulesFn().catch(() => {});
      return true;
    },
    []
  );

  const deleteCustomAdBlockRule = useCallback(async (ruleId: string) => {
    const rt = runtimeRef.current;
    if (!rt) {
      return;
    }
    await rt.settingsRepo.deleteCustomAdBlockRule(ruleId);
    const updated = await rt.settingsRepo.listCustomAdBlockRules();
    if (mountedRef.current) {
      setCustomAdBlockRules(updated);
    }
    void rt.syncAdBlockRulesFn().catch(() => {});
  }, []);

  const cancelSyncAndPrefetch = useCallback(() => {
    operationGenRef.current += 1;
    pendingResyncRef.current = false;
    syncAbortRef.current?.abort();
    prefetchAbortRef.current?.abort();
    syncAbortRef.current = null;
    prefetchAbortRef.current = null;
    syncInFlightRef.current = null;
    prefetchInFlightRef.current = null;
    if (mountedRef.current) {
      setIsSyncing(false);
      setIsPrefetching(false);
    }
  }, []);

  const syncAndPrefetchNow = useCallback(
    async (
      options?: PrefetchCandidateOptions
    ): Promise<WifiPrefetchAndPurgeResult | null> => {
      const myGen = operationGenRef.current;
      await syncNow();
      if (operationGenRef.current !== myGen) {
        return null;
      }
      return prefetchNow(options);
    },
    [syncNow, prefetchNow]
  );

  const setPrefetchBatchSize = useCallback(
    async (count: number): Promise<void> => {
      const rt = runtimeRef.current;
      if (!rt) {
        return;
      }
      await rt.settingsRepo.setPrefetchBatchSize(count, rt.now());
      await loadSnapshot(rt);
    },
    [loadSnapshot]
  );

  const setReaderFontSize = useCallback(async (size: number): Promise<void> => {
    const rt = runtimeRef.current;
    if (!rt) {
      return;
    }
    const clamped = await rt.settingsRepo.setReaderFontSize(size, rt.now());
    if (mountedRef.current) {
      setReaderFontSizeState(clamped);
    }
  }, []);

  const setReaderLineHeight = useCallback(
    async (lineHeight: number): Promise<void> => {
      const rt = runtimeRef.current;
      if (!rt) {
        return;
      }
      const clamped = await rt.settingsRepo.setReaderLineHeight(
        lineHeight,
        rt.now()
      );
      if (mountedRef.current) {
        setReaderLineHeightState(clamped);
      }
    },
    []
  );

  const setReaderModeEnabled = useCallback(
    async (enabled: boolean): Promise<void> => {
      const rt = runtimeRef.current;
      if (!rt) {
        return;
      }
      const saved = await rt.settingsRepo.setReaderModeEnabled(
        enabled,
        rt.now()
      );
      if (mountedRef.current) {
        setReaderModeEnabledState(saved);
      }
    },
    []
  );

  const setAutoScrollEnabled = useCallback(
    async (enabled: boolean): Promise<void> => {
      const rt = runtimeRef.current;
      if (!rt) {
        return;
      }
      const saved = await rt.settingsRepo.setAutoScrollEnabled(
        enabled,
        rt.now()
      );
      if (mountedRef.current) {
        setAutoScrollEnabledState(saved);
      }
    },
    []
  );

  const setAutoScrollSpeedIndex = useCallback(
    async (index: number): Promise<void> => {
      const rt = runtimeRef.current;
      if (!rt) {
        return;
      }
      const clamped = await rt.settingsRepo.setAutoScrollSpeedIndex(
        index,
        rt.now()
      );
      if (mountedRef.current) {
        setAutoScrollSpeedIndexState(clamped);
      }
    },
    []
  );

  const setWebViewDarkMode = useCallback(
    async (mode: WebViewDarkModePreference): Promise<void> => {
      const rt = runtimeRef.current;
      if (!rt) {
        return;
      }
      const saved = await rt.settingsRepo.setWebViewDarkMode(mode, rt.now());
      if (mountedRef.current) {
        setWebViewDarkModeState(saved);
      }
    },
    []
  );

  const acknowledgeContentNotice = useCallback(async (): Promise<void> => {
    const rt = runtimeRef.current;
    if (!rt) {
      return;
    }
    await rt.settingsRepo.setContentNoticeAcknowledged(true, rt.now());
    if (mountedRef.current) {
      setContentNoticeAcknowledgedState(true);
    }
  }, []);

  const recordBlockedAds = useCallback(async (delta: number): Promise<void> => {
    const rt = runtimeRef.current;
    if (!rt || !Number.isFinite(delta) || delta <= 0) {
      return;
    }
    const nextTotal = await rt.settingsRepo.incrementTotalBlockedAds(
      delta,
      rt.now()
    );
    if (mountedRef.current) {
      setTotalBlockedAds(nextTotal);
    }
  }, []);

  const clearPrefetchCache = useCallback(async () => {
    const rt = runtimeRef.current;
    if (!rt) {
      return;
    }
    const entries = await rt.articleRepo.listCacheEntries();
    for (const entry of entries) {
      try {
        await rt.deleteCachePathFn(entry.articleId);
      } catch {
        // Continue purging DB metadata even if a local file was already gone.
      }
    }
    await rt.articleRepo.applyPurgePlan({
      deleteCacheArticleIds: entries.map((e) => e.articleId),
      deleteMetadataArticleIds: [],
    });
    await loadSnapshot(rt);
  }, [loadSnapshot]);

  const value = useMemo<AppDataContextValue>(
    () => ({
      isReady,
      initError,
      catalog,
      resolvedFeeds,
      packSettings,
      feedOverrides,
      customFeeds,
      customAdBlockRules,
      interestKeywords,
      ngWords,
      bookmarkFolders,
      cacheEntries,
      networkState,
      isSyncing,
      lastSyncResult,
      lastSyncError,
      isPrefetching,
      lastPrefetchResult,
      lastPrefetchError,
      prefetchBatchSize,
      totalBlockedAds,
      readerFontSize,
      readerLineHeight,
      readerModeEnabled,
      autoScrollEnabled,
      autoScrollSpeedIndex,
      webViewDarkMode,
      contentNoticeAcknowledged,
      dataVersion,
      sessionReadIds,
      sessionUnreadIds,
      refreshSnapshot,
      refreshNetworkState,
      syncNow,
      prefetchNow,
      syncAndPrefetchNow,
      cancelSyncAndPrefetch,
      setPrefetchBatchSize,
      setReaderFontSize,
      setReaderLineHeight,
      setReaderModeEnabled,
      setAutoScrollEnabled,
      setAutoScrollSpeedIndex,
      setWebViewDarkMode,
      acknowledgeContentNotice,
      recordBlockedAds,
      clearPrefetchCache,
      listArticlesByPackAndCategory,
      listArticlesByPacksAndCategory,
      listPickupArticles,
      listSavedArticles,
      getArticleById,
      getCacheEntry,
      recordArticleRead,
      toggleArticleRead,
      markArticlesRead,
      toggleSaved,
      createBookmarkFolder,
      deleteBookmarkFolder,
      setArticleBookmarkFolder,
      muteSite,
      unmuteSite,
      setPackEnabled,
      addInterestKeyword,
      deleteInterestKeyword,
      addNgWord,
      deleteNgWord,
      addCustomFeed,
      deleteCustomFeed,
      addCustomAdBlockRule,
      deleteCustomAdBlockRule,
    }),
    [
      isReady,
      initError,
      catalog,
      resolvedFeeds,
      packSettings,
      feedOverrides,
      customFeeds,
      customAdBlockRules,
      interestKeywords,
      ngWords,
      bookmarkFolders,
      cacheEntries,
      networkState,
      isSyncing,
      lastSyncResult,
      lastSyncError,
      isPrefetching,
      lastPrefetchResult,
      lastPrefetchError,
      prefetchBatchSize,
      totalBlockedAds,
      readerFontSize,
      readerLineHeight,
      readerModeEnabled,
      autoScrollEnabled,
      autoScrollSpeedIndex,
      webViewDarkMode,
      contentNoticeAcknowledged,
      dataVersion,
      sessionReadIds,
      sessionUnreadIds,
      refreshSnapshot,
      refreshNetworkState,
      syncNow,
      prefetchNow,
      syncAndPrefetchNow,
      cancelSyncAndPrefetch,
      setPrefetchBatchSize,
      setReaderFontSize,
      setReaderLineHeight,
      setReaderModeEnabled,
      setAutoScrollEnabled,
      setAutoScrollSpeedIndex,
      setWebViewDarkMode,
      acknowledgeContentNotice,
      recordBlockedAds,
      clearPrefetchCache,
      listArticlesByPackAndCategory,
      listArticlesByPacksAndCategory,
      listPickupArticles,
      listSavedArticles,
      getArticleById,
      getCacheEntry,
      recordArticleRead,
      toggleArticleRead,
      markArticlesRead,
      toggleSaved,
      createBookmarkFolder,
      deleteBookmarkFolder,
      setArticleBookmarkFolder,
      muteSite,
      unmuteSite,
      setPackEnabled,
      addInterestKeyword,
      deleteInterestKeyword,
      addNgWord,
      deleteNgWord,
      addCustomFeed,
      deleteCustomFeed,
      addCustomAdBlockRule,
      deleteCustomAdBlockRule,
    ]
  );

  return (
    <AppDataContext.Provider value={value}>{children}</AppDataContext.Provider>
  );
}

export function useAppData(): AppDataContextValue {
  const ctx = useContext(AppDataContext);
  if (!ctx) {
    throw new Error('useAppData must be used inside AppDataProvider');
  }
  return ctx;
}
