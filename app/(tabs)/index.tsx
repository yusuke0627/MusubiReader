import { Tabs, useScrollToTop } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { ArticleRow } from '../../src/components/ArticleRow';
import {
  CategoryPickerSheet,
  DisplayFilterSheet,
  HomeActionSheet,
  type CategorySection,
} from '../../src/components/HomeSheets';
import {
  ALL_PACKS_ID,
  PackSwitcher,
  type PackTabItem,
} from '../../src/components/PackSwitcher';
import { MY_RSS_PACK_ID } from '../../src/domain/catalog-merge';
import { normalizeText } from '../../src/domain/curation';
import { dedupeArticles } from '../../src/domain/dedupe';
import type { Article } from '../../src/domain/types';
import { useOpenArticle } from '../../src/hooks/use-open-article';
import { useAppData } from '../../src/state/app-context';
import { useThemeColors } from '../../src/theme/tokens';
import { perfLog, perfSpan } from '../../src/utils/perf-logger';

export const HOME_PAGE_SIZE = 40;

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
    lastSyncError,
    lastPrefetchError,
    lastPrefetchResult,
    prefetchBatchSize,
    dataVersion,
    sessionReadIds,
    sessionUnreadIds,
    contentNoticeAcknowledged,
    syncNow,
    prefetchNow,
    syncAndPrefetchNow,
    cancelSyncAndPrefetch,
    acknowledgeContentNotice,
    setPrefetchBatchSize,
    listArticlesByPackAndCategory,
    listArticlesByPacksAndCategory,
    toggleArticleRead,
    markArticlesRead,
    toggleSaved,
    muteSite,
  } = useAppData();

  const enabledPackDefinitions = useMemo<
    Array<{ packId: string; name: string }>
  >(() => {
    if (!catalog) {
      return [];
    }
    const settingMap = new Map(packSettings.map((s) => [s.packId, s.enabled]));
    const items: Array<{ packId: string; name: string }> = [];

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
    () => enabledPackDefinitions.map((pack) => pack.packId),
    [enabledPackDefinitions]
  );

  const enabledPackIdSet = useMemo(
    () => new Set(enabledPackIds),
    [enabledPackIds]
  );

  // パックごとの有効カテゴリ一覧を集計する（カテゴリ1個以下のパックは ▾ 非表示）
  const categoriesByPackId = useMemo(() => {
    const map = new Map<string, string[]>();
    const allSeen = new Set<string>();
    const allList: string[] = [];

    for (const feed of resolvedFeeds) {
      if (!feed.enabled || feed.muted || !feed.category) {
        continue;
      }
      let packList = map.get(feed.packId);
      if (!packList) {
        packList = [];
        map.set(feed.packId, packList);
      }
      if (!packList.includes(feed.category)) {
        packList.push(feed.category);
      }
      if (enabledPackIdSet.has(feed.packId) && !allSeen.has(feed.category)) {
        allSeen.add(feed.category);
        allList.push(feed.category);
      }
    }
    map.set(ALL_PACKS_ID, allList);
    return map;
  }, [resolvedFeeds, enabledPackIdSet]);

  const availablePacks = useMemo<PackTabItem[]>(() => {
    if (!catalog) {
      return [];
    }
    const items: PackTabItem[] = [
      {
        packId: ALL_PACKS_ID,
        name: 'すべて',
        hasCategories: (categoriesByPackId.get(ALL_PACKS_ID)?.length ?? 0) > 1,
      },
    ];
    for (const pack of enabledPackDefinitions) {
      items.push({
        packId: pack.packId,
        name: pack.name,
        hasCategories: (categoriesByPackId.get(pack.packId)?.length ?? 0) > 1,
      });
    }
    return items;
  }, [catalog, enabledPackDefinitions, categoriesByPackId]);

  const [selectedPackId, setSelectedPackId] = useState<string>('matome-5ch');
  // null は全カテゴリ選択（絞り込みなし）を表す
  const [selectedCategories, setSelectedCategories] = useState<string[] | null>(
    null
  );
  const [articles, setArticles] = useState<Article[]>([]);
  const [isLoadingArticles, setIsLoadingArticles] = useState(false);
  const [isPullRefreshing, setIsPullRefreshing] = useState(false);
  const [isFilterSheetOpen, setIsFilterSheetOpen] = useState(false);
  const [isActionSheetOpen, setIsActionSheetOpen] = useState(false);
  const [isCategorySheetOpen, setIsCategorySheetOpen] = useState(false);
  const [downloadedOnly, setDownloadedOnly] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [hideDuplicates, setHideDuplicates] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [visibleCount, setVisibleCount] = useState<number>(HOME_PAGE_SIZE);
  const listRef = useRef<FlatList<Article>>(null);
  useScrollToTop(listRef);
  const manualFilterOverrideRef = useRef<boolean | null>(null);
  const lastNetworkTypeRef = useRef<string | undefined>(undefined);

  const selectedPackName = useMemo(
    () =>
      availablePacks.find((pack) => pack.packId === selectedPackId)?.name ??
      'すべて',
    [availablePacks, selectedPackId]
  );

  // カテゴリ選択シート用セクション（「すべて」タブではパック別にグルーピング）
  const categorySections = useMemo<CategorySection[]>(() => {
    if (selectedPackId === ALL_PACKS_ID) {
      const seen = new Set<string>();
      const sections: CategorySection[] = [];
      for (const pack of enabledPackDefinitions) {
        const packCats = categoriesByPackId.get(pack.packId) ?? [];
        const uniqueForSection: string[] = [];
        for (const cat of packCats) {
          if (!seen.has(cat)) {
            seen.add(cat);
            uniqueForSection.push(cat);
          }
        }
        if (uniqueForSection.length > 0) {
          sections.push({
            packId: pack.packId,
            packName: pack.name,
            categories: uniqueForSection,
          });
        }
      }
      return sections;
    }

    const packCats = categoriesByPackId.get(selectedPackId) ?? [];
    if (packCats.length === 0) {
      return [];
    }
    return [
      {
        packId: selectedPackId,
        packName: selectedPackName,
        categories: packCats,
      },
    ];
  }, [
    selectedPackId,
    selectedPackName,
    enabledPackDefinitions,
    categoriesByPackId,
  ]);

  const allCategories = useMemo(
    () => categorySections.flatMap((section) => [...section.categories]),
    [categorySections]
  );

  const effectiveSelectedCategories = useMemo<string[] | null>(() => {
    if (selectedCategories === null) {
      return null;
    }
    const valid = selectedCategories.filter((cat) =>
      allCategories.includes(cat)
    );
    if (valid.length === 0 || valid.length >= allCategories.length) {
      return null;
    }
    return valid;
  }, [selectedCategories, allCategories]);

  // フィード構成が変わって選択中カテゴリが無効になった場合は全選択へ正規化する
  useEffect(() => {
    if (selectedCategories === null) {
      return;
    }
    if (effectiveSelectedCategories === null) {
      setSelectedCategories(null);
    } else if (effectiveSelectedCategories.length !== selectedCategories.length) {
      setSelectedCategories(effectiveSelectedCategories);
    }
  }, [selectedCategories, effectiveSelectedCategories]);

  const isCategoryNarrowed =
    effectiveSelectedCategories !== null &&
    effectiveSelectedCategories.length > 0 &&
    effectiveSelectedCategories.length < allCategories.length;

  const selectedCategoryBadge = useMemo(
    () =>
      isCategoryNarrowed && effectiveSelectedCategories
        ? {
            selected: effectiveSelectedCategories.length,
            total: allCategories.length,
          }
        : undefined,
    [isCategoryNarrowed, effectiveSelectedCategories, allCategories.length]
  );

  const cachedIdSet = useMemo(
    () => new Set(cacheEntries.map((entry) => entry.articleId)),
    [cacheEntries]
  );

  const isNonWifi = Boolean(networkState) && networkState?.type !== 'WIFI';

  // 携帯回線・オフライン時はキャッシュ済み記事があれば自動でダウンロード済みのみ表示をONにする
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
    () => normalizeText(searchQuery),
    [searchQuery]
  );

  const { baseDisplayedArticles, filteredArticles, hiddenDuplicateCount } =
    useMemo(() => {
      const filtered = articles.filter((article) => {
        if (
          downloadedOnly &&
          !article.isPrefetched &&
          !cachedIdSet.has(article.id)
        ) {
          return false;
        }
        if (normalizedSearchQuery) {
          const haystack = normalizeText(
            `${article.title} ${article.siteName} ${article.category}`
          );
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

  // デフォルト状態から変更されている表示フィルター数（未読のみON / DL済みのみON / 重複除外OFF）
  const nonDefaultFilterCount =
    (unreadOnly ? 1 : 0) + (downloadedOnly ? 1 : 0) + (!hideDuplicates ? 1 : 0);

  const activeSummaryLabels = useMemo(() => {
    const labels: string[] = [];
    if (unreadOnly) {
      labels.push('未読のみ');
    }
    if (downloadedOnly) {
      labels.push('DL済みのみ');
    }
    if (!hideDuplicates) {
      labels.push('重複も表示');
    }
    if (isCategoryNarrowed && effectiveSelectedCategories) {
      labels.push(
        effectiveSelectedCategories.length === 1
          ? `カテゴリ: ${effectiveSelectedCategories[0]}`
          : `カテゴリ ${effectiveSelectedCategories.length}/${allCategories.length}`
      );
    }
    if (normalizedSearchQuery) {
      labels.push(`検索: ${searchQuery.trim()}`);
    }
    return labels;
  }, [
    unreadOnly,
    downloadedOnly,
    hideDuplicates,
    isCategoryNarrowed,
    effectiveSelectedCategories,
    allCategories.length,
    normalizedSearchQuery,
    searchQuery,
  ]);

  const handleToggleRead = useCallback(
    (article: Article) => {
      void toggleArticleRead(article.id, !article.isRead, article.category);
    },
    [toggleArticleRead]
  );

  const handleMarkAllRead = useCallback(() => {
    setIsActionSheetOpen(false);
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

  const handleResetDisplayFilters = useCallback(() => {
    manualFilterOverrideRef.current = false;
    setUnreadOnly(false);
    setDownloadedOnly(false);
    setHideDuplicates(true);
  }, []);

  const handleResetAllNarrowing = useCallback(() => {
    manualFilterOverrideRef.current = false;
    setUnreadOnly(false);
    setDownloadedOnly(false);
    setHideDuplicates(true);
    setSelectedCategories(null);
    setSearchQuery('');
  }, []);

  const handleStartWifiDownload = useCallback(() => {
    setIsActionSheetOpen(false);
    void syncAndPrefetchNow({
      preferredPackId:
        selectedPackId === ALL_PACKS_ID ? undefined : selectedPackId,
      preferredCategory:
        effectiveSelectedCategories?.length === 1
          ? effectiveSelectedCategories[0]
          : undefined,
      preferredCategories: effectiveSelectedCategories ?? undefined,
    });
  }, [syncAndPrefetchNow, selectedPackId, effectiveSelectedCategories]);

  const handleCancelWifiDownload = useCallback(() => {
    setIsActionSheetOpen(false);
    cancelSyncAndPrefetch();
  }, [cancelSyncAndPrefetch]);

  const handleSelectBatchSize = useCallback(
    (count: number) => {
      void setPrefetchBatchSize(count);
    },
    [setPrefetchBatchSize]
  );

  const selectedCategoriesKey = useMemo(
    () => (effectiveSelectedCategories ? effectiveSelectedCategories.join('|') : '__ALL__'),
    [effectiveSelectedCategories]
  );

  useEffect(() => {
    setVisibleCount(HOME_PAGE_SIZE);
  }, [
    selectedPackId,
    selectedCategoriesKey,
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
    setSelectedCategories(null);
    setSearchQuery('');
  }, []);

  const handlePullRefresh = useCallback(async () => {
    setIsPullRefreshing(true);
    try {
      await syncNow();
    } finally {
      setIsPullRefreshing(false);
    }
  }, [syncNow]);

  // 初期カタログ読込後に選択中パックが存在しない場合は先頭パックへフォールバックする
  useEffect(() => {
    if (!isReady || availablePacks.length === 0) {
      return;
    }
    const stillExists = availablePacks.some(
      (pack) => pack.packId === selectedPackId
    );
    if (!stillExists) {
      setSelectedPackId(availablePacks[0].packId);
      setSelectedCategories(null);
    }
  }, [isReady, availablePacks, selectedPackId]);

  const loadRequestIdRef = React.useRef(0);

  const loadArticles = useCallback(async () => {
    if (!isReady || initError) {
      return;
    }
    const requestId = ++loadRequestIdRef.current;
    const doneLoad = perfSpan(
      'Home.loadArticles',
      `pack=${selectedPackId} cats=${selectedCategoriesKey}`
    );
    setIsLoadingArticles(true);
    try {
      const categoryArg = effectiveSelectedCategories ?? undefined;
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
    selectedCategoriesKey,
    effectiveSelectedCategories,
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
    setSelectedCategories(null);
  }, []);

  const handleOpenCategories = useCallback(
    (_packId: string) => {
      if (allCategories.length <= 1) {
        return;
      }
      setIsCategorySheetOpen(true);
    },
    [allCategories.length]
  );

  const handleApplyCategories = useCallback((next: string[] | null) => {
    setSelectedCategories(next);
    setIsCategorySheetOpen(false);
  }, []);

  const openArticle = useOpenArticle({
    getSequenceIds: () => displayedArticles.map((article) => article.id),
  });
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

  const renderHeaderRight = useCallback(
    () => (
      <View style={styles.headerActions}>
        <Pressable
          testID="home-filter-menu-button"
          accessibilityRole="button"
          accessibilityLabel={
            nonDefaultFilterCount > 0
              ? `表示フィルター（${nonDefaultFilterCount}件変更中）`
              : '表示フィルター'
          }
          onPress={() => setIsFilterSheetOpen(true)}
          hitSlop={6}
          style={({ pressed }) => [
            styles.headerFilterBtn,
            nonDefaultFilterCount > 0
              ? {
                  backgroundColor: colors.accentSoft,
                  borderColor: colors.accent,
                }
              : {
                  backgroundColor: colors.surfaceSecondary,
                  borderColor: colors.border,
                },
            pressed && styles.headerBtnPressed,
          ]}
        >
          <SymbolView
            name={{
              ios: 'line.3.horizontal.decrease',
              android: 'filter_list',
              web: 'filter_list',
            }}
            tintColor={
              nonDefaultFilterCount > 0 ? colors.accentText : colors.text
            }
            size={15}
          />
          <Text
            style={[
              styles.headerFilterLabel,
              {
                color:
                  nonDefaultFilterCount > 0 ? colors.accentText : colors.text,
              },
            ]}
          >
            絞込
          </Text>
          {nonDefaultFilterCount > 0 ? (
            <View
              testID="home-filter-active-badge"
              style={[styles.headerBadge, { backgroundColor: colors.accent }]}
            >
              <Text style={styles.headerBadgeText}>
                {nonDefaultFilterCount}
              </Text>
            </View>
          ) : null}
        </Pressable>

        <Pressable
          testID="home-action-menu-button"
          accessibilityRole="button"
          accessibilityLabel="アクションメニュー"
          onPress={() => setIsActionSheetOpen(true)}
          hitSlop={6}
          style={({ pressed }) => [
            styles.headerActionBtn,
            {
              backgroundColor: colors.surfaceSecondary,
              borderColor: colors.border,
            },
            pressed && styles.headerBtnPressed,
          ]}
        >
          <SymbolView
            name={{
              ios: 'ellipsis',
              android: 'more_horiz',
              web: 'more_horiz',
            }}
            tintColor={colors.text}
            size={17}
            fallback={
              <Text style={[styles.headerMoreFallback, { color: colors.text }]}>
                ⋯
              </Text>
            }
          />
        </Pressable>
      </View>
    ),
    [colors, nonDefaultFilterCount]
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

    if (isCategoryNarrowed && articles.length === 0) {
      return (
        <View style={styles.emptyContainer}>
          <Text style={[styles.emptyTitle, { color: colors.text }]}>
            選択中のカテゴリに記事がありません
          </Text>
          <Text style={[styles.emptyText, { color: colors.textSecondary }]}>
            カテゴリの選択を変更するか、すべて表示に戻してください。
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
            : 'Wi-Fi接続時に右上のアクションメニューから「Wi-Fi DL」を実行するか、すべての記事を表示してください。';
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
      <Tabs.Screen
        options={{
          headerRight: renderHeaderRight,
        }}
      />

      <PackSwitcher
        packs={availablePacks}
        selectedPackId={selectedPackId}
        selectedCategoryBadge={selectedCategoryBadge}
        onSelectPack={handleSelectPack}
        onOpenCategories={handleOpenCategories}
      />

      {isReady && !contentNoticeAcknowledged ? (
        <View
          testID="home-content-notice"
          style={[
            styles.contentNotice,
            {
              backgroundColor: colors.surface,
              borderBottomColor: colors.border,
            },
          ]}
        >
          <Text style={[styles.contentNoticeText, { color: colors.text }]}>
            まとめサイトの記事は各サイトが公開している内容です。読みたくないサイトは非表示、話題はNGワードで除外できます。
          </Text>
          <Pressable
            testID="home-content-notice-ack"
            accessibilityRole="button"
            accessibilityLabel="注意書きを閉じる"
            onPress={() => void acknowledgeContentNotice()}
            style={[
              styles.cancelActiveBtn,
              {
                backgroundColor: colors.accentSoft,
                borderColor: colors.accent,
              },
            ]}
          >
            <Text style={[styles.cancelActiveBtnText, { color: colors.accentText }]}>
              了解
            </Text>
          </Pressable>
        </View>
      ) : null}

      {isSyncing || isPrefetching ? (
        <View
          testID="home-sync-progress-banner"
          style={[
            styles.progressBanner,
            {
              backgroundColor: colors.surface,
              borderBottomColor: colors.border,
            },
          ]}
        >
          <View style={styles.progressBannerLeft}>
            <ActivityIndicator size="small" color={colors.accent} />
            <Text
              numberOfLines={1}
              style={[styles.progressBannerText, { color: colors.text }]}
            >
              {isSyncing ? '最新記事を取得中…' : 'Wi-Fi ダウンロード中…'}
            </Text>
          </View>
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
            <Text
              numberOfLines={1}
              style={[styles.cancelActiveBtnText, { color: colors.danger }]}
            >
              キャンセル ✕
            </Text>
          </Pressable>
        </View>
      ) : lastSyncError || lastPrefetchError ? (
        <View
          testID="home-sync-error-banner"
          style={[
            styles.progressBanner,
            {
              backgroundColor: colors.dangerSoft,
              borderBottomColor: colors.border,
            },
          ]}
        >
          <Text
            numberOfLines={2}
            style={[styles.progressBannerText, { color: colors.danger }]}
          >
            {lastSyncError ?? lastPrefetchError}
          </Text>
          <Pressable
            testID="home-sync-error-retry"
            accessibilityRole="button"
            accessibilityLabel="更新を再試行"
            onPress={() =>
              void (lastSyncError ? syncNow() : prefetchNow())
            }
            style={[
              styles.cancelActiveBtn,
              {
                backgroundColor: colors.surface,
                borderColor: colors.danger,
              },
            ]}
          >
            <Text style={[styles.cancelActiveBtnText, { color: colors.danger }]}>
              再試行
            </Text>
          </Pressable>
        </View>
      ) : null}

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
            accessibilityLabel="タイトル・サイト名で検索"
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

      {activeSummaryLabels.length > 0 ? (
        <View
          testID="home-active-filter-summary"
          style={[
            styles.summaryBar,
            {
              backgroundColor: colors.surface,
              borderBottomColor: colors.border,
            },
          ]}
        >
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={[styles.summaryBarText, { color: colors.accentText }]}
          >
            {`絞り込み中：${activeSummaryLabels.join(' · ')}`}
          </Text>
          <Pressable
            testID="home-active-filter-reset"
            accessibilityRole="button"
            accessibilityLabel="絞り込みをリセット"
            onPress={handleResetAllNarrowing}
            hitSlop={8}
            style={[
              styles.summaryResetBtn,
              {
                backgroundColor: colors.surfaceSecondary,
                borderColor: colors.border,
              },
            ]}
          >
            <Text
              style={[styles.summaryResetText, { color: colors.textSecondary }]}
            >
              リセット
            </Text>
          </Pressable>
        </View>
      ) : null}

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
        ref={listRef}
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

      <DisplayFilterSheet
        visible={isFilterSheetOpen}
        unreadOnly={unreadOnly}
        hideDuplicates={hideDuplicates}
        downloadedOnly={downloadedOnly}
        unreadInTabCount={unreadInTabCount}
        hiddenDuplicateCount={hiddenDuplicateCount}
        downloadedInTabCount={downloadedInTabCount}
        hasNonDefaultFilter={nonDefaultFilterCount > 0}
        onToggleUnreadOnly={handleToggleUnreadOnly}
        onToggleHideDuplicates={handleToggleHideDuplicates}
        onToggleDownloadedOnly={handleToggleDownloadedOnly}
        onResetFilters={handleResetDisplayFilters}
        onClose={() => setIsFilterSheetOpen(false)}
      />

      <HomeActionSheet
        visible={isActionSheetOpen}
        packName={selectedPackName}
        isSyncing={isSyncing}
        isPrefetching={isPrefetching}
        prefetchBatchSize={prefetchBatchSize}
        unreadCount={unreadDisplayedIds.length}
        onStartWifiDownload={handleStartWifiDownload}
        onCancelWifiDownload={handleCancelWifiDownload}
        onSelectBatchSize={handleSelectBatchSize}
        onMarkAllRead={handleMarkAllRead}
        onClose={() => setIsActionSheetOpen(false)}
      />

      <CategoryPickerSheet
        visible={isCategorySheetOpen}
        packName={selectedPackName}
        sections={categorySections}
        showSectionHeaders={selectedPackId === ALL_PACKS_ID}
        selectedCategories={effectiveSelectedCategories}
        onApply={handleApplyCategories}
        onClose={() => setIsCategorySheetOpen(false)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginRight: 10,
  },
  headerFilterBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minHeight: 44,
    paddingHorizontal: 10,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
  },
  headerFilterLabel: {
    fontSize: 12,
    fontWeight: '700',
  },
  headerBadge: {
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    paddingHorizontal: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerBadgeText: {
    color: '#FFFFFF',
    fontSize: 10,
    fontWeight: '800',
  },
  headerActionBtn: {
    width: 44,
    minHeight: 44,
    height: 44,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerMoreFallback: {
    fontSize: 16,
    fontWeight: '700',
    lineHeight: 18,
  },
  headerBtnPressed: {
    opacity: 0.72,
  },
  contentNotice: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  contentNoticeText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  progressBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  progressBannerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  progressBannerText: {
    fontSize: 12,
    fontWeight: '600',
    flexShrink: 1,
  },
  cancelActiveBtn: {
    flexShrink: 0,
    minHeight: 44,
    minWidth: 44,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelActiveBtnPressed: {
    opacity: 0.78,
    transform: [{ scale: 0.96 }],
  },
  cancelActiveBtnText: {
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
  summaryBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  summaryBarText: {
    flex: 1,
    fontSize: 12,
    fontWeight: '600',
  },
  summaryResetBtn: {
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  summaryResetText: {
    fontSize: 11,
    fontWeight: '700',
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
