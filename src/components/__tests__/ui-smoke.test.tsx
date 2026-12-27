import React, { act } from 'react';
import { Alert } from 'react-native';
import { createRoot, type TestInstance } from 'test-renderer';
import { openDatabase, type SQLiteBindParams, type SQLiteBindValue, type SQLiteDatabaseLike } from '../../data/database';
import { ArticleRepository } from '../../data/repositories/article-repository';
import { CatalogRepository } from '../../data/repositories/catalog-repository';
import { SettingsRepository } from '../../data/repositories/settings-repository';
import type { Article } from '../../domain/types';
import HomeScreen from '../../../app/(tabs)/index';
import PickupScreen from '../../../app/(tabs)/pickup';
import BookmarksScreen from '../../../app/(tabs)/bookmarks';
import SourcesScreen from '../../../app/(tabs)/sources';
import {
  AppDataProvider,
  FOREGROUND_SYNC_COOLDOWN_MS,
  useAppData,
  type AppRuntimeOverrides,
} from '../../state/app-context';
import { ArticleRow } from '../ArticleRow';
import {
  clearArticleNavigationSequence,
  getArticleNavigationSequence,
} from '../../state/article-navigation-sequence';
import { PackSwitcher } from '../PackSwitcher';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mockPush = jest.fn();
const mockUseScrollToTop = jest.fn();

jest.mock('expo-router', () => ({
  useRouter: () => ({
    push: mockPush,
    back: jest.fn(),
  }),
  useScrollToTop: (...args: unknown[]) => mockUseScrollToTop(...args),
  Tabs: Object.assign(
    ({ children }: { children?: React.ReactNode }) => children ?? null,
    {
      Screen: ({
        options,
      }: {
        options?: { headerRight?: () => React.ReactNode };
      }) => options?.headerRight?.() ?? null,
    }
  ),
  Stack: Object.assign(
    ({ children }: { children?: React.ReactNode }) => children ?? null,
    { Screen: () => null }
  ),
  Link: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));

jest.mock('expo-symbols', () => ({
  SymbolView: () => null,
}));

jest.mock('expo-network', () => ({
  getNetworkStateAsync: jest.fn(async () => ({
    type: 'WIFI',
    isConnected: true,
    isInternetReachable: true,
  })),
}));

interface NodeSqliteStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowId?: number | bigint; lastInsertRowid: number | bigint };
  all(...params: unknown[]): Array<Record<string, unknown>>;
  get(...params: unknown[]): Record<string, unknown> | undefined;
}

interface NodeSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStatement;
  close(): void;
}

declare function require(id: string): unknown;
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (path: string) => NodeSqliteDatabase;
};

function toNodeBindValue(value: SQLiteBindValue): string | number | bigint | Uint8Array | null {
  if (typeof value === 'boolean') {
    return value ? 1 : 0;
  }
  return value;
}

function normalizeParams(
  paramsOrFirst?: SQLiteBindParams | SQLiteBindValue,
  rest: SQLiteBindValue[] = []
): Array<string | number | bigint | Uint8Array | null> {
  if (paramsOrFirst === undefined) {
    return [];
  }
  if (Array.isArray(paramsOrFirst)) {
    return paramsOrFirst.map(toNodeBindValue);
  }
  if (
    typeof paramsOrFirst === 'object' &&
    paramsOrFirst !== null &&
    !(paramsOrFirst instanceof Uint8Array)
  ) {
    return [];
  }
  return [paramsOrFirst, ...rest].map(toNodeBindValue);
}

function createInMemoryDb(): { db: SQLiteDatabaseLike; close: () => void } {
  const raw = new DatabaseSync(':memory:');
  let txDepth = 0;

  const db: SQLiteDatabaseLike = {
    async execAsync(source: string) {
      raw.exec(source);
    },
    async runAsync(source: string, paramsOrFirst?: SQLiteBindParams | SQLiteBindValue, ...rest: SQLiteBindValue[]) {
      const stmt = raw.prepare(source);
      const positional = normalizeParams(paramsOrFirst, rest);
      const result = stmt.run(...positional);
      return {
        changes: Number(result.changes),
        lastInsertRowId: Number(result.lastInsertRowid),
      };
    },
    async getAllAsync<T>(source: string, paramsOrFirst?: SQLiteBindParams | SQLiteBindValue, ...rest: SQLiteBindValue[]) {
      const stmt = raw.prepare(source);
      const positional = normalizeParams(paramsOrFirst, rest);
      return stmt.all(...positional) as T[];
    },
    async getFirstAsync<T>(source: string, paramsOrFirst?: SQLiteBindParams | SQLiteBindValue, ...rest: SQLiteBindValue[]) {
      const stmt = raw.prepare(source);
      const positional = normalizeParams(paramsOrFirst, rest);
      const row = stmt.get(...positional);
      return (row ?? null) as T | null;
    },
    async withTransactionAsync(task: () => Promise<void>) {
      if (txDepth > 0) {
        await task();
        return;
      }
      txDepth += 1;
      raw.exec('BEGIN');
      try {
        await task();
        raw.exec('COMMIT');
      } catch (err) {
        raw.exec('ROLLBACK');
        throw err;
      } finally {
        txDepth -= 1;
      }
    },
  };

  return { db, close: () => raw.close() };
}

function extractAllText(node: TestInstance): string {
  const parts: string[] = [];
  const visit = (current: TestInstance | string) => {
    if (typeof current === 'string') {
      parts.push(current);
      return;
    }
    for (const child of current.children) {
      visit(child);
    }
  };
  visit(node);
  return parts.join(' ');
}

function findByTestId(root: TestInstance, testID: string): TestInstance {
  const matches = root.queryAll((inst) => inst.props?.testID === testID);
  if (matches.length === 0) {
    throw new Error(`Could not find element with testID="${testID}"`);
  }
  return matches[0];
}

function queryByTestId(root: TestInstance, testID: string): TestInstance | null {
  const matches = root.queryAll((inst) => inst.props?.testID === testID);
  return matches[0] ?? null;
}

function pressNode(node: TestInstance) {
  if (typeof node.props?.onPress === 'function') {
    node.props.onPress();
    return;
  }
  let fiber = node.unstable_fiber;
  while (fiber) {
    if (typeof fiber.memoizedProps?.onPress === 'function') {
      fiber.memoizedProps.onPress();
      return;
    }
    fiber = fiber.return;
  }
  throw new Error(`Element testID="${node.props?.testID}" has no onPress handler`);
}

function toggleSwitchNode(node: TestInstance, value: boolean) {
  if (typeof node.props?.onValueChange === 'function') {
    node.props.onValueChange(value);
    return;
  }
  let fiber = node.unstable_fiber;
  while (fiber) {
    if (typeof fiber.memoizedProps?.onValueChange === 'function') {
      fiber.memoizedProps.onValueChange(value);
      return;
    }
    fiber = fiber.return;
  }
  throw new Error(`Element testID="${node.props?.testID}" has no onValueChange handler`);
}

async function flushEffects() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

function makeSampleArticle(overrides: Partial<Article> = {}): Article {
  const now = 1_700_000_000_000;
  const id = overrides.id ?? 'art-1';
  return {
    id,
    packId: 'matome-5ch',
    siteId: 'it-sokuhou',
    siteName: 'IT速報',
    category: 'IT・ガジェット',
    title: 'TypeScript 6.0の新機能まとめ',
    url: `https://example.com/${id}`,
    summary: '型チェックがさらに高速化',
    tags: ['TypeScript'],
    publishedAt: now - 10 * 60 * 1000,
    fetchedAt: now,
    isSaved: false,
    isRead: false,
    isPrefetched: false,
    ...overrides,
  };
}

describe('MusubiReader UI smoke tests', () => {
  beforeEach(() => {
    mockPush.mockClear();
    act(() => {
      clearArticleNavigationSequence();
    });
  });

  test('ArticleRow renders title, site name, relative time, optional prefetched badge, and safe action menu', async () => {
    const now = 1_700_000_000_000;
    const onPress = jest.fn();
    const onToggleSave = jest.fn();
    const onMuteSite = jest.fn();

    const root = createRoot();
    await act(async () => {
      root.render(
        <ArticleRow
          article={makeSampleArticle({ isPrefetched: false })}
          onPress={onPress}
          onToggleSave={onToggleSave}
          onMuteSite={onMuteSite}
          nowMs={now}
        />
      );
    });

    const textWithoutPrefetch = extractAllText(root.container);
    expect(textWithoutPrefetch).toContain('TypeScript 6.0の新機能まとめ');
    expect(textWithoutPrefetch).toContain('IT速報');
    expect(textWithoutPrefetch).toContain('10分前');
    expect(textWithoutPrefetch).not.toContain('ダウンロード済み');

    // Re-render with isPrefetched: true
    await act(async () => {
      root.render(
        <ArticleRow
          article={makeSampleArticle({ isPrefetched: true })}
          onPress={onPress}
          onToggleSave={onToggleSave}
          onMuteSite={onMuteSite}
          nowMs={now}
        />
      );
    });

    const textWithPrefetch = extractAllText(root.container);
    expect(textWithPrefetch).toContain('ダウンロード済み');

    // One-tap bookmark toggle button works directly without opening menu
    const quickBookmarkBtn = findByTestId(
      root.container,
      'article-bookmark-button-art-1'
    );
    expect(extractAllText(quickBookmarkBtn)).toContain('ブックマーク');
    await act(async () => {
      pressNode(quickBookmarkBtn);
    });
    expect(onToggleSave).toHaveBeenCalledTimes(1);

    // Open explicit labeled action menu (no mystery icons)
    const menuBtn = findByTestId(root.container, 'article-menu-button-art-1');
    expect(extractAllText(menuBtn)).toContain('メニュー');
    await act(async () => {
      pressNode(menuBtn);
    });

    const saveBtn = findByTestId(root.container, 'article-action-save-art-1');
    const muteBtn = findByTestId(root.container, 'article-action-mute-art-1');
    expect(extractAllText(saveBtn)).toContain('ブックマーク');
    expect(extractAllText(muteBtn)).toContain('このサイトを非表示');

    await act(async () => {
      pressNode(saveBtn);
    });
    expect(onToggleSave).toHaveBeenCalledTimes(2);

    await act(async () => {
      pressNode(menuBtn);
    });
    await act(async () => {
      pressNode(findByTestId(root.container, 'article-action-mute-art-1'));
    });
    expect(onMuteSite).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
  });

  test('PackSwitcher emits switch on unselected pack and opens categories on selected pack re-tap', async () => {
    const onSelectPack = jest.fn();
    const onOpenCategories = jest.fn();
    const root = createRoot();

    await act(async () => {
      root.render(
        <PackSwitcher
          packs={[
            { packId: 'matome-5ch', name: '5chまとめ', hasCategories: true },
            { packId: 'musubi-official', name: 'Musubi公式', hasCategories: false },
            { packId: 'tech-jp', name: 'Tech', hasCategories: true },
            { packId: 'my-rss', name: 'マイRSS', hasCategories: false },
          ]}
          selectedPackId="matome-5ch"
          selectedCategoryBadge={{ selected: 2, total: 5 }}
          onSelectPack={onSelectPack}
          onOpenCategories={onOpenCategories}
        />
      );
    });

    // 選択中パック（カテゴリ複数あり）は件数バッジ＋▾表示＆再タップでカテゴリ展開
    expect(
      extractAllText(findByTestId(root.container, 'pack-tab-matome-5ch'))
    ).toContain('5chまとめ (2/5)');
    expect(
      findByTestId(root.container, 'pack-tab-chevron-matome-5ch')
    ).toBeDefined();
    expect(
      queryByTestId(root.container, 'pack-tab-chevron-musubi-official')
    ).toBeNull();

    await act(async () => {
      pressNode(findByTestId(root.container, 'pack-tab-matome-5ch'));
      pressNode(findByTestId(root.container, 'pack-tab-tech-jp'));
    });

    expect(onOpenCategories).toHaveBeenCalledWith('matome-5ch');
    expect(onSelectPack).toHaveBeenCalledWith('tech-jp');

    await act(async () => {
      root.unmount();
    });
  });

  test('HomeScreen loads bundled matome-5ch pack immediately and updates categories & articles when switching packs', async () => {
    const { db, close } = createInMemoryDb();
    await openDatabase(db);
    const catalogRepo = new CatalogRepository(db);
    const articleRepo = new ArticleRepository(db);
    const settingsRepo = new SettingsRepository(db);

    // Enable tech-jp pack as well so Home shows both 5chまとめ and Tech
    await settingsRepo.upsertPackSetting({
      packId: 'tech-jp',
      enabled: true,
      updatedAt: Date.now(),
    });

    await articleRepo.upsertArticles([
      makeSampleArticle({
        id: 'art-5ch-1',
        packId: 'matome-5ch',
        siteId: 'it-sokuhou',
        siteName: 'IT速報',
        category: 'IT・ガジェット',
        title: '5chまとめの最新ガジェット記事',
      }),
      makeSampleArticle({
        id: 'art-5ch-2',
        packId: 'matome-5ch',
        siteId: 'alfalfa',
        siteName: 'アルファルファモザイク',
        category: 'ニュース・雑談',
        title: 'ニュース雑談スレッドまとめ',
      }),
      makeSampleArticle({
        id: 'art-tech-1',
        packId: 'tech-jp',
        siteId: 'zenn-trend',
        siteName: 'Zenn トレンド',
        category: '開発・技術',
        title: 'ZennのExpo Router解説記事',
      }),
    ]);

    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo,
      articleRepo,
      settingsRepo,
      syncFn: async () => ({
        fetchedFeeds: 0,
        failedFeeds: 0,
        newArticles: 0,
        newKeywordMatches: [],
      }),
      prefetchFn: async () => ({
        skippedNotWifi: false,
        prefetchedCount: 0,
        purgedCacheCount: 0,
        purgedMetadataCount: 0,
      }),
      registerBackgroundFn: async () => {},
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <HomeScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();

    // Initially displays matome-5ch pack & both matome articles (no permanent CategoryBar)
    let text = extractAllText(root.container);
    expect(text).toContain('5chまとめ');
    expect(text).toContain('5chまとめの最新ガジェット記事');
    expect(text).toContain('ニュース雑談スレッドまとめ');
    expect(text).not.toContain('ZennのExpo Router解説記事');
    expect(queryByTestId(root.container, 'home-active-filter-summary')).toBeNull();

    // Re-tap selected pack -> opens multi-category picker sheet -> filter by IT・ガジェット only
    await act(async () => {
      pressNode(findByTestId(root.container, 'pack-tab-matome-5ch'));
    });
    expect(findByTestId(root.container, 'home-category-sheet')).toBeDefined();
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-category-clear-all'));
    });
    // 0件選択時は適用ボタンが無効（押してもシートが閉じない）
    expect(
      findByTestId(root.container, 'home-category-apply').props
        .accessibilityState
    ).toEqual({ disabled: true });
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-category-apply'));
    });
    expect(findByTestId(root.container, 'home-category-sheet')).toBeDefined();
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-category-option-IT・ガジェット'));
    });
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-category-apply'));
    });
    await flushEffects();
    text = extractAllText(root.container);
    expect(text).toContain('5chまとめの最新ガジェット記事');
    expect(text).not.toContain('ニュース雑談スレッドまとめ');
    expect(
      extractAllText(findByTestId(root.container, 'pack-tab-matome-5ch'))
    ).toContain('5chまとめ (1/5)');
    expect(
      extractAllText(findByTestId(root.container, 'home-active-filter-summary'))
    ).toContain('カテゴリ: IT・ガジェット');

    // Mute site via safe action menu removes its article immediately
    await act(async () => {
      pressNode(findByTestId(root.container, 'article-menu-button-art-5ch-1'));
    });
    await act(async () => {
      pressNode(findByTestId(root.container, 'article-action-mute-art-5ch-1'));
    });
    await flushEffects();
    expect(extractAllText(root.container)).not.toContain(
      '5chまとめの最新ガジェット記事'
    );

    // Switch to all-packs view ("すべて") -> resets category filter & combines enabled packs chronologically
    await act(async () => {
      pressNode(findByTestId(root.container, 'pack-tab-__ALL__'));
    });
    await flushEffects();
    text = extractAllText(root.container);
    expect(text).toContain('ニュース雑談スレッドまとめ');
    expect(text).toContain('ZennのExpo Router解説記事');
    expect(queryByTestId(root.container, 'home-active-filter-summary')).toBeNull();

    // Switch to tech-jp pack
    await act(async () => {
      pressNode(findByTestId(root.container, 'pack-tab-tech-jp'));
    });
    await flushEffects();

    text = extractAllText(root.container);
    expect(text).toContain('ZennのExpo Router解説記事');
    expect(text).not.toContain('5chまとめの最新ガジェット記事');

    // Tapping article rapidly 3 times only pushes once (prevents duplicate WebView stack)
    await act(async () => {
      pressNode(findByTestId(root.container, 'article-row-art-tech-1'));
      pressNode(findByTestId(root.container, 'article-row-art-tech-1'));
      pressNode(findByTestId(root.container, 'article-row-art-tech-1'));
    });
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenCalledWith('/article/art-tech-1');
    expect(getArticleNavigationSequence()).toEqual(['art-tech-1']);

    await act(async () => {
      root.unmount();
    });
    close();
  });

  test('PickupScreen toggles between キーワード一致 and 保存済み and supports adding keywords', async () => {
    const { db, close } = createInMemoryDb();
    await openDatabase(db);
    const catalogRepo = new CatalogRepository(db);
    const articleRepo = new ArticleRepository(db);
    const settingsRepo = new SettingsRepository(db);

    await settingsRepo.upsertInterestKeyword({
      id: 'kw-1',
      word: 'TypeScript',
      enabled: true,
      createdAt: 1000,
    });

    await articleRepo.upsertArticles([
      makeSampleArticle({
        id: 'art-match',
        title: 'TypeScript入門ガイド',
        isSaved: false,
      }),
      makeSampleArticle({
        id: 'art-saved',
        title: '後で読む保存記事タイトル',
        tags: [],
        summary: 'キーワードとは無関係な記事',
        isSaved: true,
      }),
    ]);

    const configureNotificationsFn = jest.fn(async () => {});
    const requestNotificationPermissionsFn = jest.fn(async () => true);

    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo,
      articleRepo,
      settingsRepo,
      syncFn: async () => ({
        fetchedFeeds: 0,
        failedFeeds: 0,
        newArticles: 0,
        newKeywordMatches: [],
      }),
      prefetchFn: async () => ({
        skippedNotWifi: false,
        prefetchedCount: 0,
        purgedCacheCount: 0,
        purgedMetadataCount: 0,
      }),
      registerBackgroundFn: async () => {},
      configureNotificationsFn,
      requestNotificationPermissionsFn,
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <PickupScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();
    expect(configureNotificationsFn).toHaveBeenCalledTimes(1);
    expect(requestNotificationPermissionsFn).not.toHaveBeenCalled();

    // Pickup focuses on keyword-matched curation across packs
    let text = extractAllText(root.container);
    expect(text).toContain('TypeScript入門ガイド');
    expect(text).not.toContain('後で読む保存記事タイトル');

    // Adding a keyword updates chips and requests notification permission once
    const input = findByTestId(root.container, 'pickup-keyword-input');
    await act(async () => {
      input.props.onChangeText('Expo');
    });
    await act(async () => {
      pressNode(findByTestId(root.container, 'pickup-keyword-add'));
    });
    await flushEffects();
    expect(extractAllText(root.container)).toContain('Expo');
    expect(requestNotificationPermissionsFn).toHaveBeenCalledTimes(1);

    // Duplicate keyword submission should not re-trigger notification permission prompt
    await act(async () => {
      input.props.onChangeText('Expo');
    });
    await act(async () => {
      pressNode(findByTestId(root.container, 'pickup-keyword-add'));
    });
    await flushEffects();
    expect(requestNotificationPermissionsFn).toHaveBeenCalledTimes(1);

    // Delete existing keyword kw-1
    await act(async () => {
      pressNode(findByTestId(root.container, 'pickup-keyword-delete-kw-1'));
    });
    await flushEffects();
    expect(extractAllText(root.container)).not.toContain('TypeScript入門ガイド');

    await act(async () => {
      root.unmount();
    });
    close();
  });

  test('SourcesScreen toggles packs, adds custom RSS, unmutes sites, and clears prefetch cache', async () => {
    const { db, close } = createInMemoryDb();
    await openDatabase(db);
    const catalogRepo = new CatalogRepository(db);
    const articleRepo = new ArticleRepository(db);
    const settingsRepo = new SettingsRepository(db);

    await settingsRepo.upsertFeedOverride({
      siteId: 'alfalfa',
      muted: true,
      updatedAt: 1000,
    });
    await articleRepo.upsertArticles([makeSampleArticle({ id: 'art-cached' })]);
    await articleRepo.upsertCacheEntry({
      articleId: 'art-cached',
      localPath: '/cache/musubi-prefetch/art-cached/index.html',
      sizeBytes: 2048,
      cachedAt: 1000,
      lastAccessedAt: 1000,
    });

    const deletedPaths: string[] = [];
    const syncFn = jest.fn(async () => ({
      fetchedFeeds: 0,
      failedFeeds: 0,
      newArticles: 0,
      newKeywordMatches: [],
    }));
    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo,
      articleRepo,
      settingsRepo,
      syncFn,
      prefetchFn: async () => ({
        skippedNotWifi: false,
        prefetchedCount: 0,
        purgedCacheCount: 0,
        purgedMetadataCount: 0,
      }),
      registerBackgroundFn: async () => {},
      deleteCachePathFn: async (path: string) => {
        deletedPaths.push(path);
      },
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <SourcesScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();

    const text = extractAllText(root.container);
    expect(text).toContain('5chまとめ');
    expect(text).toContain('Tech');
    expect(text).toContain('アルファルファモザイク');

    // Toggle Tech pack ON triggers syncFn; toggling OFF does not
    const syncCallsBeforeEnable = syncFn.mock.calls.length;
    await act(async () => {
      toggleSwitchNode(findByTestId(root.container, 'pack-toggle-tech-jp'), true);
    });
    await flushEffects();
    const techSetting = await settingsRepo.getPackSetting('tech-jp');
    expect(techSetting?.enabled).toBe(true);
    expect(syncFn.mock.calls.length).toBe(syncCallsBeforeEnable + 1);

    await act(async () => {
      toggleSwitchNode(findByTestId(root.container, 'pack-toggle-tech-jp'), false);
    });
    await flushEffects();
    expect(syncFn.mock.calls.length).toBe(syncCallsBeforeEnable + 1);

    // Invalid RSS URL shows validation error and does not persist
    await act(async () => {
      findByTestId(root.container, 'custom-rss-url-input').props.onChangeText(
        'not-a-valid-url'
      );
    });
    await act(async () => {
      pressNode(findByTestId(root.container, 'custom-rss-add-button'));
    });
    await flushEffects();
    expect(extractAllText(root.container)).toContain('有効なRSSフィードURL');
    expect(await settingsRepo.listCustomFeeds()).toHaveLength(0);

    // Add valid custom RSS URL
    await act(async () => {
      findByTestId(root.container, 'custom-rss-url-input').props.onChangeText(
        'https://example.com/custom-feed.xml'
      );
      findByTestId(root.container, 'custom-rss-name-input').props.onChangeText(
        'サンプルテックブログ'
      );
    });
    await act(async () => {
      pressNode(findByTestId(root.container, 'custom-rss-add-button'));
    });
    await flushEffects();
    const customFeeds = await settingsRepo.listCustomFeeds();
    expect(customFeeds.some((f) => f.name === 'サンプルテックブログ')).toBe(true);

    // Add & delete NG word
    await act(async () => {
      findByTestId(root.container, 'ng-word-input').props.onChangeText('ネタバレ');
    });
    await act(async () => {
      pressNode(findByTestId(root.container, 'ng-word-add-button'));
    });
    await flushEffects();
    const ngList = await settingsRepo.listNgWords();
    expect(ngList.some((n) => n.word === 'ネタバレ')).toBe(true);
    await act(async () => {
      pressNode(findByTestId(root.container, `delete-ng-word-${ngList[0].id}`));
    });
    await flushEffects();
    expect(await settingsRepo.listNgWords()).toHaveLength(0);

    // Unmute site
    await act(async () => {
      pressNode(findByTestId(root.container, 'unmute-site-alfalfa'));
    });
    await flushEffects();
    const override = await settingsRepo.getFeedOverride('alfalfa');
    expect(override?.muted).toBe(false);

    // Clear prefetch cache
    const cacheAlertSpy = jest
      .spyOn(Alert, 'alert')
      .mockImplementation((_title, _msg, buttons) => {
        const confirmBtn = buttons?.find((b) => b.style !== 'cancel');
        confirmBtn?.onPress?.();
      });
    await act(async () => {
      pressNode(findByTestId(root.container, 'clear-cache-button'));
    });
    cacheAlertSpy.mockRestore();
    await flushEffects();
    expect(await articleRepo.listCacheEntries()).toHaveLength(0);
    expect(deletedPaths.length).toBeGreaterThan(0);

    // App info links (Privacy Policy, Support, Version)
    const { Linking } = require('react-native') as typeof import('react-native');
    const openUrlSpy = jest
      .spyOn(Linking, 'openURL')
      .mockResolvedValue(undefined);
    await act(async () => {
      pressNode(findByTestId(root.container, 'open-privacy-policy-button'));
    });
    expect(openUrlSpy).toHaveBeenCalledWith(
      'https://yusuke0627.github.io/MusubiReader/privacy.html'
    );
    await act(async () => {
      pressNode(findByTestId(root.container, 'open-support-button'));
    });
    expect(openUrlSpy).toHaveBeenCalledWith(
      'https://yusuke0627.github.io/MusubiReader/support.html'
    );
    expect(extractAllText(findByTestId(root.container, 'app-version-text'))).toContain(
      '1.0.0'
    );
    openUrlSpy.mockRestore();

    await act(async () => {
      root.unmount();
    });
    close();
  });

  test('AppDataProvider catches startup initialization failure and surfaces an error state instead of staying stuck loading', async () => {
    const { db, close } = createInMemoryDb();
    const catalogRepo = new CatalogRepository(db);
    jest
      .spyOn(catalogRepo, 'getEffectiveCatalog')
      .mockRejectedValueOnce(new Error('SQLite init failed'));

    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo,
      articleRepo: new ArticleRepository(db),
      settingsRepo: new SettingsRepository(db),
      registerBackgroundFn: async () => {},
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <HomeScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();

    const text = extractAllText(root.container);
    expect(text).toContain('データの読み込みに失敗しました');
    expect(text).toContain('SQLite init failed');
    expect(text).not.toContain('記事を読み込み中です…');

    await act(async () => {
      root.unmount();
    });
    close();
  });

  test('AppDataProvider refreshes remote catalog and compiles remote ad-block rules at startup when configured, falling back safely on error', async () => {
    const musubiWebViewModule = require('../../../modules/musubi-webview/src') as typeof import('../../../modules/musubi-webview/src');
    const compileSpy = jest.spyOn(musubiWebViewModule, 'compileAdBlockRules');

    const { db, close } = createInMemoryDb();
    await openDatabase(db);
    const catalogRepo = new CatalogRepository(db);
    const articleRepo = new ArticleRepository(db);
    const settingsRepo = new SettingsRepository(db);

    const remoteCatalogJson = {
      schemaVersion: 1,
      updatedAt: '2026-11-22T00:00:00Z',
      packs: [
        {
          packId: 'matome-5ch',
          name: '5chまとめ',
          description: 'Remote refreshed matome pack',
          defaultEnabled: true,
          feeds: [
            {
              packId: 'matome-5ch',
              siteId: 'remote-new-site',
              name: 'リモート追加まとめ',
              rssUrl: 'https://remote.example.com/rss.xml',
              category: 'IT・ガジェット',
              deprecated: false,
            },
          ],
        },
      ],
    };
    const remoteAdBlockJson = JSON.stringify([
      {
        trigger: { 'url-filter': '^https?://remote-ads\\.example\\.jp/' },
        action: { type: 'block' },
      },
    ]);

    const fetchedUrls: string[] = [];
    const fetcher: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      fetchedUrls.push(url);
      if (url === 'https://static.example.com/catalog.json') {
        return new Response(JSON.stringify(remoteCatalogJson), { status: 200 });
      }
      if (url === 'https://static.example.com/adblock.json') {
        return new Response(remoteAdBlockJson, { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo,
      articleRepo,
      settingsRepo,
      remoteConfig: {
        catalogUrl: 'https://static.example.com/catalog.json',
        adBlockRulesUrl: 'https://static.example.com/adblock.json',
      },
      fetcher,
      adBlockCacheStore: {
        read: async () => null,
        write: async () => {},
      },
      syncFn: async () => ({
        fetchedFeeds: 0,
        failedFeeds: 0,
        newArticles: 0,
        newKeywordMatches: [],
      }),
      prefetchFn: async () => ({
        skippedNotWifi: false,
        prefetchedCount: 0,
        purgedCacheCount: 0,
        purgedMetadataCount: 0,
      }),
      registerBackgroundFn: async () => {},
      configureNotificationsFn: async () => {},
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <SourcesScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();
    await flushEffects();

    expect(fetchedUrls).toContain('https://static.example.com/catalog.json');
    expect(fetchedUrls).toContain('https://static.example.com/adblock.json');
    expect(compileSpy).toHaveBeenCalledTimes(1);
    expect(compileSpy).toHaveBeenCalledWith(remoteAdBlockJson);

    const refreshedCatalog = await catalogRepo.getEffectiveCatalog();
    expect(refreshedCatalog.updatedAt).toBe('2026-11-22T00:00:00Z');
    expect(refreshedCatalog.packs[0].feeds[0].siteId).toBe('remote-new-site');

    await act(async () => {
      root.unmount();
    });
    close();

    // Error fallback case: failing remote URLs still compile DEFAULT_ADBLOCK_RULES_JSON and keep bundled catalog
    compileSpy.mockClear();
    const { db: db2, close: close2 } = createInMemoryDb();
    await openDatabase(db2);
    const catalogRepo2 = new CatalogRepository(db2);

    const failingRuntime: AppRuntimeOverrides = {
      db: db2,
      catalogRepo: catalogRepo2,
      articleRepo: new ArticleRepository(db2),
      settingsRepo: new SettingsRepository(db2),
      remoteConfig: {
        catalogUrl: 'https://static.example.com/broken-catalog.json',
        adBlockRulesUrl: 'https://static.example.com/broken-adblock.json',
      },
      fetcher: async () => new Response('Server Error', { status: 500 }),
      adBlockCacheStore: {
        read: async () => null,
        write: async () => {},
      },
      syncFn: async () => ({
        fetchedFeeds: 0,
        failedFeeds: 0,
        newArticles: 0,
        newKeywordMatches: [],
      }),
      prefetchFn: async () => ({
        skippedNotWifi: false,
        prefetchedCount: 0,
        purgedCacheCount: 0,
        purgedMetadataCount: 0,
      }),
      registerBackgroundFn: async () => {},
      configureNotificationsFn: async () => {},
    };

    const root2 = createRoot();
    await act(async () => {
      root2.render(
        <AppDataProvider runtime={failingRuntime}>
          <HomeScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();
    await flushEffects();

    expect(compileSpy).toHaveBeenCalledTimes(1);
    expect(compileSpy).toHaveBeenCalledWith(musubiWebViewModule.DEFAULT_ADBLOCK_RULES_JSON);
    const fallbackCatalog = await catalogRepo2.getEffectiveCatalog();
    expect(fallbackCatalog.packs.some((p) => p.packId === 'matome-5ch')).toBe(true);

    compileSpy.mockRestore();
    await act(async () => {
      root2.unmount();
    });
    close2();
  });

  test('AppDataProvider auto-syncs and prefetches on foreground resume only after 15m cooldown', async () => {
    const { db, close } = createInMemoryDb();
    await openDatabase(db);

    let currentNow = 1_700_000_000_000;
    let appStateListener: ((state: 'active' | 'background' | 'inactive') => void) | null =
      null;
    const syncSpy = jest.fn(async () => ({
      fetchedFeeds: 1,
      failedFeeds: 0,
      newArticles: 0,
      newKeywordMatches: [],
    }));
    const prefetchSpy = jest.fn(async () => ({
      skippedNotWifi: false,
      prefetchedCount: 0,
      purgedCacheCount: 0,
      purgedMetadataCount: 0,
    }));

    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo: new CatalogRepository(db),
      articleRepo: new ArticleRepository(db),
      settingsRepo: new SettingsRepository(db),
      syncFn: syncSpy,
      prefetchFn: prefetchSpy,
      registerBackgroundFn: async () => {},
      configureNotificationsFn: async () => {},
      remoteConfig: { catalogUrl: null, adBlockRulesUrl: null },
      now: () => currentNow,
      subscribeAppState: (listener) => {
        appStateListener = listener as (
          state: 'active' | 'background' | 'inactive'
        ) => void;
        return () => {
          appStateListener = null;
        };
      },
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <HomeScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();
    await flushEffects();

    // Initial cold-start sync + prefetch ran once
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(prefetchSpy).toHaveBeenCalledTimes(1);

    // Resume after 5 minutes (< 15m cooldown): should NOT re-sync
    currentNow += 5 * 60 * 1000;
    await act(async () => {
      appStateListener?.('background');
      appStateListener?.('active');
    });
    await flushEffects();
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(prefetchSpy).toHaveBeenCalledTimes(1);

    // Resume after >= 15 minutes cooldown: should trigger sync -> prefetch
    currentNow += FOREGROUND_SYNC_COOLDOWN_MS;
    await act(async () => {
      appStateListener?.('background');
      appStateListener?.('active');
    });
    await flushEffects();
    await flushEffects();
    expect(syncSpy).toHaveBeenCalledTimes(2);
    expect(prefetchSpy).toHaveBeenCalledTimes(2);

    await act(async () => {
      root.unmount();
    });
    close();
  });

  test('HomeScreen prefetch CTA triggers sync+prefetch and SourcesScreen updates prefetch batch size', async () => {
    const { db, close } = createInMemoryDb();
    await openDatabase(db);
    const settingsRepo = new SettingsRepository(db);
    const syncSpy = jest.fn(async () => ({
      fetchedFeeds: 1,
      failedFeeds: 0,
      newArticles: 0,
      newKeywordMatches: [],
    }));
    const prefetchSpy = jest.fn(async () => ({
      skippedNotWifi: false,
      prefetchedCount: 5,
      purgedCacheCount: 0,
      purgedMetadataCount: 0,
    }));

    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo: new CatalogRepository(db),
      articleRepo: new ArticleRepository(db),
      settingsRepo,
      syncFn: syncSpy,
      prefetchFn: prefetchSpy,
      registerBackgroundFn: async () => {},
      configureNotificationsFn: async () => {},
      remoteConfig: { catalogUrl: null, adBlockRulesUrl: null },
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <HomeScreen />
          <SourcesScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();
    await flushEffects();

    const initialSyncCalls = syncSpy.mock.calls.length;
    const initialPrefetchCalls = prefetchSpy.mock.calls.length;

    const batch50Btn = findByTestId(
      root.container,
      'prefetch-batch-option-50'
    );
    await act(async () => {
      pressNode(batch50Btn);
    });
    await flushEffects();
    expect(await settingsRepo.getPrefetchBatchSize()).toBe(50);

    // Open Home action sheet -> start Wi-Fi DL
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-action-menu-button'));
    });
    const homePrefetchBtn = findByTestId(
      root.container,
      'home-prefetch-button'
    );
    await act(async () => {
      pressNode(homePrefetchBtn);
    });
    await flushEffects();
    await flushEffects();

    expect(syncSpy.mock.calls.length).toBeGreaterThan(initialSyncCalls);
    expect(prefetchSpy.mock.calls.length).toBeGreaterThan(initialPrefetchCalls);

    await act(async () => {
      root.unmount();
    });
    close();
  });

  test('BookmarksScreen lists bookmarked articles, filters by query, and removes via one-tap button', async () => {
    const { db, close } = createInMemoryDb();
    await openDatabase(db);
    const articleRepo = new ArticleRepository(db);
    const now = 1_700_000_000_000;

    await articleRepo.upsertArticles([
      makeSampleArticle({
        id: 'bm-1',
        title: '保存したいSwift記事',
        siteName: 'Techまとめ',
        isSaved: true,
        publishedAt: now - 1000,
      }),
      makeSampleArticle({
        id: 'bm-2',
        title: '保存したい料理レシピ',
        siteName: 'ライフまとめ',
        isSaved: true,
        publishedAt: now - 2000,
      }),
      makeSampleArticle({
        id: 'bm-unsaved',
        title: '未保存の記事',
        isSaved: false,
        publishedAt: now - 500,
      }),
    ]);

    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo: new CatalogRepository(db),
      articleRepo,
      settingsRepo: new SettingsRepository(db),
      syncFn: async () => ({
        fetchedFeeds: 0,
        failedFeeds: 0,
        newArticles: 0,
        newKeywordMatches: [],
      }),
      prefetchFn: async () => ({
        skippedNotWifi: false,
        prefetchedCount: 0,
        purgedCacheCount: 0,
        purgedMetadataCount: 0,
      }),
      registerBackgroundFn: async () => {},
      configureNotificationsFn: async () => {},
      remoteConfig: { catalogUrl: null, adBlockRulesUrl: null },
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <BookmarksScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();
    await flushEffects();

    let text = extractAllText(root.container);
    expect(text).toContain('ブックマーク（2件）');
    expect(text).toContain('保存したいSwift記事');
    expect(text).toContain('保存したい料理レシピ');
    expect(text).not.toContain('未保存の記事');

    // Filter by query (case-insensitive NFKC)
    const searchInput = findByTestId(root.container, 'bookmarks-search-input');
    await act(async () => {
      searchInput.props.onChangeText('ｓｗｉｆｔ');
    });
    text = extractAllText(root.container);
    expect(text).toContain('保存したいSwift記事');
    expect(text).not.toContain('保存したい料理レシピ');

    // Clear query and remove bm-1 via one-tap bookmark button
    await act(async () => {
      pressNode(findByTestId(root.container, 'bookmarks-search-clear'));
    });
    await act(async () => {
      pressNode(findByTestId(root.container, 'article-bookmark-button-bm-1'));
    });
    await flushEffects();
    await flushEffects();

    text = extractAllText(root.container);
    expect(text).toContain('ブックマーク（1件）');
    expect(text).not.toContain('保存したいSwift記事');
    expect(text).toContain('保存したい料理レシピ');

    await act(async () => {
      root.unmount();
    });
    await flushEffects();
    close();
  });

  test('HomeScreen toggles downloaded-only filter manually on Wi-Fi and resets from empty state', async () => {
    const { db, close } = createInMemoryDb();
    await openDatabase(db);
    const catalogRepo = new CatalogRepository(db);
    const articleRepo = new ArticleRepository(db);
    const settingsRepo = new SettingsRepository(db);
    await catalogRepo.getEffectiveCatalog();

    await articleRepo.upsertArticles([
      makeSampleArticle({
        id: 'dl-art-1',
        packId: 'matome-5ch',
        title: 'キャッシュ済みの記事タイトル',
      }),
      makeSampleArticle({
        id: 'dl-art-2',
        packId: 'matome-5ch',
        title: '未ダウンロードの記事タイトル',
      }),
    ]);
    await articleRepo.upsertCacheEntry({
      articleId: 'dl-art-1',
      localPath: '/cache/musubi-prefetch/dl-art-1/index.html',
      sizeBytes: 1024,
      cachedAt: 1000,
      lastAccessedAt: 1000,
    });

    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo,
      articleRepo,
      settingsRepo,
      getNetworkStateFn: async () => ({ type: 'WIFI', isConnected: true }),
      syncFn: async () => ({
        fetchedFeeds: 0,
        failedFeeds: 0,
        newArticles: 0,
        newKeywordMatches: [],
      }),
      prefetchFn: async () => ({
        skippedNotWifi: false,
        prefetchedCount: 0,
        purgedCacheCount: 0,
        purgedMetadataCount: 0,
      }),
      registerBackgroundFn: async () => {},
      configureNotificationsFn: async () => {},
      remoteConfig: { catalogUrl: null, adBlockRulesUrl: null },
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <HomeScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();
    await flushEffects();

    // On Wi-Fi, filter is OFF by default -> both articles visible
    let text = extractAllText(root.container);
    expect(text).toContain('キャッシュ済みの記事タイトル');
    expect(text).toContain('未ダウンロードの記事タイトル');

    // Open display filter sheet and toggle downloaded-only filter ON
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-filter-menu-button'));
    });
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-downloaded-filter-button'));
    });
    text = extractAllText(root.container);
    expect(text).toContain('キャッシュ済みの記事タイトル');
    expect(text).not.toContain('未ダウンロードの記事タイトル');
    expect(
      extractAllText(findByTestId(root.container, 'home-filter-active-badge'))
    ).toBe('1');

    // Toggle downloaded-only filter OFF
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-downloaded-filter-button'));
    });
    text = extractAllText(root.container);
    expect(text).toContain('キャッシュ済みの記事タイトル');
    expect(text).toContain('未ダウンロードの記事タイトル');
    expect(queryByTestId(root.container, 'home-filter-active-badge')).toBeNull();

    await act(async () => {
      root.unmount();
    });
    await flushEffects();
    close();
  });

  test('HomeScreen auto-enables downloaded-only filter on cellular when cached articles exist', async () => {
    const { db, close } = createInMemoryDb();
    await openDatabase(db);
    const catalogRepo = new CatalogRepository(db);
    const articleRepo = new ArticleRepository(db);
    const settingsRepo = new SettingsRepository(db);
    await catalogRepo.getEffectiveCatalog();

    await articleRepo.upsertArticles([
      makeSampleArticle({
        id: 'cell-art-1',
        packId: 'matome-5ch',
        title: '携帯回線ですぐ読める記事',
      }),
      makeSampleArticle({
        id: 'cell-art-2',
        packId: 'matome-5ch',
        title: '携帯回線では隠れる未DL記事',
      }),
    ]);
    await articleRepo.upsertCacheEntry({
      articleId: 'cell-art-1',
      localPath: '/cache/musubi-prefetch/cell-art-1/index.html',
      sizeBytes: 1024,
      cachedAt: 1000,
      lastAccessedAt: 1000,
    });

    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo,
      articleRepo,
      settingsRepo,
      getNetworkStateFn: async () => ({ type: 'CELLULAR', isConnected: true }),
      syncFn: async () => ({
        fetchedFeeds: 0,
        failedFeeds: 0,
        newArticles: 0,
        newKeywordMatches: [],
      }),
      prefetchFn: async () => ({
        skippedNotWifi: true,
        prefetchedCount: 0,
        purgedCacheCount: 0,
        purgedMetadataCount: 0,
      }),
      registerBackgroundFn: async () => {},
      configureNotificationsFn: async () => {},
      remoteConfig: { catalogUrl: null, adBlockRulesUrl: null },
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <HomeScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();
    await flushEffects();

    // Auto-enabled on cellular: only downloaded article shown + banner visible
    let text = extractAllText(root.container);
    expect(text).toContain('携帯回線ですぐ読める記事');
    expect(text).not.toContain('携帯回線では隠れる未DL記事');
    expect(
      findByTestId(root.container, 'home-cellular-filter-banner')
    ).toBeDefined();

    // User can manually turn off the filter via display filter sheet to see all articles
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-filter-menu-button'));
    });
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-downloaded-filter-button'));
    });
    text = extractAllText(root.container);
    expect(text).toContain('携帯回線ですぐ読める記事');
    expect(text).toContain('携帯回線では隠れる未DL記事');

    await act(async () => {
      root.unmount();
    });
    await flushEffects();
    close();
  });

  test('HomeScreen does not pull down RefreshControl during startup auto-sync, only on manual pull-to-refresh', async () => {
    const { db, close } = createInMemoryDb();
    await openDatabase(db);
    const catalogRepo = new CatalogRepository(db);
    const articleRepo = new ArticleRepository(db);
    const settingsRepo = new SettingsRepository(db);
    await catalogRepo.getEffectiveCatalog();
    await articleRepo.upsertArticles([
      makeSampleArticle({
        id: 'startup-art-1',
        packId: 'matome-5ch',
        title: '起動直後にすぐ読める記事',
      }),
    ]);

    let resolveSync: (() => void) | null = null;
    let capturedSignal: AbortSignal | undefined;
    const prefetchFn = jest.fn(async () => ({
      skippedNotWifi: false,
      prefetchedCount: 0,
      purgedCacheCount: 0,
      purgedMetadataCount: 0,
    }));
    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo,
      articleRepo,
      settingsRepo,
      getNetworkStateFn: async () => ({ type: 'WIFI', isConnected: true }),
      syncFn: (signal?: AbortSignal) => {
        capturedSignal = signal;
        return new Promise((resolve) => {
          resolveSync = () =>
            resolve({
              fetchedFeeds: 1,
              failedFeeds: 0,
              newArticles: 0,
              newKeywordMatches: [],
            });
        });
      },
      prefetchFn,
      registerBackgroundFn: async () => {},
      configureNotificationsFn: async () => {},
      remoteConfig: { catalogUrl: null, adBlockRulesUrl: null },
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <HomeScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();

    try {
      // Background startup sync is in flight: temporary progress banner shows 取得中… with cancel button, and RefreshControl is NOT refreshing
      expect(
        extractAllText(
          findByTestId(root.container, 'home-sync-progress-banner')
        )
      ).toContain('取得中…');
      const scrollHosts = root.container.queryAll(
        (node) => Boolean(node.props?.refreshControl)
      );
      expect(scrollHosts.length).toBeGreaterThanOrEqual(1);
      const rcElement = scrollHosts[0].props.refreshControl as {
        props: { refreshing: boolean; onRefresh: () => void };
      };
      expect(rcElement.props.refreshing).toBe(false);

      // Tapping cancel aborts the in-flight signal and hides the temporary progress banner immediately
      const cancelBtn = findByTestId(
        root.container,
        'home-prefetch-cancel-button'
      );
      expect(cancelBtn.props.hitSlop).toEqual({
        top: 10,
        bottom: 10,
        left: 10,
        right: 10,
      });
      let pressableStyleFn:
        | ((state: { pressed: boolean }) => unknown[])
        | null = null;
      let fiber = cancelBtn.unstable_fiber;
      while (fiber) {
        if (typeof fiber.memoizedProps?.style === 'function') {
          pressableStyleFn = fiber.memoizedProps.style as (state: {
            pressed: boolean;
          }) => unknown[];
          break;
        }
        fiber = fiber.return;
      }
      expect(pressableStyleFn).not.toBeNull();
      const pressedStyles = pressableStyleFn!({ pressed: true });
      expect(pressedStyles).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            opacity: 0.78,
            transform: [{ scale: 0.96 }],
          }),
        ])
      );

      expect(capturedSignal?.aborted).toBe(false);
      // Light tap fires immediately onPressIn (touch-down) without waiting for long press / touch-up
      let pressInHandler: (() => void) | null = null;
      let pressInFiber = cancelBtn.unstable_fiber;
      while (pressInFiber) {
        if (typeof pressInFiber.memoizedProps?.onPressIn === 'function') {
          pressInHandler = pressInFiber.memoizedProps.onPressIn as () => void;
          break;
        }
        pressInFiber = pressInFiber.return;
      }
      expect(pressInHandler).not.toBeNull();
      await act(async () => {
        pressInHandler!();
      });
      expect(capturedSignal?.aborted).toBe(true);
      expect(
        queryByTestId(root.container, 'home-sync-progress-banner')
      ).toBeNull();

      // Even after the cancelled sync promise settles, startup must NOT chain into prefetchFn
      await act(async () => {
        resolveSync?.();
      });
      await flushEffects();
      await flushEffects();
      expect(prefetchFn).not.toHaveBeenCalled();
      expect(
        queryByTestId(root.container, 'home-sync-progress-banner')
      ).toBeNull();
    } finally {
      await act(async () => {
        resolveSync?.();
      });
      await flushEffects();
      await act(async () => {
        root.unmount();
      });
      await flushEffects();
      close();
    }
  });

  test('HomeScreen changes Wi-Fi download count via bottom sheet without auto-starting download', async () => {
    const { db, close } = createInMemoryDb();
    await openDatabase(db);
    const catalogRepo = new CatalogRepository(db);
    const articleRepo = new ArticleRepository(db);
    const settingsRepo = new SettingsRepository(db);
    await catalogRepo.getEffectiveCatalog();

    const prefetchFn = jest.fn(async () => ({
      skippedNotWifi: false,
      prefetchedCount: 0,
      purgedCacheCount: 0,
      purgedMetadataCount: 0,
    }));

    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo,
      articleRepo,
      settingsRepo,
      getNetworkStateFn: async () => ({ type: 'WIFI', isConnected: true }),
      syncFn: async () => ({
        fetchedFeeds: 0,
        failedFeeds: 0,
        newArticles: 0,
        newKeywordMatches: [],
      }),
      prefetchFn,
      registerBackgroundFn: async () => {},
      configureNotificationsFn: async () => {},
      remoteConfig: { catalogUrl: null, adBlockRulesUrl: null },
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <HomeScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();
    await flushEffects();

    const callsAfterStartup = prefetchFn.mock.calls.length;

    // Open Action bottom sheet from header right button
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-action-menu-button'));
    });
    expect(findByTestId(root.container, 'home-action-sheet')).toBeDefined();
    expect(
      extractAllText(findByTestId(root.container, 'home-prefetch-button'))
    ).toContain('Wi-Fi DL を開始（20件）');

    // Pick 100件 pill inside the same action sheet -> updates count, persists to DB, does NOT auto-run prefetchFn
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-prefetch-count-option-100'));
    });
    await flushEffects();

    expect(await settingsRepo.getPrefetchBatchSize()).toBe(100);
    expect(
      extractAllText(findByTestId(root.container, 'home-prefetch-button'))
    ).toContain('Wi-Fi DL を開始（100件）');
    expect(prefetchFn).toHaveBeenCalledTimes(callsAfterStartup);

    await act(async () => {
      root.unmount();
    });
    await flushEffects();
    close();
  });

  test('BookmarksScreen supports custom folders, folder filtering, folder deletion, and Undo after un-saving', async () => {
    const { db, close } = createInMemoryDb();
    await openDatabase(db);
    const catalogRepo = new CatalogRepository(db);
    const articleRepo = new ArticleRepository(db);
    const settingsRepo = new SettingsRepository(db);
    await catalogRepo.getEffectiveCatalog();

    await articleRepo.upsertArticles([
      makeSampleArticle({
        id: 'bf-1',
        title: '技術メモに残したい記事',
        isSaved: true,
      }),
      makeSampleArticle({
        id: 'bf-2',
        title: 'あとで読む雑談記事',
        isSaved: true,
      }),
    ]);

    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo,
      articleRepo,
      settingsRepo,
      syncFn: async () => ({
        fetchedFeeds: 0,
        failedFeeds: 0,
        newArticles: 0,
        newKeywordMatches: [],
      }),
      prefetchFn: async () => ({
        skippedNotWifi: false,
        prefetchedCount: 0,
        purgedCacheCount: 0,
        purgedMetadataCount: 0,
      }),
      registerBackgroundFn: async () => {},
      configureNotificationsFn: async () => {},
      remoteConfig: { catalogUrl: null, adBlockRulesUrl: null },
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <BookmarksScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();
    await flushEffects();

    // 1. Create a custom folder "技術メモ"
    await act(async () => {
      pressNode(findByTestId(root.container, 'bookmarks-add-folder-button'));
    });
    await act(async () => {
      findByTestId(root.container, 'bookmark-new-folder-input').props.onChangeText(
        '技術メモ'
      );
    });
    await act(async () => {
      pressNode(findByTestId(root.container, 'bookmark-new-folder-submit'));
    });
    await flushEffects();
    await flushEffects();

    const folders = await articleRepo.listBookmarkFolders();
    expect(folders).toHaveLength(1);
    const techFolderId = folders[0].id;

    // 2. Assign bf-1 to "技術メモ" via folder chip -> sheet
    await act(async () => {
      pressNode(findByTestId(root.container, 'bookmark-folder-chip-bf-1'));
    });
    await act(async () => {
      pressNode(
        findByTestId(root.container, `bookmark-assign-folder-${techFolderId}`)
      );
    });
    await flushEffects();
    await flushEffects();

    // 3. Filter by custom folder -> only bf-1 visible
    await act(async () => {
      pressNode(
        findByTestId(root.container, `bookmark-folder-tab-${techFolderId}`)
      );
    });
    let text = extractAllText(root.container);
    expect(text).toContain('技術メモに残したい記事');
    expect(text).not.toContain('あとで読む雑談記事');

    // 4. Un-save bf-1 -> Undo bar appears; tapping Undo restores bf-1 in same folder
    await act(async () => {
      pressNode(findByTestId(root.container, 'article-bookmark-button-bf-1'));
    });
    await flushEffects();
    await flushEffects();

    expect(findByTestId(root.container, 'bookmarks-undo-bar')).toBeDefined();
    expect(extractAllText(root.container)).not.toContain(
      '技術メモに残したい記事'
    );

    await act(async () => {
      pressNode(findByTestId(root.container, 'bookmarks-undo-button'));
    });
    await flushEffects();
    await flushEffects();

    expect(extractAllText(root.container)).toContain('技術メモに残したい記事');
    const restored = await articleRepo.getById('bf-1');
    expect(restored?.isSaved).toBe(true);
    expect(restored?.bookmarkFolderId).toBe(techFolderId);

    // 5. Delete custom folder -> article is preserved as unfiled (bookmarkFolderId = null)
    const folderAlertSpy = jest
      .spyOn(Alert, 'alert')
      .mockImplementation((_title, _msg, buttons) => {
        const confirmBtn = buttons?.find((b) => b.style !== 'cancel');
        confirmBtn?.onPress?.();
      });
    await act(async () => {
      pressNode(
        findByTestId(root.container, `bookmark-folder-delete-${techFolderId}`)
      );
    });
    folderAlertSpy.mockRestore();
    await flushEffects();
    await flushEffects();

    expect(await articleRepo.listBookmarkFolders()).toHaveLength(0);
    const afterFolderDelete = await articleRepo.getById('bf-1');
    expect(afterFolderDelete?.isSaved).toBe(true);
    expect(afterFolderDelete?.bookmarkFolderId).toBeNull();

    await act(async () => {
      root.unmount();
    });
    await flushEffects();
    close();
  });

  test('HomeScreen filters articles by title or site name and supports clearing search', async () => {
    const { db, close } = createInMemoryDb();
    await openDatabase(db);
    const catalogRepo = new CatalogRepository(db);
    const articleRepo = new ArticleRepository(db);
    const settingsRepo = new SettingsRepository(db);
    await catalogRepo.getEffectiveCatalog();

    await articleRepo.upsertArticles([
      makeSampleArticle({
        id: 'search-1',
        siteName: 'ハムスター速報',
        title: 'Switch 2 の最新リーク情報まとめ',
      }),
      makeSampleArticle({
        id: 'search-2',
        siteName: '痛いニュース',
        title: 'ラーメン二郎の新店舗がオープン',
      }),
    ]);

    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo,
      articleRepo,
      settingsRepo,
      getNetworkStateFn: async () => ({ type: 'WIFI', isConnected: true }),
      syncFn: async () => ({
        fetchedFeeds: 0,
        failedFeeds: 0,
        newArticles: 0,
        newKeywordMatches: [],
      }),
      prefetchFn: async () => ({
        skippedNotWifi: false,
        prefetchedCount: 0,
        purgedCacheCount: 0,
        purgedMetadataCount: 0,
      }),
      registerBackgroundFn: async () => {},
      configureNotificationsFn: async () => {},
      remoteConfig: { catalogUrl: null, adBlockRulesUrl: null },
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <HomeScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();
    await flushEffects();

    // Filter by title (case-insensitive)
    await act(async () => {
      findByTestId(root.container, 'home-search-input').props.onChangeText(
        'switch'
      );
    });
    expect(extractAllText(root.container)).toContain(
      'Switch 2 の最新リーク情報まとめ'
    );
    expect(extractAllText(root.container)).not.toContain(
      'ラーメン二郎の新店舗がオープン'
    );

    // Filter by site name
    await act(async () => {
      findByTestId(root.container, 'home-search-input').props.onChangeText(
        '痛いニュース'
      );
    });
    expect(extractAllText(root.container)).not.toContain(
      'Switch 2 の最新リーク情報まとめ'
    );
    expect(extractAllText(root.container)).toContain(
      'ラーメン二郎の新店舗がオープン'
    );

    // Non-matching query shows empty state and clear button restores all articles
    await act(async () => {
      findByTestId(root.container, 'home-search-input').props.onChangeText(
        '存在しないキーワード'
      );
    });
    expect(extractAllText(root.container)).toContain(
      '「存在しないキーワード」に一致する記事がありません'
    );
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-search-empty-clear-button'));
    });
    expect(extractAllText(root.container)).toContain(
      'Switch 2 の最新リーク情報まとめ'
    );
    expect(extractAllText(root.container)).toContain(
      'ラーメン二郎の新店舗がオープン'
    );

    // Inline clear button also resets search query
    await act(async () => {
      findByTestId(root.container, 'home-search-input').props.onChangeText(
        'ラーメン'
      );
    });
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-search-clear-button'));
    });
    expect(extractAllText(root.container)).toContain(
      'Switch 2 の最新リーク情報まとめ'
    );

    await act(async () => {
      root.unmount();
    });
    await flushEffects();
    close();
  });

  test('HomeScreen shows the first-run content notice until the user acknowledges it', async () => {
    const { db, close } = createInMemoryDb();
    await openDatabase(db);
    const catalogRepo = new CatalogRepository(db);
    const articleRepo = new ArticleRepository(db);
    const settingsRepo = new SettingsRepository(db);
    await catalogRepo.getEffectiveCatalog();

    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo,
      articleRepo,
      settingsRepo,
      getNetworkStateFn: async () => ({ type: 'WIFI', isConnected: true }),
      syncFn: async () => ({
        fetchedFeeds: 0,
        failedFeeds: 0,
        newArticles: 0,
        newKeywordMatches: [],
      }),
      prefetchFn: async () => ({
        skippedNotWifi: false,
        prefetchedCount: 0,
        purgedCacheCount: 0,
        purgedMetadataCount: 0,
      }),
      registerBackgroundFn: async () => {},
      configureNotificationsFn: async () => {},
      remoteConfig: { catalogUrl: null, adBlockRulesUrl: null },
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <HomeScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();
    await flushEffects();

    expect(findByTestId(root.container, 'home-content-notice')).toBeDefined();
    expect(extractAllText(root.container)).toContain(
      'まとめサイトの記事は各サイトが公開している内容です'
    );

    await act(async () => {
      pressNode(findByTestId(root.container, 'home-content-notice-ack'));
    });
    await flushEffects();
    expect(queryByTestId(root.container, 'home-content-notice')).toBeNull();
    expect(await settingsRepo.getContentNoticeAcknowledged()).toBe(true);

    await act(async () => {
      root.unmount();
    });
    await flushEffects();
    close();
  });

  test('HomeScreen shows a sync error banner and reset clears the search query', async () => {
    const { db, close } = createInMemoryDb();
    await openDatabase(db);
    const catalogRepo = new CatalogRepository(db);
    const articleRepo = new ArticleRepository(db);
    const settingsRepo = new SettingsRepository(db);
    await catalogRepo.getEffectiveCatalog();
    await articleRepo.upsertArticles([
      makeSampleArticle({
        id: 'reset-search-1',
        title: 'リセット確認用の記事',
      }),
    ]);

    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo,
      articleRepo,
      settingsRepo,
      getNetworkStateFn: async () => ({ type: 'WIFI', isConnected: true }),
      syncFn: async () => ({
        fetchedFeeds: 0,
        failedFeeds: 3,
        failedFeedNames: ['IT速報', '暇人速報', 'キニ速'],
        newArticles: 0,
        newKeywordMatches: [],
      }),
      prefetchFn: async () => ({
        skippedNotWifi: false,
        prefetchedCount: 0,
        purgedCacheCount: 0,
        purgedMetadataCount: 0,
      }),
      registerBackgroundFn: async () => {},
      configureNotificationsFn: async () => {},
      remoteConfig: { catalogUrl: null, adBlockRulesUrl: null },
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <HomeScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();
    await flushEffects();
    await flushEffects();

    expect(findByTestId(root.container, 'home-sync-error-banner')).toBeDefined();
    expect(extractAllText(root.container)).toContain(
      'フィードを取得できませんでした: IT速報、暇人速報、キニ速'
    );

    await act(async () => {
      findByTestId(root.container, 'home-search-input').props.onChangeText(
        'リセット'
      );
    });
    expect(findByTestId(root.container, 'home-active-filter-summary')).toBeDefined();
    expect(extractAllText(root.container)).toContain('検索: リセット');

    await act(async () => {
      pressNode(findByTestId(root.container, 'home-active-filter-reset'));
    });
    expect(queryByTestId(root.container, 'home-active-filter-summary')).toBeNull();
    expect(extractAllText(root.container)).toContain('リセット確認用の記事');
    expect(
      findByTestId(root.container, 'home-search-input').props.value
    ).toBe('');

    await act(async () => {
      root.unmount();
    });
    await flushEffects();
    close();
  });

  test('HomeScreen deduplicates similar matome titles by default and lets users toggle duplicate filtering off', async () => {
    const { db, close } = createInMemoryDb();
    await openDatabase(db);
    const catalogRepo = new CatalogRepository(db);
    const articleRepo = new ArticleRepository(db);
    const settingsRepo = new SettingsRepository(db);
    await catalogRepo.getEffectiveCatalog();

    await articleRepo.upsertArticles([
      makeSampleArticle({
        id: 'dup-1',
        siteId: 'hamusoku',
        siteName: 'ハムスター速報',
        title: '【悲報】セブンイレブン、26日から揚げ物半額セールｗｗｗ',
        url: 'https://hamusoku.example/1',
        publishedAt: 2000,
      }),
      makeSampleArticle({
        id: 'dup-2',
        siteId: 'itai',
        siteName: '痛いニュース',
        title: '【朗報】セブンイレブン、26日から揚げ物半額セール！',
        url: 'https://itai.example/2',
        publishedAt: 1000,
      }),
      makeSampleArticle({
        id: 'unique-1',
        siteId: 'alfalfa',
        siteName: 'アルファルファモザイク',
        title: 'スズキがレアメタルを使わないEV電池を生産へ',
        url: 'https://alfalfa.example/3',
        publishedAt: 1500,
      }),
    ]);

    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo,
      articleRepo,
      settingsRepo,
      getNetworkStateFn: async () => ({ type: 'WIFI', isConnected: true }),
      syncFn: async () => ({
        fetchedFeeds: 0,
        failedFeeds: 0,
        newArticles: 0,
        newKeywordMatches: [],
      }),
      prefetchFn: async () => ({
        skippedNotWifi: false,
        prefetchedCount: 0,
        purgedCacheCount: 0,
        purgedMetadataCount: 0,
      }),
      registerBackgroundFn: async () => {},
      configureNotificationsFn: async () => {},
      remoteConfig: { catalogUrl: null, adBlockRulesUrl: null },
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <HomeScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();
    await flushEffects();

    // Default ON: hides 1 duplicate; header badge is hidden while all filters are default
    expect(queryByTestId(root.container, 'home-filter-active-badge')).toBeNull();
    expect(extractAllText(root.container)).toContain('ハムスター速報');
    expect(extractAllText(root.container)).not.toContain('痛いニュース');
    expect(extractAllText(root.container)).toContain('アルファルファモザイク');

    // Open display filter sheet -> check duplicate count description & toggle OFF
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-filter-menu-button'));
    });
    const dedupeBtn = findByTestId(root.container, 'home-dedupe-filter-button');
    expect(extractAllText(dedupeBtn)).toContain('-1件');

    // Toggle OFF: both duplicate sites become visible and header badge shows 1 non-default filter
    await act(async () => {
      pressNode(dedupeBtn);
    });
    expect(extractAllText(root.container)).toContain('ハムスター速報');
    expect(extractAllText(root.container)).toContain('痛いニュース');
    expect(
      extractAllText(findByTestId(root.container, 'home-filter-active-badge'))
    ).toBe('1');

    await act(async () => {
      root.unmount();
    });
    await flushEffects();
    close();
  });

  test('HomeScreen reflects read state immediately via sessionReadIds without reloading articles from SQLite', async () => {
    const { db, close } = createInMemoryDb();
    await openDatabase(db);
    const catalogRepo = new CatalogRepository(db);
    const articleRepo = new ArticleRepository(db);
    const settingsRepo = new SettingsRepository(db);
    await catalogRepo.getEffectiveCatalog();

    await articleRepo.upsertArticles([
      makeSampleArticle({
        id: 'read-sync-1',
        siteId: 'hamusoku',
        siteName: 'ハムスター速報',
        title: '既読テスト記事1',
        url: 'https://hamusoku.example/read-1',
        publishedAt: 2000,
        isRead: false,
      }),
      makeSampleArticle({
        id: 'read-sync-2',
        siteId: 'alfalfa',
        siteName: 'アルファルファモザイク',
        title: '未読のままの記事2',
        url: 'https://alfalfa.example/read-2',
        publishedAt: 1000,
        isRead: false,
      }),
    ]);

    const listSpy = jest.spyOn(articleRepo, 'listByPackAndCategory');

    let triggerRead: ((articleId: string, category: string) => Promise<void>) | null = null;
    function ReadTrigger() {
      const { recordArticleRead } = useAppData();
      triggerRead = recordArticleRead;
      return null;
    }

    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo,
      articleRepo,
      settingsRepo,
      getNetworkStateFn: async () => ({ type: 'WIFI', isConnected: true }),
      syncFn: async () => ({
        fetchedFeeds: 0,
        failedFeeds: 0,
        newArticles: 0,
        newKeywordMatches: [],
      }),
      prefetchFn: async () => ({
        skippedNotWifi: false,
        prefetchedCount: 0,
        purgedCacheCount: 0,
        purgedMetadataCount: 0,
      }),
      registerBackgroundFn: async () => {},
      configureNotificationsFn: async () => {},
      remoteConfig: { catalogUrl: null, adBlockRulesUrl: null },
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <ReadTrigger />
          <HomeScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();
    await flushEffects();

    const getTitleColor = (id: string, title: string): string | undefined => {
      const row = findByTestId(root.container, `article-row-${id}`);
      const titleNodes = row.queryAll(
        (inst) => inst.type === 'Text' && extractAllText(inst).trim() === title
      );
      expect(titleNodes.length).toBe(1);
      const rawStyle = titleNodes[0].props?.style;
      const stylesList = Array.isArray(rawStyle) ? rawStyle : [rawStyle];
      const merged = Object.assign({}, ...stylesList.filter(Boolean)) as { color?: string };
      return merged.color;
    };

    const initialColor1 = getTitleColor('read-sync-1', '既読テスト記事1');
    const initialColor2 = getTitleColor('read-sync-2', '未読のままの記事2');
    expect(initialColor1).toBe('#111827');
    expect(initialColor2).toBe('#111827');

    const callsBeforeRead = listSpy.mock.calls.length;

    await act(async () => {
      await triggerRead?.('read-sync-1', 'ニュース・雑談');
    });
    await flushEffects();

    // Immediately reflected in HomeScreen UI (muted color) without re-querying SQLite
    expect(getTitleColor('read-sync-1', '既読テスト記事1')).toBe('#4B5563');
    expect(getTitleColor('read-sync-2', '未読のままの記事2')).toBe('#111827');
    expect(listSpy.mock.calls.length).toBe(callsBeforeRead);

    // Persisted in SQLite as well
    const stored = await articleRepo.getById('read-sync-1');
    expect(stored?.isRead).toBe(true);

    listSpy.mockRestore();
    await act(async () => {
      root.unmount();
    });
    await flushEffects();
    close();
  });

  test('HomeScreen paginates older articles (40 initially) and loads more on scroll reach end', async () => {
    const { db, close } = createInMemoryDb();
    await openDatabase(db);
    const catalogRepo = new CatalogRepository(db);
    const articleRepo = new ArticleRepository(db);
    const settingsRepo = new SettingsRepository(db);
    await catalogRepo.getEffectiveCatalog();

    const alphabet = 'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをん';
    const manyArticles = Array.from({ length: 45 }, (_, i) => {
      let state = (i + 1) * 2654435761;
      let suffix = '';
      for (let c = 0; c < 14; c += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        suffix += alphabet[state % alphabet.length];
      }
      return makeSampleArticle({
        id: `page-${i}`,
        title: `記事番号${i}_${suffix}`,
        url: `https://example.com/page/${i}`,
        publishedAt: 1_700_000_000_000 - i * 60_000,
      });
    });
    await articleRepo.upsertArticles(manyArticles);

    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo,
      articleRepo,
      settingsRepo,
      getNetworkStateFn: async () => ({ type: 'WIFI', isConnected: true }),
      syncFn: async () => ({
        fetchedFeeds: 0,
        failedFeeds: 0,
        newArticles: 0,
        newKeywordMatches: [],
      }),
      prefetchFn: async () => ({
        skippedNotWifi: false,
        prefetchedCount: 0,
        purgedCacheCount: 0,
        purgedMetadataCount: 0,
      }),
      registerBackgroundFn: async () => {},
      configureNotificationsFn: async () => {},
      remoteConfig: { catalogUrl: null, adBlockRulesUrl: null },
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <HomeScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();
    await flushEffects();

    // Initially renders 40 newest articles and footer showing 5 remaining older articles
    expect(
      extractAllText(findByTestId(root.container, 'home-load-more-footer'))
    ).toContain('残り5件');

    // Trigger FlatList onEndReached (or tap load-more footer) -> loads remaining 5 older articles
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-load-more-footer'));
    });
    expect(queryByTestId(root.container, 'home-load-more-footer')).toBeNull();
    expect(
      extractAllText(findByTestId(root.container, 'home-all-loaded-footer'))
    ).toContain('全45件');

    await act(async () => {
      root.unmount();
    });
    await flushEffects();
    close();
  });

  test('HomeScreen dims read articles with a 既読 badge and filters unread-only articles', async () => {
    const { db, close } = createInMemoryDb();
    await openDatabase(db);
    const catalogRepo = new CatalogRepository(db);
    const articleRepo = new ArticleRepository(db);
    const settingsRepo = new SettingsRepository(db);
    await catalogRepo.getEffectiveCatalog();

    await articleRepo.upsertArticles([
      makeSampleArticle({
        id: 'read-1',
        title: 'もう読み終わった既読記事',
        isRead: true,
      }),
      makeSampleArticle({
        id: 'unread-1',
        title: 'これから読む未読記事',
        isRead: false,
      }),
    ]);

    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo,
      articleRepo,
      settingsRepo,
      getNetworkStateFn: async () => ({ type: 'WIFI', isConnected: true }),
      syncFn: async () => ({
        fetchedFeeds: 0,
        failedFeeds: 0,
        newArticles: 0,
        newKeywordMatches: [],
      }),
      prefetchFn: async () => ({
        skippedNotWifi: false,
        prefetchedCount: 0,
        purgedCacheCount: 0,
        purgedMetadataCount: 0,
      }),
      registerBackgroundFn: async () => {},
      configureNotificationsFn: async () => {},
      remoteConfig: { catalogUrl: null, adBlockRulesUrl: null },
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <HomeScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();
    await flushEffects();

    // Both articles shown initially; read article has 既読 badge & dimmed card opacity
    expect(extractAllText(root.container)).toContain('もう読み終わった既読記事');
    expect(extractAllText(root.container)).toContain('これから読む未読記事');
    expect(
      extractAllText(findByTestId(root.container, 'article-read-badge-read-1'))
    ).toBe('既読');
    expect(
      queryByTestId(root.container, 'article-read-badge-unread-1')
    ).toBeNull();
    const readCard = findByTestId(root.container, 'article-card-read-1');
    expect(readCard.props.style).toEqual(
      expect.arrayContaining([expect.objectContaining({ opacity: 0.68 })])
    );

    // Open display filter sheet & toggle 未読のみ -> hides read article, keeps unread article
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-filter-menu-button'));
    });
    const unreadBtn = findByTestId(root.container, 'home-unread-filter-button');
    expect(extractAllText(unreadBtn)).toContain('未読 1件');
    await act(async () => {
      pressNode(unreadBtn);
    });
    expect(extractAllText(root.container)).not.toContain(
      'もう読み終わった既読記事'
    );
    expect(extractAllText(root.container)).toContain('これから読む未読記事');

    // Toggle off -> restores read article
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-unread-filter-button'));
    });
    expect(extractAllText(root.container)).toContain('もう読み終わった既読記事');

    await act(async () => {
      root.unmount();
    });
    await flushEffects();
    close();
  });

  test('HomeScreen bulk-marks displayed articles read via confirmation alert and supports toggling back to unread without SQLite reload', async () => {
    const { db, close } = createInMemoryDb();
    await openDatabase(db);
    const catalogRepo = new CatalogRepository(db);
    const articleRepo = new ArticleRepository(db);
    const settingsRepo = new SettingsRepository(db);
    await catalogRepo.getEffectiveCatalog();

    await articleRepo.upsertArticles([
      makeSampleArticle({
        id: 'bulk-ui-1',
        siteId: 'hamusoku',
        siteName: 'ハムスター速報',
        title: '一括既読テスト記事A',
        url: 'https://hamusoku.example/bulk-1',
        publishedAt: 2000,
        isRead: false,
      }),
      makeSampleArticle({
        id: 'bulk-ui-2',
        siteId: 'alfalfa',
        siteName: 'アルファルファモザイク',
        title: '一括既読テスト記事B',
        url: 'https://alfalfa.example/bulk-2',
        publishedAt: 1000,
        isRead: false,
      }),
    ]);

    const listSpy = jest.spyOn(articleRepo, 'listByPackAndCategory');
    const alertSpy = jest
      .spyOn(Alert, 'alert')
      .mockImplementation((_title, _msg, buttons) => {
        const confirmBtn = buttons?.find((b) => b.style !== 'cancel');
        confirmBtn?.onPress?.();
      });

    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo,
      articleRepo,
      settingsRepo,
      getNetworkStateFn: async () => ({ type: 'WIFI', isConnected: true }),
      syncFn: async () => ({
        fetchedFeeds: 0,
        failedFeeds: 0,
        newArticles: 0,
        newKeywordMatches: [],
      }),
      prefetchFn: async () => ({
        skippedNotWifi: false,
        prefetchedCount: 0,
        purgedCacheCount: 0,
        purgedMetadataCount: 0,
      }),
      registerBackgroundFn: async () => {},
      configureNotificationsFn: async () => {},
      remoteConfig: { catalogUrl: null, adBlockRulesUrl: null },
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <HomeScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();
    await flushEffects();

    // Open filter sheet to check initial unread count (2)
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-filter-menu-button'));
    });
    expect(
      extractAllText(findByTestId(root.container, 'home-unread-filter-button'))
    ).toContain('未読 2件');
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-filter-sheet-close'));
    });
    const callsBeforeBulk = listSpy.mock.calls.length;

    // Open Action sheet -> tap "表示中の未読をすべて既読" -> confirms alert -> marks both read immediately with 0 SQLite list reloads
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-action-menu-button'));
    });
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-mark-all-read-button'));
    });
    await flushEffects();

    expect(alertSpy).toHaveBeenCalledTimes(1);
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-filter-menu-button'));
    });
    expect(
      extractAllText(findByTestId(root.container, 'home-unread-filter-button'))
    ).toContain('未読 0件');
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-filter-sheet-close'));
    });
    expect(listSpy.mock.calls.length).toBe(callsBeforeBulk);
    expect((await articleRepo.getById('bulk-ui-1'))?.isRead).toBe(true);
    expect((await articleRepo.getById('bulk-ui-2'))?.isRead).toBe(true);

    // Toggle bulk-ui-1 back to unread via row action menu
    await act(async () => {
      pressNode(findByTestId(root.container, 'article-menu-button-bulk-ui-1'));
    });
    await act(async () => {
      pressNode(findByTestId(root.container, 'article-action-read-bulk-ui-1'));
    });
    await flushEffects();

    await act(async () => {
      pressNode(findByTestId(root.container, 'home-filter-menu-button'));
    });
    expect(
      extractAllText(findByTestId(root.container, 'home-unread-filter-button'))
    ).toContain('未読 1件');
    expect((await articleRepo.getById('bulk-ui-1'))?.isRead).toBe(false);
    expect(listSpy.mock.calls.length).toBe(callsBeforeBulk);

    alertSpy.mockRestore();
    listSpy.mockRestore();
    await act(async () => {
      root.unmount();
    });
    await flushEffects();
    close();
  });

  test('HomeScreen supports multi-category selection across packs, hides chevron on single-category packs, and resets via summary bar', async () => {
    const { db, close } = createInMemoryDb();
    await openDatabase(db);
    const catalogRepo = new CatalogRepository(db);
    const articleRepo = new ArticleRepository(db);
    const settingsRepo = new SettingsRepository(db);

    await settingsRepo.upsertPackSetting({
      packId: 'tech-jp',
      enabled: true,
      updatedAt: Date.now(),
    });
    await catalogRepo.getEffectiveCatalog();

    await articleRepo.upsertArticles([
      makeSampleArticle({
        id: 'multi-1',
        packId: 'matome-5ch',
        siteId: 'it-sokuhou',
        siteName: 'IT速報',
        category: 'IT・ガジェット',
        title: 'ガジェット記事',
        url: 'https://example.com/multi-1',
        publishedAt: 4000,
      }),
      makeSampleArticle({
        id: 'multi-2',
        packId: 'matome-5ch',
        siteId: 'alfalfa',
        siteName: 'アルファルファモザイク',
        category: 'ニュース・雑談',
        title: 'ニュース雑談記事',
        url: 'https://example.com/multi-2',
        publishedAt: 3000,
      }),
      makeSampleArticle({
        id: 'multi-3',
        packId: 'matome-5ch',
        siteId: 'kabumatome',
        siteName: '市況かぶ全力2階建',
        category: '経済・マネー',
        title: '経済マネー記事',
        url: 'https://example.com/multi-3',
        publishedAt: 2000,
      }),
      makeSampleArticle({
        id: 'multi-4',
        packId: 'tech-jp',
        siteId: 'zenn-trend',
        siteName: 'Zenn トレンド',
        category: '開発・技術',
        title: 'Zenn技術記事',
        url: 'https://example.com/multi-4',
        publishedAt: 5000,
      }),
    ]);

    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo,
      articleRepo,
      settingsRepo,
      getNetworkStateFn: async () => ({ type: 'WIFI', isConnected: true }),
      syncFn: async () => ({
        fetchedFeeds: 0,
        failedFeeds: 0,
        newArticles: 0,
        newKeywordMatches: [],
      }),
      prefetchFn: async () => ({
        skippedNotWifi: false,
        prefetchedCount: 0,
        purgedCacheCount: 0,
        purgedMetadataCount: 0,
      }),
      registerBackgroundFn: async () => {},
      configureNotificationsFn: async () => {},
      remoteConfig: { catalogUrl: null, adBlockRulesUrl: null },
    };

    const root = createRoot();
    await act(async () => {
      root.render(
        <AppDataProvider runtime={runtime}>
          <HomeScreen />
        </AppDataProvider>
      );
    });
    await flushEffects();
    await flushEffects();

    // Select 2 categories in matome-5ch: IT・ガジェット + 経済・マネー
    await act(async () => {
      pressNode(findByTestId(root.container, 'pack-tab-matome-5ch'));
    });
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-category-clear-all'));
    });
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-category-option-IT・ガジェット'));
      pressNode(findByTestId(root.container, 'home-category-option-経済・マネー'));
    });
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-category-apply'));
    });
    await flushEffects();

    let text = extractAllText(root.container);
    expect(text).toContain('ガジェット記事');
    expect(text).toContain('経済マネー記事');
    expect(text).not.toContain('ニュース雑談記事');
    expect(
      extractAllText(findByTestId(root.container, 'pack-tab-matome-5ch'))
    ).toContain('5chまとめ (2/5)');
    expect(
      extractAllText(findByTestId(root.container, 'home-active-filter-summary'))
    ).toContain('カテゴリ 2/5');

    // One-tap reset on summary bar restores all categories & hides summary bar
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-active-filter-reset'));
    });
    await flushEffects();
    expect(queryByTestId(root.container, 'home-active-filter-summary')).toBeNull();
    expect(extractAllText(root.container)).toContain('ニュース雑談記事');

    // Single-category pack (musubi-official) hides chevron and does not open category sheet on re-tap
    await act(async () => {
      pressNode(findByTestId(root.container, 'pack-tab-musubi-official'));
    });
    await flushEffects();
    expect(
      queryByTestId(root.container, 'pack-tab-chevron-musubi-official')
    ).toBeNull();
    await act(async () => {
      pressNode(findByTestId(root.container, 'pack-tab-musubi-official'));
    });
    expect(queryByTestId(root.container, 'home-category-sheet')).toBeNull();

    // "すべて" pack groups categories by enabled pack and allows cross-pack multi-select
    await act(async () => {
      pressNode(findByTestId(root.container, 'pack-tab-__ALL__'));
    });
    await flushEffects();
    await act(async () => {
      pressNode(findByTestId(root.container, 'pack-tab-__ALL__'));
    });
    expect(
      findByTestId(root.container, 'home-category-section-matome-5ch')
    ).toBeDefined();
    expect(
      findByTestId(root.container, 'home-category-section-tech-jp')
    ).toBeDefined();
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-category-clear-all'));
    });
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-category-option-IT・ガジェット'));
      pressNode(findByTestId(root.container, 'home-category-option-開発・技術'));
    });
    await act(async () => {
      pressNode(findByTestId(root.container, 'home-category-apply'));
    });
    await flushEffects();

    text = extractAllText(root.container);
    expect(text).toContain('ガジェット記事');
    expect(text).toContain('Zenn技術記事');
    expect(text).not.toContain('ニュース雑談記事');
    expect(text).not.toContain('経済マネー記事');

    await act(async () => {
      root.unmount();
    });
    await flushEffects();
    close();
  });

  test('All four tab screens register their scrollable ref with useScrollToTop', async () => {
    const { db, close } = createInMemoryDb();
    await openDatabase(db);
    const catalogRepo = new CatalogRepository(db);
    const articleRepo = new ArticleRepository(db);
    const settingsRepo = new SettingsRepository(db);
    await catalogRepo.getEffectiveCatalog();

    const runtime: AppRuntimeOverrides = {
      db,
      catalogRepo,
      articleRepo,
      settingsRepo,
      getNetworkStateFn: async () => ({ type: 'WIFI', isConnected: true }),
      syncFn: async () => ({
        fetchedFeeds: 0,
        failedFeeds: 0,
        newArticles: 0,
        newKeywordMatches: [],
      }),
      prefetchFn: async () => ({
        skippedNotWifi: false,
        prefetchedCount: 0,
        purgedCacheCount: 0,
        purgedMetadataCount: 0,
      }),
      registerBackgroundFn: async () => {},
      configureNotificationsFn: async () => {},
      remoteConfig: { catalogUrl: null, adBlockRulesUrl: null },
    };

    const screens = [
      { name: 'Home', element: <HomeScreen /> },
      { name: 'Pickup', element: <PickupScreen /> },
      { name: 'Bookmarks', element: <BookmarksScreen /> },
      { name: 'Sources', element: <SourcesScreen /> },
    ];

    for (const screen of screens) {
      mockUseScrollToTop.mockClear();
      const root = createRoot();
      await act(async () => {
        root.render(
          <AppDataProvider runtime={runtime}>{screen.element}</AppDataProvider>
        );
      });
      await flushEffects();

      expect(mockUseScrollToTop).toHaveBeenCalled();
      const passedRef = mockUseScrollToTop.mock.calls[0]?.[0] as
        | { current: Record<string, unknown> | null }
        | undefined;
      expect(passedRef).toBeDefined();
      expect(passedRef?.current).not.toBeNull();
      const hasScrollMethod =
        typeof passedRef?.current?.scrollToOffset === 'function' ||
        typeof passedRef?.current?.scrollTo === 'function';
      expect(hasScrollMethod).toBe(true);

      await act(async () => {
        root.unmount();
      });
      await flushEffects();
    }

    close();
  });
});
