import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { ArticleRow } from '../../src/components/ArticleRow';
import { ALL_CATEGORIES, CategoryBar } from '../../src/components/CategoryBar';
import {
  ALL_PACKS_ID,
  PackSwitcher,
  type PackTabItem,
} from '../../src/components/PackSwitcher';
import { PREFETCH_BATCH_SIZE_OPTIONS } from '../../src/data/repositories/settings-repository';
import { MY_RSS_PACK_ID } from '../../src/domain/catalog-merge';
import { dedupeArticles } from '../../src/domain/dedupe';
import type { Article } from '../../src/domain/types';
import { useOpenArticle } from '../../src/hooks/use-open-article';
import { useAppData } from '../../src/state/app-context';
import { useThemeColors } from '../../src/theme/tokens';
import { perfLog, perfSpan } from '../../src/utils/perf-logger';

export const HOME_PAGE_SIZE = 40;

const PREFETCH_BATCH_DESCRIPTIONS: Record<number, string> = {
  10: 'サクッと短時間',
  20: 'ちょい外出',
  30: 'バランス',
  50: '半日のお出かけ',
  100: '長時間・ガッツリ',
};

export default function HomeScreen() {
  const colors = useThemeColors();
  const {
    isReady,
    initError,
    catalog,
    resolvedFeeds,
    packSettings,
    customFeeds,
    cacheEntries,
    networkState,
    isSyncing,
    isPrefetching,
    lastPrefetchResult,
    prefetchBatchSize,
    dataVersion,
    sessionReadIds,
    sessionUnreadIds,
    syncNow,
    syncAndPrefetchNow,
    cancelSyncAndPrefetch,
    setPrefetchBatchSize,
    listArticlesByPackAndCategory,
    listArticlesByPacksAndCategory,
    toggleArticleRead,
    markArticlesRead,
    toggleSaved,
    muteSite,
  } = useAppData();

  const availablePacks = useMemo<PackTabItem[]>(() => {
    if (!catalog) {
      return [];
    }
    const settingMap = new Map(packSettings.map((s) => [s.packId, s.enabled]));
    const items: PackTabItem[] = [{ packId: ALL_PACKS_ID, name: 'すべて' }];

    for (const pack of catalog.packs) {
      const enabled = settingMap.get(pack.packId) ?? pack.defaultEnabled;
      if (enabled) {
        items.push({ packId: pack.packId, name: pack.name });
      }
    }

    const myRssEnabled = settingMap.get(MY_RSS_PACK_ID) ?? true;
    if (myRssEnabled) {
      items.push({ packId: MY_RSS_PACK_ID, name: 'マイRSS' });
    }

    return items;
  }, [catalog, packSettings]);

  const enabledPackIds = useMemo(
    () =>
      availablePacks
        .filter((pack) => pack.packId !== ALL_PACKS_ID)
        .map((pack) => pack.packId),
    [availablePacks]
  );

  const enabledPackIdSet = useMemo(
    () => new Set(enabledPackIds),
    [enabledPackIds]
  );

  const [selectedPackId, setSelectedPackId] = useState<string>('matome-5ch');
  const [selectedCategory, setSelectedCategory] =
    useState<string>(ALL_CATEGORIES);
  const [articles, setArticles] = useState<Article[]>([]);
  const [isLoadingArticles, setIsLoadingArticles] = useState(false);
  const [isPullRefreshing, setIsPullRefreshing] = useState(false);
  const [isCountPickerOpen, setIsCountPickerOpen] = useState(false);
  const [downloadedOnly, setDownloadedOnly] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [hideDuplicates, setHideDuplicates] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [visibleCount, setVisibleCount] = useState<number>(HOME_PAGE_SIZE);
  const manualFilterOverrideRef = useRef<boolean | null>(null);
  const lastNetworkTypeRef = useRef<string | undefined>(undefined);

  const cachedIdSet = useMemo(
    () => new Set(cacheEntries.map((entry) => entry.articleId)),
    [cacheEntries]
  );

  const isNonWifi = Boolean(networkState) && networkState?.type !== 'WIFI';

  // Auto-enable downloaded-only filter on cellular/offline when cached articles exist,
  // while respecting explicit user toggles until the network type actually changes.
  useEffect(() => {
    const currentType = networkState?.type;
    if (!currentType) {
      return;
    }
    if (
      lastNetworkTypeRef.current !== undefined &&
      lastNetworkTypeRef.current !== currentType
    ) {
      manualFilterOverrideRef.current = null;
    }
    lastNetworkTypeRef.current = currentType;

    if (manualFilterOverrideRef.current !== null) {
      return;
    }

    if (currentType !== 'WIFI' && cacheEntries.length > 0) {
      setDownloadedOnly(true);
    } else if (currentType === 'WIFI') {
      setDownloadedOnly(false);
    }
  }, [networkState?.type, cacheEntries.length]);

  const downloadedInTabCount = useMemo(
    () =>
      articles.filter(
        (article) => Boolean(article.isPrefetched) || cachedIdSet.has(article.id)
      ).length,
    [articles, cachedIdSet]
  );

  const isEffectivelyRead = useCallback(
    (article: Article): boolean => {
      if (sessionReadIds.has(article.id)) {
        return true;
      }
      if (sessionUnreadIds.has(article.id)) {
        return false;
      }
      return article.isRead;
    },
    [sessionReadIds, sessionUnreadIds]
  );

  const unreadInTabCount = useMemo(
    () => articles.filter((article) => !isEffectivelyRead(article)).length,
    [articles, isEffectivelyRead]
  );

  const normalizedSearchQuery = useMemo(
    () => searchQuery.trim().toLowerCase(),
    [searchQuery]
  );

  const { baseDisplayedArticles, filteredArticles, hiddenDuplicateCount } = useMemo(() => {
    const filtered = articles.filter((article) => {
      if (
        downloadedOnly &&
        !article.isPrefetched &&
        !cachedIdSet.has(article.id)
      ) {
        return false;
      }
      if (normalizedSearchQuery) {
        const haystack = `${article.title} ${article.siteName} ${article.category}`.toLowerCase();
        if (!haystack.includes(normalizedSearchQuery)) {
          return false;
        }
      }
      return true;
    });

    if (!hideDuplicates) {
      return {
        baseDisplayedArticles: filtered,
        filteredArticles: filtered,
        hiddenDuplicateCount: 0,
      };
    }
    const doneDedupe = perfSpan('Home.dedupe', `in=${filtered.length}`);
    const deduped = dedupeArticles(filtered, { cachedIds: cachedIdSet });
    doneDedupe(`out=${deduped.articles.length} hidden=${deduped.hiddenCount}`);
    return {
      baseDisplayedArticles: deduped.articles,
      filteredArticles: filtered,
      hiddenDuplicateCount: deduped.hiddenCount,
    };
  }, [
    articles,
    downloadedOnly,
    hideDuplicates,
    cachedIdSet,
    normalizedSearchQuery,
  ]);

  const displayedArticles = useMemo(() => {
    if (!unreadOnly) {
      return baseDisplayedArticles;
    }
    return baseDisplayedArticles.filter(
      (article) => !isEffectivelyRead(article)
    );
  }, [baseDisplayedArticles, unreadOnly, isEffectivelyRead]);

  const unreadDisplayedIds = useMemo(
    () =>
      filteredArticles
        .filter((article) => !isEffectivelyRead(article))
        .map((article) => article.id),
    [filteredArticles, isEffectivelyRead]
  );

  const readExtraData = useMemo(
    () => ({ sessionReadIds, sessionUnreadIds }),
    [sessionReadIds, sessionUnreadIds]
  );

  const handleToggleRead = useCallback(
    (article: Article) => {
      void toggleArticleRead(article.id, !article.isRead);
    },
    [toggleArticleRead]
  );

  const handleMarkAllRead = useCallback(() => {
    if (unreadDisplayedIds.length === 0) {
      return;
    }
    const targetIds = unreadDisplayedIds;
    Alert.alert(
      'すべて既読にする',
      `表示中の未読記事 ${targetIds.length}件 をすべて既読にしますか？`,
      [
        { text: 'キャンセル', style: 'cancel' },
        {
          text: 'すべて既読にする',
          onPress: () => {
            void markArticlesRead(targetIds);
          },
        },
      ]
    );
  }, [unreadDisplayedIds, markArticlesRead]);

  const handleToggleDownloadedOnly = useCallback(() => {
    setDownloadedOnly((prev) => {
      const next = !prev;
      manualFilterOverrideRef.current = next;
      return next;
    });
  }, []);

  const handleToggleUnreadOnly = useCallback(() => {
    setUnreadOnly((prev) => !prev);
  }, []);

  const handleToggleHideDuplicates = useCallback(() => {
    setHideDuplicates((prev) => !prev);
  }, []);

  useEffect(() => {
    setVisibleCount(HOME_PAGE_SIZE);
  }, [
    selectedPackId,
    selectedCategory,
    downloadedOnly,
    unreadOnly,
    hideDuplicates,
    normalizedSearchQuery,
  ]);

  const visibleArticles = useMemo(
    () => displayedArticles.slice(0, visibleCount),
    [displayedArticles, visibleCount]
  );

  const remainingArticleCount = Math.max(
    0,
    displayedArticles.length - visibleArticles.length
  );
  const hasMoreArticles = remainingArticleCount > 0;

  const handleLoadMoreOlder = useCallback(() => {
    setVisibleCount((prev) =>
      prev < displayedArticles.length
        ? Math.min(displayedArticles.length, prev + HOME_PAGE_SIZE)
        : prev
    );
  }, [displayedArticles.length]);
  const handleShowAllArticles = useCallback(() => {
    manualFilterOverrideRef.current = false;
    setDownloadedOnly(false);
    setUnreadOnly(false);
  }, []);

  const handlePullRefresh = useCallback(async () => {
    setIsPullRefreshing(true);
    try {
      await syncNow();
    } finally {
      setIsPullRefreshing(false);
    }
  }, [syncNow]);

  const handleSelectBatchSize = useCallback(
    async (count: number) => {
      setIsCountPickerOpen(false);
      await setPrefetchBatchSize(count);
    },
    [setPrefetchBatchSize]
  );

  // Keep selectedPackId valid once initial catalog data is ready.
  useEffect(() => {
    if (!isReady || availablePacks.length === 0) {
      return;
    }
    const stillExists = availablePacks.some(
      (pack) => pack.packId === selectedPackId
    );
    if (!stillExists) {
      setSelectedPackId(availablePacks[0].packId);
      setSelectedCategory(ALL_CATEGORIES);
    }
  }, [isReady, availablePacks, selectedPackId]);

  const categories = useMemo<string[]>(() => {
    const seen = new Set<string>();
    const list: string[] = [ALL_CATEGORIES];
    const isAllPacks = selectedPackId === ALL_PACKS_ID;
    for (const feed of resolvedFeeds) {
      if (!feed.enabled || feed.muted) {
        continue;
      }
      if (isAllPacks) {
        if (!enabledPackIdSet.has(feed.packId)) {
          continue;
        }
      } else if (feed.packId !== selectedPackId) {
        continue;
      }
      if (feed.category && !seen.has(feed.category)) {
        seen.add(feed.category);
        list.push(feed.category);
      }
    }
    return list;
  }, [resolvedFeeds, selectedPackId, enabledPackIdSet]);

  useEffect(() => {
    if (!categories.includes(selectedCategory)) {
      setSelectedCategory(ALL_CATEGORIES);
    }
  }, [categories, selectedCategory]);

  const loadRequestIdRef = React.useRef(0);

  const loadArticles = useCallback(async () => {
    if (!isReady || initError) {
      return;
    }
    const requestId = ++loadRequestIdRef.current;
    const doneLoad = perfSpan(
      'Home.loadArticles',
      `pack=${selectedPackId} cat=${selectedCategory}`
    );
    setIsLoadingArticles(true);
    try {
      const categoryArg =
        selectedCategory === ALL_CATEGORIES ? undefined : selectedCategory;
      const items =
        selectedPackId === ALL_PACKS_ID
          ? await listArticlesByPacksAndCategory(enabledPackIds, categoryArg)
          : await listArticlesByPackAndCategory(selectedPackId, categoryArg);
      doneLoad(`rows=${items.length}`);
      if (loadRequestIdRef.current === requestId) {
        setArticles(items);
      }
    } finally {
      if (loadRequestIdRef.current === requestId) {
        setIsLoadingArticles(false);
      }
    }
  }, [
    isReady,
    initError,
    selectedPackId,
    selectedCategory,
    enabledPackIds,
    listArticlesByPackAndCategory,
    listArticlesByPacksAndCategory,
  ]);

  useEffect(() => {
    void loadArticles();
  }, [loadArticles, dataVersion]);

  const handleSelectPack = useCallback((packId: string) => {
    perfLog('Home.tapPack', packId);
    setSelectedPackId(packId);
    setSelectedCategory(ALL_CATEGORIES);
  }, []);

  const openArticle = useOpenArticle();
  const handleOpenArticle = useCallback(
    (article: Article) => {
      perfLog('Home.tapArticle', `${article.id} (${article.siteName})`);
      openArticle(article);
    },
    [openArticle]
  );

  const handleToggleSave = useCallback(
    (article: Article) => {
      void toggleSaved(article.id);
    },
    [toggleSaved]
  );

  const handleMuteSite = useCallback(
    (article: Article) => {
      const isCustom = article.packId === MY_RSS_PACK_ID;
      void muteSite(article.siteId, isCustom);
    },
    [muteSite]
  );

  const renderEmpty = () => {
    if (initError) {
      return (
        <View style={styles.emptyContainer}>
          <Text style={[styles.emptyTitle, { color: colors.danger }]}>
            データの読み込みに失敗しました
          </Text>
          <Text style={[styles.emptyText, { color: colors.textSecondary }]}>
            {initError}
          </Text>
        </View>
      );
    }

    if (!isReady || isLoadingArticles) {
      return (
        <View style={styles.emptyContainer}>
          <ActivityIndicator color={colors.accent} />
          <Text style={[styles.emptyText, { color: colors.textSecondary }]}>
            記事を読み込み中です…
          </Text>
        </View>
      );
    }

    if (selectedPackId === MY_RSS_PACK_ID && customFeeds.length === 0) {
      return (
        <View style={styles.emptyContainer}>
          <Text style={[styles.emptyTitle, { color: colors.text }]}>
            マイRSSにまだサイトがありません
          </Text>
          <Text style={[styles.emptyText, { color: colors.textSecondary }]}>
            下の「ソース・設定」タブから好きなRSSやブログを追加できます。
          </Text>
        </View>
      );
    }

    if (
      normalizedSearchQuery.length > 0 &&
      articles.length > 0 &&
      displayedArticles.length === 0
    ) {
      return (
        <View style={styles.emptyContainer}>
          <Text style={[styles.emptyTitle, { color: colors.text }]}>
            {`「${searchQuery.trim()}」に一致する記事がありません`}
          </Text>
          <Text style={[styles.emptyText, { color: colors.textSecondary }]}>
            検索ワードを変えるか、検索をクリアしてください。
          </Text>
          <Pressable
            testID="home-search-empty-clear-button"
            accessibilityRole="button"
            onPress={() => setSearchQuery('')}
            style={[styles.refreshBtn, { backgroundColor: colors.accent }]}
          >
            <Text style={styles.refreshBtnText}>検索をクリア</Text>
          </Pressable>
        </View>
      );
    }

    if (
      (downloadedOnly || unreadOnly) &&
      articles.length > 0 &&
      displayedArticles.length === 0
    ) {
      const emptyTitle =
        unreadOnly && !downloadedOnly
          ? 'このタブに未読記事がありません'
          : downloadedOnly && unreadOnly
            ? '条件に一致する記事がありません'
            : 'このタブにダウンロード済み記事がありません';
      const emptyMessage =
        unreadOnly && !downloadedOnly
          ? 'すべての記事を読み終えました。すべて表示に戻すと既読記事も確認できます。'
          : downloadedOnly && unreadOnly
            ? '未読かつダウンロード済みの記事がありません。フィルターを解除して確認できます。'
            : 'Wi-Fi接続時に「Wi-Fiダウンロード」を実行するか、すべての記事を表示してください。';
      return (
        <View style={styles.emptyContainer}>
          <Text style={[styles.emptyTitle, { color: colors.text }]}>
            {emptyTitle}
          </Text>
          <Text style={[styles.emptyText, { color: colors.textSecondary }]}>
            {emptyMessage}
          </Text>
          <Pressable
            testID="home-show-all-articles-button"
            accessibilityRole="button"
            onPress={handleShowAllArticles}
            style={[styles.refreshBtn, { backgroundColor: colors.accent }]}
          >
            <Text style={styles.refreshBtnText}>すべて表示に戻す</Text>
          </Pressable>
        </View>
      );
    }

    return (
      <View style={styles.emptyContainer}>
        <Text style={[styles.emptyTitle, { color: colors.text }]}>
          表示できる記事がまだありません
        </Text>
        <Text style={[styles.emptyText, { color: colors.textSecondary }]}>
          下に引っ張って更新するか、下のボタンから最新記事を取得できます。
        </Text>
        <Pressable
          testID="home-refresh-button"
          accessibilityRole="button"
          onPress={() => void syncNow()}
          style={[styles.refreshBtn, { backgroundColor: colors.accent }]}
        >
          <Text style={styles.refreshBtnText}>
            {isSyncing ? '更新中…' : '今すぐ更新'}
          </Text>
        </Pressable>
      </View>
    );
  };

  return (
    <View style={[styles.container, { backgroundColor: colors.background }]}>
      <PackSwitcher
        packs={availablePacks}
        selectedPackId={selectedPackId}
        onSelectPack={handleSelectPack}
      />
      <CategoryBar
        categories={categories}
        selectedCategory={selectedCategory}
        onSelectCategory={setSelectedCategory}
      />

      <View
        style={[
          styles.prefetchBar,
          { backgroundColor: colors.surface, borderBottomColor: colors.border },
        ]}
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.filterChipsScroll}
          contentContainerStyle={styles.filterChipsRow}
        >
          <Pressable
            testID="home-unread-filter-button"
            accessibilityRole="button"
            accessibilityState={{ selected: unreadOnly }}
            onPress={handleToggleUnreadOnly}
            style={[
              styles.filterChip,
              {
                backgroundColor: unreadOnly
                  ? colors.accentSoft
                  : colors.surfaceSecondary,
                borderColor: unreadOnly ? colors.accent : colors.border,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[
                styles.filterChipText,
                {
                  color: unreadOnly ? colors.accentText : colors.textSecondary,
                },
              ]}
            >
              {unreadOnly
                ? `✓ 未読のみ (${unreadInTabCount})`
                : `未読のみ (${unreadInTabCount})`}
            </Text>
          </Pressable>
          <Pressable
            testID="home-dedupe-filter-button"
            accessibilityRole="button"
            accessibilityState={{ selected: hideDuplicates }}
            onPress={handleToggleHideDuplicates}
            style={[
              styles.filterChip,
              {
                backgroundColor: hideDuplicates
                  ? colors.accentSoft
                  : colors.surfaceSecondary,
                borderColor: hideDuplicates ? colors.accent : colors.border,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[
                styles.filterChipText,
                {
                  color: hideDuplicates
                    ? colors.accentText
                    : colors.textSecondary,
                },
              ]}
            >
              {hideDuplicates
                ? hiddenDuplicateCount > 0
                  ? `✓ 重複除外 (-${hiddenDuplicateCount})`
                  : '✓ 重複除外'
                : '重複除外'}
            </Text>
          </Pressable>
          <Pressable
            testID="home-downloaded-filter-button"
            accessibilityRole="button"
            accessibilityState={{ selected: downloadedOnly }}
            onPress={handleToggleDownloadedOnly}
            style={[
              styles.filterChip,
              {
                backgroundColor: downloadedOnly
                  ? colors.badgeSuccessBg
                  : colors.surfaceSecondary,
                borderColor: downloadedOnly
                  ? colors.badgeSuccessText
                  : colors.border,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              ellipsizeMode="tail"
              style={[
                styles.filterChipText,
                {
                  color: downloadedOnly
                    ? colors.badgeSuccessText
                    : colors.textSecondary,
                },
              ]}
            >
              {downloadedOnly
                ? `✓ ダウンロード済みのみ (${downloadedInTabCount})`
                : `ダウンロード済みのみ (${downloadedInTabCount})`}
            </Text>
          </Pressable>
          <Pressable
            testID="home-mark-all-read-button"
            accessibilityRole="button"
            accessibilityState={{ disabled: unreadDisplayedIds.length === 0 }}
            disabled={unreadDisplayedIds.length === 0}
            onPress={handleMarkAllRead}
            style={[
              styles.filterChip,
              {
                backgroundColor: colors.surfaceSecondary,
                borderColor: colors.border,
                opacity: unreadDisplayedIds.length === 0 ? 0.45 : 1,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[styles.filterChipText, { color: colors.textSecondary }]}
            >
              ✓ すべて既読
            </Text>
          </Pressable>
        </ScrollView>
        {isSyncing || isPrefetching ? (
          <Pressable
            testID="home-prefetch-cancel-button"
            accessibilityRole="button"
            accessibilityLabel="取得をキャンセル"
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
            pressRetentionOffset={{ top: 16, bottom: 16, left: 16, right: 16 }}
            onPressIn={cancelSyncAndPrefetch}
            onPress={cancelSyncAndPrefetch}
            style={({ pressed }) => [
              styles.cancelActiveBtn,
              {
                backgroundColor: colors.dangerSoft,
                borderColor: colors.danger,
              },
              pressed && styles.cancelActiveBtnPressed,
            ]}
          >
            <ActivityIndicator size="small" color={colors.danger} />
            <Text
              numberOfLines={1}
              style={[styles.cancelActiveBtnText, { color: colors.danger }]}
            >
              {isSyncing ? '取得中… ✕' : 'DL中… ✕'}
            </Text>
          </Pressable>
        ) : (
          <View
            style={[
              styles.splitBtnGroup,
              { backgroundColor: colors.accent },
            ]}
          >
            <Pressable
              testID="home-prefetch-button"
              accessibilityRole="button"
              onPress={() =>
                void syncAndPrefetchNow({
                  preferredPackId:
                    selectedPackId === ALL_PACKS_ID
                      ? undefined
                      : selectedPackId,
                  preferredCategory:
                    selectedCategory === ALL_CATEGORIES
                      ? undefined
                      : selectedCategory,
                })
              }
              style={styles.splitMainBtn}
            >
              <Text numberOfLines={1} style={styles.prefetchBtnText}>
                {`Wi-Fi DL (${prefetchBatchSize}件)`}
              </Text>
            </Pressable>
            <View style={styles.splitDivider} />
            <Pressable
              testID="home-prefetch-count-picker-button"
              accessibilityRole="button"
              accessibilityLabel="Wi-Fiダウンロード件数を変更"
              hitSlop={{ top: 8, bottom: 8, right: 8, left: 2 }}
              onPress={() => setIsCountPickerOpen(true)}
              style={styles.splitChevronBtn}
            >
              <Text style={styles.splitChevronText}>▾</Text>
            </Pressable>
          </View>
        )}
      </View>

      <View
        style={[
          styles.searchBarRow,
          { backgroundColor: colors.surface, borderBottomColor: colors.border },
        ]}
      >
        <View
          style={[
            styles.searchInputWrap,
            {
              backgroundColor: colors.surfaceSecondary,
              borderColor: colors.border,
            },
          ]}
        >
          <TextInput
            testID="home-search-input"
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder="タイトル・サイト名で検索"
            placeholderTextColor={colors.textMuted}
            returnKeyType="search"
            autoCapitalize="none"
            autoCorrect={false}
            style={[styles.searchInput, { color: colors.text }]}
          />
          {searchQuery.length > 0 ? (
            <Pressable
              testID="home-search-clear-button"
              accessibilityRole="button"
              accessibilityLabel="検索をクリア"
              hitSlop={8}
              onPress={() => setSearchQuery('')}
              style={styles.searchClearBtn}
            >
              <Text style={[styles.searchClearText, { color: colors.textMuted }]}>
                ✕
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {isNonWifi && downloadedOnly ? (
        <View
          testID="home-cellular-filter-banner"
          style={[
            styles.noticeBanner,
            {
              backgroundColor: colors.badgeSuccessBg,
              borderBottomColor: colors.border,
            },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[styles.noticeBannerText, { color: colors.badgeSuccessText }]}
          >
            携帯回線中のためダウンロード済み記事を表示中（全{cacheEntries.length}件）
          </Text>
        </View>
      ) : lastPrefetchResult?.skippedNotWifi ? (
        <View
          style={[
            styles.noticeBanner,
            {
              backgroundColor: colors.surfaceSecondary,
              borderBottomColor: colors.border,
            },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[styles.noticeBannerText, { color: colors.textSecondary }]}
          >
            Wi-Fi未接続のためダウンロード待機中
          </Text>
        </View>
      ) : null}

      <FlatList
        testID="home-article-list"
        data={visibleArticles}
        extraData={readExtraData}
        keyExtractor={(item) => item.id}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={
          visibleArticles.length === 0
            ? styles.emptyListContent
            : styles.listContent
        }
        onEndReached={handleLoadMoreOlder}
        onEndReachedThreshold={0.4}
        refreshControl={
          <RefreshControl
            refreshing={isPullRefreshing}
            onRefresh={() => void handlePullRefresh()}
            tintColor={colors.accent}
          />
        }
        renderItem={({ item }) => {
          const effectiveRead = isEffectivelyRead(item);
          const resolvedArticle =
            effectiveRead !== item.isRead
              ? { ...item, isRead: effectiveRead }
              : item;
          return (
            <ArticleRow
              article={resolvedArticle}
              onPress={handleOpenArticle}
              onToggleSave={handleToggleSave}
              onToggleRead={handleToggleRead}
              onMuteSite={handleMuteSite}
            />
          );
        }}
        ListFooterComponent={
          visibleArticles.length === 0 ? undefined : hasMoreArticles ? (
            <Pressable
              testID="home-load-more-footer"
              accessibilityRole="button"
              onPress={handleLoadMoreOlder}
              style={[
                styles.listFooterBtn,
                {
                  backgroundColor: colors.surface,
                  borderColor: colors.border,
                },
              ]}
            >
              <Text
                style={[styles.listFooterBtnText, { color: colors.accentText }]}
              >
                {`さらに古い記事を読み込む（残り${remainingArticleCount}件）`}
              </Text>
            </Pressable>
          ) : displayedArticles.length > HOME_PAGE_SIZE ? (
            <View testID="home-all-loaded-footer" style={styles.listFooterDone}>
              <Text
                style={[styles.listFooterDoneText, { color: colors.textMuted }]}
              >
                {`すべての記事を表示しました（全${displayedArticles.length}件）`}
              </Text>
            </View>
          ) : undefined
        }
        ListEmptyComponent={renderEmpty}
      />

      <Modal
        visible={isCountPickerOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setIsCountPickerOpen(false)}
      >
        <View style={styles.sheetOverlay}>
          <Pressable
            testID="home-prefetch-count-backdrop"
            style={styles.sheetBackdrop}
            onPress={() => setIsCountPickerOpen(false)}
          />
          <View
            testID="home-prefetch-count-sheet"
            style={[
              styles.sheetContainer,
              { backgroundColor: colors.surface, borderColor: colors.border },
            ]}
          >
            <View
              style={[styles.sheetHandle, { backgroundColor: colors.border }]}
            />
            <Text style={[styles.sheetTitle, { color: colors.text }]}>
              Wi-Fiダウンロード件数
            </Text>
            <Text
              style={[styles.sheetSubtitle, { color: colors.textSecondary }]}
            >
              外出時間や余裕に合わせて件数を切り替えられます
            </Text>

            <View
              style={[
                styles.sheetOptions,
                { borderColor: colors.border, backgroundColor: colors.background },
              ]}
            >
              {PREFETCH_BATCH_SIZE_OPTIONS.map((count, index) => {
                const selected = count === prefetchBatchSize;
                return (
                  <Pressable
                    key={count}
                    testID={`home-prefetch-count-option-${count}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => void handleSelectBatchSize(count)}
                    style={[
                      styles.sheetOptionRow,
                      index > 0 && {
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: colors.border,
                      },
                      selected && { backgroundColor: colors.accentSoft },
                    ]}
                  >
                    <View style={styles.sheetOptionTextCol}>
                      <Text
                        style={[
                          styles.sheetOptionTitle,
                          { color: selected ? colors.accentText : colors.text },
                        ]}
                      >
                        {count}件
                      </Text>
                      <Text
                        style={[
                          styles.sheetOptionDesc,
                          {
                            color: selected
                              ? colors.accentText
                              : colors.textSecondary,
                          },
                        ]}
                      >
                        {PREFETCH_BATCH_DESCRIPTIONS[count] ?? ''}
                      </Text>
                    </View>
                    {selected ? (
                      <Text
                        style={[
                          styles.sheetCheck,
                          { color: colors.accentText },
                        ]}
                      >
                        ✓
                      </Text>
                    ) : null}
                  </Pressable>
                );
              })}
            </View>

            <Pressable
              testID="home-prefetch-count-cancel"
              accessibilityRole="button"
              onPress={() => setIsCountPickerOpen(false)}
              style={[
                styles.sheetCancelBtn,
                { backgroundColor: colors.surfaceSecondary },
              ]}
            >
              <Text style={[styles.sheetCancelText, { color: colors.text }]}>
                キャンセル
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  prefetchBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  filterChipsScroll: {
    flex: 1,
    minWidth: 0,
  },
  filterChipsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingRight: 4,
  },
  filterChip: {
    flexShrink: 0,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  filterChipText: {
    fontSize: 12,
    fontWeight: '600',
  },
  splitBtnGroup: {
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 36,
    borderRadius: 9,
    overflow: 'hidden',
  },
  splitMainBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    paddingLeft: 11,
    paddingRight: 9,
    paddingVertical: 8,
  },
  splitDivider: {
    width: StyleSheet.hairlineWidth,
    alignSelf: 'stretch',
    marginVertical: 6,
    backgroundColor: 'rgba(255, 255, 255, 0.4)',
  },
  splitChevronBtn: {
    minWidth: 42,
    paddingHorizontal: 14,
    paddingVertical: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  splitChevronText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '700',
  },
  cancelActiveBtn: {
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 36,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
  },
  cancelActiveBtnPressed: {
    opacity: 0.78,
    transform: [{ scale: 0.96 }],
  },
  cancelActiveBtnText: {
    fontSize: 12,
    fontWeight: '700',
  },
  prefetchBtnText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
  },
  searchBarRow: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  searchInputWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    minHeight: 34,
  },
  searchInput: {
    flex: 1,
    fontSize: 13,
    paddingVertical: 6,
  },
  searchClearBtn: {
    paddingLeft: 8,
    paddingVertical: 4,
  },
  searchClearText: {
    fontSize: 13,
    fontWeight: '700',
  },
  sheetOverlay: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheetBackdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: 'rgba(0, 0, 0, 0.45)',
  },
  sheetContainer: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 18,
    paddingTop: 10,
    paddingBottom: 32,
  },
  sheetHandle: {
    width: 36,
    height: 4,
    borderRadius: 999,
    alignSelf: 'center',
    marginBottom: 14,
  },
  sheetTitle: {
    fontSize: 16,
    fontWeight: '700',
    textAlign: 'center',
  },
  sheetSubtitle: {
    fontSize: 12,
    textAlign: 'center',
    marginTop: 4,
    marginBottom: 14,
  },
  sheetOptions: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  sheetOptionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 13,
  },
  sheetOptionTextCol: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 10,
  },
  sheetOptionTitle: {
    fontSize: 15,
    fontWeight: '700',
  },
  sheetOptionDesc: {
    fontSize: 12,
    fontWeight: '500',
  },
  sheetCheck: {
    fontSize: 16,
    fontWeight: '700',
  },
  sheetCancelBtn: {
    marginTop: 12,
    borderRadius: 12,
    paddingVertical: 13,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetCancelText: {
    fontSize: 15,
    fontWeight: '600',
  },
  noticeBanner: {
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderBottomWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
  },
  noticeBannerText: {
    fontSize: 11,
    fontWeight: '600',
  },
  listContent: {
    paddingVertical: 8,
  },
  listFooterBtn: {
    marginHorizontal: 14,
    marginTop: 8,
    marginBottom: 16,
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  listFooterBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
  listFooterDone: {
    paddingVertical: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  listFooterDoneText: {
    fontSize: 12,
    fontWeight: '500',
  },
  emptyListContent: {
    flexGrow: 1,
    justifyContent: 'center',
  },
  emptyContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 28,
    paddingVertical: 40,
    gap: 10,
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: '700',
    textAlign: 'center',
  },
  emptyText: {
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
  },
  refreshBtn: {
    marginTop: 6,
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 10,
  },
  refreshBtnText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
  },
});
