import { Stack, useLocalSearchParams, useRouter, type Href } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  type NativeSyntheticEvent,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  isHttpUrl,
  MusubiWebView,
  type MusubiWebViewAdPickerEvent,
  type MusubiWebViewAutoScrollEvent,
  type MusubiWebViewLoadEndEvent,
  type MusubiWebViewReaderModeEvent,
  type MusubiWebViewTranslationEvent,
} from '../../modules/musubi-webview/src';
import {
  getCustomHideSelectorsForUrl,
  normalizeAdBlockDomain,
} from '../../src/domain/adblock-rules';
import { isPrefetchCachePath } from '../../src/services/prefetch-service';
import { useColorScheme } from '@/components/useColorScheme';
import {
  READER_FONT_SIZE_OPTIONS,
  READER_LINE_HEIGHT_OPTIONS,
  type WebViewDarkModePreference,
} from '../../src/data/repositories/settings-repository';
import type { Article } from '../../src/domain/types';
import { useArticleNavigationPosition } from '../../src/hooks/use-article-navigation-position';
import { useAppData } from '../../src/state/app-context';
import {
  releaseArticleNavigationSequence,
  retainArticleNavigationSequence,
} from '../../src/state/article-navigation-sequence';
import { useThemeColors } from '../../src/theme/tokens';
import { perfLog, perfSpan } from '../../src/utils/perf-logger';

export const AUTO_SCROLL_SPEED_PRESETS = [
  { label: '0.5x', pointsPerSecond: 22 },
  { label: '1.0x', pointsPerSecond: 40 },
  { label: '1.5x', pointsPerSecond: 62 },
  { label: '2.0x', pointsPerSecond: 88 },
  { label: '2.5x', pointsPerSecond: 120 },
] as const;

function normalizeParamId(rawId: string | string[] | undefined): string {
  const value = Array.isArray(rawId) ? rawId[0] : rawId;
  return typeof value === 'string' ? value.trim() : '';
}

export default function ArticleReaderScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ id?: string | string[] }>();
  const articleId = normalizeParamId(params.id);
  const navigationPosition = useArticleNavigationPosition(articleId);
  const colorScheme = useColorScheme();
  const colors = useThemeColors();
  const insets = useSafeAreaInsets();

  const {
    isReady,
    initError,
    readerFontSize,
    readerLineHeight,
    readerModeEnabled,
    autoScrollEnabled,
    autoScrollSpeedIndex,
    webViewDarkMode,
    customAdBlockRules,
    setReaderFontSize,
    setReaderLineHeight,
    setReaderModeEnabled,
    setAutoScrollEnabled,
    setAutoScrollSpeedIndex,
    setWebViewDarkMode,
    addCustomAdBlockRule,
    getArticleById,
    getCacheEntry,
    recordArticleRead,
    recordBlockedAds,
    toggleSaved,
  } = useAppData();

  const [article, setArticle] = useState<Article | null>(null);
  const [offlineHtmlPath, setOfflineHtmlPath] = useState<string | null>(null);
  const [isLoadingArticle, setIsLoadingArticle] = useState(true);
  const [isLoadingWebView, setIsLoadingWebView] = useState(false);
  const [usedOfflineFallback, setUsedOfflineFallback] = useState(false);
  const [preferCache, setPreferCache] = useState(true);
  const [lastDurationMs, setLastDurationMs] = useState<number | null>(null);
  const [blockedCount, setBlockedCount] = useState<number | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isTogglingSave, setIsTogglingSave] = useState(false);
  const [autoScrollPausedForArticle, setAutoScrollPausedForArticle] =
    useState(false);
  const [bilingualEnabled, setBilingualEnabled] = useState(false);
  const [translationState, setTranslationState] =
    useState<MusubiWebViewTranslationEvent>({
      status: 'idle',
      translatedCount: 0,
      totalCount: 0,
    });
  const [readerModeFallbackForArticle, setReaderModeFallbackForArticle] =
    useState(false);
  const [readerModeNotice, setReaderModeNotice] = useState<string | null>(null);
  const [adPickerEnabled, setAdPickerEnabled] = useState(false);
  const [adPickerExpandTick, setAdPickerExpandTick] = useState(0);
  const [adPickerShrinkTick, setAdPickerShrinkTick] = useState(0);
  const [pickedAdTarget, setPickedAdTarget] =
    useState<MusubiWebViewAdPickerEvent | null>(null);
  const [adPickerNotice, setAdPickerNotice] = useState<string | null>(null);

  const customHideSelectors = useMemo(
    () =>
      article
        ? getCustomHideSelectorsForUrl(article.url, customAdBlockRules)
        : [],
    [article, customAdBlockRules]
  );

  const customBlockedDomains = useMemo(
    () =>
      customAdBlockRules
        .filter((rule) => rule.ruleType === 'domain')
        .map((rule) => normalizeAdBlockDomain(rule.pattern))
        .filter((domain): domain is string => Boolean(domain)),
    [customAdBlockRules]
  );

  const effectiveReaderModeEnabled =
    readerModeEnabled && !readerModeFallbackForArticle;
  const isAutoScrolling = autoScrollEnabled && !autoScrollPausedForArticle;
  const effectiveDarkMode =
    webViewDarkMode === 'on' ||
    (webViewDarkMode === 'auto' && colorScheme === 'dark');

  const handleCycleWebViewDarkMode = useCallback(() => {
    const next: WebViewDarkModePreference =
      webViewDarkMode === 'auto'
        ? 'on'
        : webViewDarkMode === 'on'
          ? 'off'
          : 'auto';
    void setWebViewDarkMode(next);
  }, [webViewDarkMode, setWebViewDarkMode]);

  const darkModeButtonLabel =
    webViewDarkMode === 'auto'
      ? '🌙 自動'
      : webViewDarkMode === 'on'
        ? '🌙 ON'
        : '☀ OFF';

  const currentSpeedPreset =
    AUTO_SCROLL_SPEED_PRESETS[autoScrollSpeedIndex] ??
    AUTO_SCROLL_SPEED_PRESETS[1];

  useEffect(() => {
    setAutoScrollPausedForArticle(false);
    setReaderModeFallbackForArticle(false);
    setReaderModeNotice(null);
    setAdPickerEnabled(false);
    setPickedAdTarget(null);
    setAdPickerNotice(null);
    setBilingualEnabled(false);
    setTranslationState({ status: 'idle', translatedCount: 0, totalCount: 0 });
  }, [articleId]);

  const handleToggleAdPicker = useCallback(() => {
    setAdPickerNotice(null);
    setAdPickerEnabled((prev) => {
      const next = !prev;
      if (!next) {
        setPickedAdTarget(null);
      }
      return next;
    });
  }, []);

  const handleAdPickerSelect = useCallback(
    (event: NativeSyntheticEvent<MusubiWebViewAdPickerEvent>) => {
      setAdPickerEnabled(true);
      setPickedAdTarget(event.nativeEvent);
    },
    []
  );

  const handleExpandAdPickerSelection = useCallback(() => {
    setAdPickerExpandTick((prev) => prev + 1);
  }, []);

  const handleShrinkAdPickerSelection = useCallback(() => {
    setAdPickerShrinkTick((prev) => prev + 1);
  }, []);

  const handleConfirmBlockPickedAd = useCallback(async () => {
    if (!pickedAdTarget || !article) {
      return;
    }
    let addedCount = 0;
    if (pickedAdTarget.domain) {
      const added = await addCustomAdBlockRule({
        ruleType: 'domain',
        pattern: pickedAdTarget.domain,
        siteHost: pickedAdTarget.siteHost,
        sampleUrl: article.url,
      });
      if (added) addedCount += 1;
    }
    if (pickedAdTarget.selector) {
      const added = await addCustomAdBlockRule({
        ruleType: 'selector',
        pattern: pickedAdTarget.selector,
        siteHost: pickedAdTarget.siteHost,
        sampleUrl: article.url,
      });
      if (added) addedCount += 1;
    }
    setAdPickerEnabled(false);
    setPickedAdTarget(null);
    setAdPickerNotice(
      addedCount > 0
        ? `🛡️ ブロックルールに ${addedCount}件学習しました`
        : '🛡️ すでに学習済みのルールです'
    );
  }, [pickedAdTarget, article, addCustomAdBlockRule]);

  const handleToggleReaderMode = useCallback(() => {
    setReaderModeNotice(null);
    if (effectiveReaderModeEnabled) {
      setReaderModeFallbackForArticle(false);
      void setReaderModeEnabled(false);
    } else {
      setReaderModeFallbackForArticle(false);
      void setReaderModeEnabled(true);
    }
  }, [effectiveReaderModeEnabled, setReaderModeEnabled]);

  const handleReaderModeStateChange = useCallback(
    (event: NativeSyntheticEvent<MusubiWebViewReaderModeEvent>) => {
      const payload = event.nativeEvent;
      if (!payload.active) {
        if (payload.fallbackReason) {
          // Only fall back for this article; preserve global readerModeEnabled for other articles.
          setReaderModeFallbackForArticle(true);
          setReaderModeNotice(
            'この記事は本文を抽出できなかったため元ページで表示しています'
          );
        }
      } else {
        setReaderModeFallbackForArticle(false);
        setReaderModeNotice(null);
      }
    },
    []
  );

  const handleToggleBilingualTranslation = useCallback(() => {
    setBilingualEnabled((prev) => {
      const next = !prev;
      if (!next) {
        setTranslationState({
          status: 'idle',
          translatedCount: 0,
          totalCount: 0,
        });
      }
      return next;
    });
  }, []);

  const handleTranslationStateChange = useCallback(
    (event: NativeSyntheticEvent<MusubiWebViewTranslationEvent>) => {
      const next = event.nativeEvent;
      setTranslationState(next);
      if (next.status === 'unsupported' || next.status === 'error') {
        setBilingualEnabled(false);
      }
    },
    []
  );

  const handleToggleAutoScroll = useCallback(() => {
    if (isAutoScrolling) {
      setAutoScrollPausedForArticle(false);
      void setAutoScrollEnabled(false);
    } else {
      setAutoScrollPausedForArticle(false);
      void setAutoScrollEnabled(true);
    }
  }, [isAutoScrolling, setAutoScrollEnabled]);

  const handleChangeAutoScrollSpeed = useCallback(
    (delta: -1 | 1) => {
      const next = Math.max(
        0,
        Math.min(AUTO_SCROLL_SPEED_PRESETS.length - 1, autoScrollSpeedIndex + delta)
      );
      void setAutoScrollSpeedIndex(next);
    },
    [autoScrollSpeedIndex, setAutoScrollSpeedIndex]
  );

  const handleAutoScrollStateChange = useCallback(
    (event: NativeSyntheticEvent<MusubiWebViewAutoScrollEvent>) => {
      if (!event.nativeEvent.isScrolling) {
        // Pause only for the current article (e.g. end_reached); keep global preference enabled for subsequent articles.
        setAutoScrollPausedForArticle(true);
      }
    },
    []
  );

  const recordedArticleIdRef = useRef<string | null>(null);
  const recordedBlockedArticleIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const activeArticleIdRef = useRef(articleId);
  activeArticleIdRef.current = articleId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!isReady) {
      return;
    }

    if (initError || !articleId) {
      setArticle(null);
      setOfflineHtmlPath(null);
      setIsLoadingArticle(false);
      return;
    }

    let cancelled = false;
    setIsLoadingArticle(true);
    setIsLoadingWebView(false);
    setUsedOfflineFallback(false);
    setLoadError(null);

    (async () => {
      const doneFetch = perfSpan('Reader.loadMeta', articleId);
      try {
        const [loadedArticle, cacheEntry] = await Promise.all([
          getArticleById(articleId),
          getCacheEntry(articleId),
        ]);
        doneFetch(`found=${Boolean(loadedArticle)} cached=${Boolean(cacheEntry)}`);
        if (cancelled) {
          return;
        }
        setArticle(loadedArticle);
        setOfflineHtmlPath(
          isPrefetchCachePath(cacheEntry?.localPath)
            ? cacheEntry?.localPath ?? null
            : null
        );
        setIsLoadingArticle(false);

        if (loadedArticle && recordedArticleIdRef.current !== loadedArticle.id) {
          recordedArticleIdRef.current = loadedArticle.id;
          void recordArticleRead(loadedArticle.id, loadedArticle.category).catch(
            () => {}
          );
        }
      } catch {
        if (!cancelled) {
          setArticle(null);
          setOfflineHtmlPath(null);
          setIsLoadingArticle(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    isReady,
    initError,
    articleId,
    getArticleById,
    getCacheEntry,
    recordArticleRead,
  ]);

  useEffect(() => {
    retainArticleNavigationSequence();
    return () => {
      releaseArticleNavigationSequence();
    };
  }, []);

  const handleBack = useCallback(() => {
    router.back();
  }, [router]);

  const canMoveArticles =
    Boolean(navigationPosition) &&
    !isLoadingArticle &&
    !isLoadingWebView &&
    !adPickerEnabled;

  const handleMoveArticle = useCallback(
    (targetId: string | null) => {
      if (!targetId || !canMoveArticles) {
        return;
      }
      router.replace(`/article/${targetId}` as Href);
    },
    [canMoveArticles, router]
  );

  const handleToggleSave = useCallback(async () => {
    if (!article || isTogglingSave) {
      return;
    }
    const targetId = article.id;
    setIsTogglingSave(true);
    try {
      await toggleSaved(targetId);
      const refreshed = await getArticleById(targetId);
      if (
        mountedRef.current &&
        activeArticleIdRef.current === targetId &&
        refreshed
      ) {
        setArticle(refreshed);
      }
    } catch {
      // Ignore concurrent purge or storage errors without leaving unhandled rejections.
    } finally {
      if (mountedRef.current) {
        setIsTogglingSave(false);
      }
    }
  }, [article, isTogglingSave, toggleSaved, getArticleById]);

  const handleShare = useCallback(async () => {
    if (!article) {
      return;
    }
    try {
      await Share.share({
        title: article.title,
        message: `${article.title}\n${article.url}`,
        url: article.url,
      });
    } catch {
      // Ignore share cancellation or platform share failure.
    }
  }, [article]);

  const handleOpenInSafari = useCallback(async () => {
    if (!article || !isHttpUrl(article.url)) {
      return;
    }
    try {
      await Linking.openURL(article.url);
    } catch {
      // Ignore external open failures.
    }
  }, [article]);

  const handleLoadStart = useCallback(() => {
    perfLog('Reader.webViewStart', activeArticleIdRef.current);
    setIsLoadingWebView(true);
    setLoadError(null);
  }, []);

  const handleLoadEnd = useCallback(
    (event: NativeSyntheticEvent<MusubiWebViewLoadEndEvent>) => {
      const payload = event.nativeEvent;
      perfLog(
        'Reader.webViewEnd',
        `${activeArticleIdRef.current} ok=${payload.success} ms=${payload.durationMs ?? -1}`
      );
      setIsLoadingWebView(false);
      setUsedOfflineFallback(Boolean(payload.usedOfflineFallback));
      setLastDurationMs(
        typeof payload.durationMs === 'number' ? payload.durationMs : null
      );
      if (typeof payload.blockedCount === 'number') {
        setBlockedCount(payload.blockedCount);
        const currentId = activeArticleIdRef.current;
        if (
          payload.blockedCount > 0 &&
          currentId &&
          recordedBlockedArticleIdRef.current !== currentId
        ) {
          recordedBlockedArticleIdRef.current = currentId;
          void recordBlockedAds(payload.blockedCount);
        }
      }
      if (!payload.success && payload.error) {
        setLoadError(payload.error);
      } else {
        setLoadError(null);
      }
    },
    [recordBlockedAds]
  );

  const renderHeaderNavigation = () => {
    if (!navigationPosition) {
      return null;
    }
    const previousDisabled =
      !canMoveArticles || !navigationPosition.previousId;
    const nextDisabled = !canMoveArticles || !navigationPosition.nextId;
    return (
      <View style={styles.headerNavGroup}>
        <Pressable
          testID="reader-prev-article"
          accessibilityRole="button"
          accessibilityLabel="前の記事"
          accessibilityState={{ disabled: previousDisabled }}
          disabled={previousDisabled}
          onPress={() => handleMoveArticle(navigationPosition.previousId)}
          hitSlop={6}
          style={({ pressed }) => [
            styles.headerNavBtn,
            previousDisabled ? styles.headerNavBtnDisabled : undefined,
            pressed && !previousDisabled
              ? styles.headerDarkModeBtnPressed
              : undefined,
          ]}
        >
          <Text style={[styles.headerNavBtnText, { color: colors.text }]}>‹</Text>
        </Pressable>
        <Text
          testID="reader-article-position"
          style={[styles.headerNavPosition, { color: colors.textSecondary }]}
        >
          {navigationPosition.index + 1} / {navigationPosition.total}
        </Text>
        <Pressable
          testID="reader-next-article"
          accessibilityRole="button"
          accessibilityLabel="次の記事"
          accessibilityState={{ disabled: nextDisabled }}
          disabled={nextDisabled}
          onPress={() => handleMoveArticle(navigationPosition.nextId)}
          hitSlop={6}
          style={({ pressed }) => [
            styles.headerNavBtn,
            nextDisabled ? styles.headerNavBtnDisabled : undefined,
            pressed && !nextDisabled
              ? styles.headerDarkModeBtnPressed
              : undefined,
          ]}
        >
          <Text style={[styles.headerNavBtnText, { color: colors.text }]}>›</Text>
        </Pressable>
      </View>
    );
  };

  const renderToolbar = (showArticleActions: boolean) => (
    <View
      style={[
        styles.toolbar,
        {
          backgroundColor: colors.surface,
          borderTopColor: colors.border,
          paddingBottom: Math.max(insets.bottom, 10),
        },
      ]}
    >
      <Pressable
        testID="reader-back-button"
        accessibilityRole="button"
        onPress={handleBack}
        style={[
          styles.toolbarBtn,
          showArticleActions ? styles.toolbarBtnCompact : styles.toolbarBtnFull,
          { backgroundColor: colors.surfaceSecondary },
        ]}
      >
        <Text
          numberOfLines={1}
          adjustsFontSizeToFit
          minimumFontScale={0.75}
          style={[styles.toolbarBtnText, { color: colors.text }]}
        >
          戻る
        </Text>
      </Pressable>

      {showArticleActions && article ? (
        <>
          <Pressable
            testID="reader-save-button"
            accessibilityRole="button"
            disabled={isTogglingSave}
            onPress={() => void handleToggleSave()}
            style={[
              styles.toolbarBtn,
              styles.toolbarBtnWide,
              {
                backgroundColor: article.isSaved
                  ? colors.badgeSavedBg
                  : colors.accentSoft,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.75}
              style={[
                styles.toolbarBtnText,
                {
                  color: article.isSaved
                    ? colors.badgeSavedText
                    : colors.accentText,
                },
              ]}
            >
              {article.isSaved ? '★ ブックマーク済み' : '☆ ブックマーク'}
            </Text>
          </Pressable>

          <Pressable
            testID="reader-share-button"
            accessibilityRole="button"
            onPress={() => void handleShare()}
            style={[
              styles.toolbarBtn,
              styles.toolbarBtnCompact,
              { backgroundColor: colors.surfaceSecondary },
            ]}
          >
            <Text
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.75}
              style={[styles.toolbarBtnText, { color: colors.text }]}
            >
              共有
            </Text>
          </Pressable>

          <Pressable
            testID="reader-safari-button"
            accessibilityRole="button"
            onPress={() => void handleOpenInSafari()}
            style={[
              styles.toolbarBtn,
              styles.toolbarBtnMedium,
              { backgroundColor: colors.surfaceSecondary },
            ]}
          >
            <Text
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.75}
              style={[styles.toolbarBtnText, { color: colors.text }]}
            >
              Safariで開く
            </Text>
          </Pressable>
        </>
      ) : null}
    </View>
  );

  if (!isReady || isLoadingArticle) {
    return (
      <View style={[styles.container, { backgroundColor: colors.background }]}>
        <Stack.Screen
          options={{
            title: '記事',
            headerBackTitle: '戻る',
            headerRight: () => renderHeaderNavigation(),
          }}
        />
        <View style={styles.centerBox}>
          <ActivityIndicator color={colors.accent} />
          <Text style={[styles.centerText, { color: colors.textSecondary }]}>
            記事を読み込み中です…
          </Text>
        </View>
        {renderToolbar(false)}
      </View>
    );
  }

  if (initError) {
    return (
      <View style={[styles.container, { backgroundColor: colors.background }]}>
        <Stack.Screen
          options={{
            title: '記事',
            headerBackTitle: '戻る',
            headerRight: () => renderHeaderNavigation(),
          }}
        />
        <View style={styles.centerBox}>
          <Text style={[styles.centerTitle, { color: colors.danger }]}>
            データの読み込みに失敗しました
          </Text>
          <Text style={[styles.centerText, { color: colors.textSecondary }]}>
            {initError}
          </Text>
        </View>
        {renderToolbar(false)}
      </View>
    );
  }

  if (!article) {
    return (
      <View style={[styles.container, { backgroundColor: colors.background }]}>
        <Stack.Screen
          options={{
            title: '記事',
            headerBackTitle: '戻る',
            headerRight: () => renderHeaderNavigation(),
          }}
        />
        <View testID="reader-missing-article" style={styles.centerBox}>
          <Text style={[styles.centerTitle, { color: colors.text }]}>
            記事が見つかりませんでした
          </Text>
          <Text style={[styles.centerText, { color: colors.textSecondary }]}>
            記事が削除されたか、まだ同期されていない可能性があります。
          </Text>
        </View>
        {renderToolbar(false)}
      </View>
    );
  }

  return (
    <View style={[styles.container, { backgroundColor: colors.background }]}>
      <Stack.Screen
        options={{
          title: article.siteName || '記事',
          headerBackTitle: '戻る',
          headerTransparent: false,
          headerStyle: { backgroundColor: colors.surface },
          headerTintColor: colors.text,
          headerRight: () => (
            <View style={styles.headerRight}>
              {renderHeaderNavigation()}
              <Pressable
                testID="reader-dark-mode-toggle"
                accessibilityRole="button"
                accessibilityLabel={`夜間ダークモード切替（現在: ${darkModeButtonLabel}）`}
                onPress={handleCycleWebViewDarkMode}
                hitSlop={8}
                style={({ pressed }) => [
                  styles.headerDarkModeBtn,
                  pressed ? styles.headerDarkModeBtnPressed : undefined,
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.headerDarkModeText,
                    {
                      color: effectiveDarkMode
                        ? colors.accent
                        : colors.textSecondary,
                    },
                  ]}
                >
                  {darkModeButtonLabel}
                </Text>
              </Pressable>
            </View>
          ),
        }}
      />

      {usedOfflineFallback ? (
        <View
          testID="reader-offline-indicator"
          style={[
            styles.statusBanner,
            styles.statusBannerWithAction,
            {
              backgroundColor: colors.badgeSuccessBg,
              borderBottomColor: colors.border,
            },
          ]}
        >
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={[
              styles.statusBannerText,
              styles.statusBannerTextFlex,
              { color: colors.badgeSuccessText },
            ]}
          >
            オフライン
            {lastDurationMs !== null ? `（${lastDurationMs}ms）` : ''}
            {blockedCount !== null && blockedCount > 0
              ? `・🛡️ ${blockedCount}件カット`
              : ''}
          </Text>
          <Pressable
            testID="reader-switch-online-button"
            accessibilityRole="button"
            onPress={() => setPreferCache(false)}
            style={[
              styles.bannerActionBtn,
              { backgroundColor: colors.surface },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[styles.bannerActionText, { color: colors.text }]}
            >
              オンライン表示
            </Text>
          </Pressable>
        </View>
      ) : offlineHtmlPath && !preferCache ? (
        <View
          style={[
            styles.statusBanner,
            styles.statusBannerWithAction,
            {
              backgroundColor: colors.surfaceSecondary,
              borderBottomColor: colors.border,
            },
          ]}
        >
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={[
              styles.statusBannerText,
              styles.statusBannerTextFlex,
              { color: colors.textSecondary },
            ]}
          >
            オンライン
            {lastDurationMs !== null ? `（${lastDurationMs}ms）` : ''}
            {blockedCount !== null && blockedCount > 0
              ? `・🛡️ ${blockedCount}件カット`
              : ''}
          </Text>
          <Pressable
            testID="reader-switch-cache-button"
            accessibilityRole="button"
            onPress={() => setPreferCache(true)}
            style={[
              styles.bannerActionBtn,
              { backgroundColor: colors.badgeSuccessBg },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[
                styles.bannerActionText,
                { color: colors.badgeSuccessText },
              ]}
            >
              キャッシュ表示
            </Text>
          </Pressable>
        </View>
      ) : blockedCount !== null && blockedCount > 0 ? (
        <View
          testID="reader-adblock-count-banner"
          style={[
            styles.statusBanner,
            {
              backgroundColor: colors.accentSoft,
              borderBottomColor: colors.border,
            },
          ]}
        >
          <Text style={[styles.statusBannerText, { color: colors.accentText }]}>
            {`🛡️ 広告・不要要素 ${blockedCount}件カット`}
          </Text>
        </View>
      ) : null}

      {isLoadingWebView ? (
        <View
          style={[
            styles.statusBanner,
            {
              backgroundColor: colors.accentSoft,
              borderBottomColor: colors.border,
            },
          ]}
        >
          <ActivityIndicator size="small" color={colors.accentText} />
          <Text style={[styles.statusBannerText, { color: colors.accentText }]}>
            ページを読み込み中…
          </Text>
        </View>
      ) : null}

      {loadError && !usedOfflineFallback ? (
        <View
          testID="reader-error-banner"
          style={[
            styles.statusBanner,
            {
              backgroundColor: colors.dangerSoft,
              borderBottomColor: colors.border,
            },
          ]}
        >
          <Text style={[styles.statusBannerText, { color: colors.danger }]}>
            ページの読み込みに失敗しました。通信状態を確認するか、Safariで開いてください。
          </Text>
        </View>
      ) : null}

      {translationState.error || translationState.message ? (
        <View
          testID="reader-translation-notice"
          style={[
            styles.statusBanner,
            {
              backgroundColor: translationState.error
                ? colors.dangerSoft
                : colors.accentSoft,
              borderBottomColor: colors.border,
            },
          ]}
        >
          <Text
            numberOfLines={2}
            style={[
              styles.statusBannerText,
              {
                color: translationState.error
                  ? colors.danger
                  : colors.accentText,
              },
            ]}
          >
            {translationState.error ?? translationState.message}
          </Text>
        </View>
      ) : null}

      {readerModeNotice ? (
        <View
          testID="reader-mode-notice"
          style={[
            styles.statusBanner,
            {
              backgroundColor: colors.surfaceSecondary,
              borderBottomColor: colors.border,
            },
          ]}
        >
          <Text
            numberOfLines={2}
            style={[styles.statusBannerText, { color: colors.textSecondary }]}
          >
            {readerModeNotice}
          </Text>
        </View>
      ) : null}

      {effectiveReaderModeEnabled ? (
        <View
          testID="reader-typography-bar"
          style={[
            styles.typographyBar,
            {
              backgroundColor: colors.surface,
              borderBottomColor: colors.border,
            },
          ]}
        >
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.typographyBarContent}
          >
            <Text
              style={[styles.typographyLabel, { color: colors.textSecondary }]}
            >
              文字
            </Text>
            {READER_FONT_SIZE_OPTIONS.map((opt) => {
              const selected = readerFontSize === opt.size;
              return (
                <Pressable
                  key={opt.size}
                  testID={`reader-font-size-${opt.size}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => void setReaderFontSize(opt.size)}
                  style={[
                    styles.typographyChip,
                    {
                      backgroundColor: selected
                        ? colors.accentSoft
                        : colors.surfaceSecondary,
                      borderColor: selected ? colors.accent : colors.border,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.typographyChipText,
                      {
                        color: selected
                          ? colors.accentText
                          : colors.textSecondary,
                      },
                    ]}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}

            <View
              style={[
                styles.typographyDivider,
                { backgroundColor: colors.border },
              ]}
            />

            <Text
              style={[styles.typographyLabel, { color: colors.textSecondary }]}
            >
              行間
            </Text>
            {READER_LINE_HEIGHT_OPTIONS.map((opt) => {
              const selected = Math.abs(readerLineHeight - opt.value) < 0.01;
              return (
                <Pressable
                  key={opt.value}
                  testID={`reader-line-height-${opt.value}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => void setReaderLineHeight(opt.value)}
                  style={[
                    styles.typographyChip,
                    {
                      backgroundColor: selected
                        ? colors.accentSoft
                        : colors.surfaceSecondary,
                      borderColor: selected ? colors.accent : colors.border,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.typographyChipText,
                      {
                        color: selected
                          ? colors.accentText
                          : colors.textSecondary,
                      },
                    ]}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : null}

      {adPickerNotice ? (
        <View
          testID="reader-adpicker-notice"
          style={[
            styles.statusBanner,
            {
              backgroundColor: colors.badgeSuccessBg,
              borderBottomColor: colors.border,
            },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[
              styles.statusBannerText,
              { color: colors.badgeSuccessText },
            ]}
          >
            {adPickerNotice}
          </Text>
        </View>
      ) : null}

      {adPickerEnabled ? (
        <View
          testID="reader-adpicker-panel"
          style={[
            styles.adPickerPanel,
            {
              backgroundColor: colors.surface,
              borderBottomColor: colors.danger,
            },
          ]}
        >
          {pickedAdTarget ? (
            <>
              <Text
                numberOfLines={2}
                style={[styles.adPickerSummaryText, { color: colors.text }]}
              >
                {pickedAdTarget.domain && pickedAdTarget.selector
                  ? `ドメイン: ${pickedAdTarget.domain} / セレクタ: ${pickedAdTarget.selector}`
                  : pickedAdTarget.domain
                    ? `ドメイン: ${pickedAdTarget.domain}`
                    : `セレクタ: ${pickedAdTarget.selector}`}
                {typeof pickedAdTarget.matchCount === 'number' &&
                pickedAdTarget.selector
                  ? `（ページ内 ${pickedAdTarget.matchCount}件一致）`
                  : ''}
              </Text>
              <View style={styles.adPickerActionsRow}>
                {pickedAdTarget.selector ? (
                  <Pressable
                    testID="reader-adpicker-expand"
                    accessibilityRole="button"
                    onPress={handleExpandAdPickerSelection}
                    style={[
                      styles.adPickerBtn,
                      { backgroundColor: colors.surfaceSecondary },
                    ]}
                  >
                    <Text
                      style={[styles.adPickerBtnText, { color: colors.text }]}
                    >
                      ↑ 親要素
                    </Text>
                  </Pressable>
                ) : null}
                {pickedAdTarget.canGoBack ? (
                  <Pressable
                    testID="reader-adpicker-shrink"
                    accessibilityRole="button"
                    onPress={handleShrinkAdPickerSelection}
                    style={[
                      styles.adPickerBtn,
                      { backgroundColor: colors.surfaceSecondary },
                    ]}
                  >
                    <Text
                      style={[styles.adPickerBtnText, { color: colors.text }]}
                    >
                      ↓ 戻す
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  testID="reader-adpicker-confirm"
                  accessibilityRole="button"
                  onPress={() => void handleConfirmBlockPickedAd()}
                  style={[
                    styles.adPickerBtn,
                    { backgroundColor: colors.danger },
                  ]}
                >
                  <Text style={[styles.adPickerBtnText, { color: '#FFFFFF' }]}>
                    ブロックする
                  </Text>
                </Pressable>
                <Pressable
                  testID="reader-adpicker-cancel"
                  accessibilityRole="button"
                  onPress={handleToggleAdPicker}
                  style={[
                    styles.adPickerBtn,
                    { backgroundColor: colors.surfaceSecondary },
                  ]}
                >
                  <Text
                    style={[
                      styles.adPickerBtnText,
                      { color: colors.textSecondary },
                    ]}
                  >
                    キャンセル
                  </Text>
                </Pressable>
              </View>
            </>
          ) : (
            <View style={styles.adPickerPromptRow}>
              <Text
                style={[
                  styles.adPickerSummaryText,
                  styles.statusBannerTextFlex,
                  { color: colors.text },
                ]}
              >
                🛡️ 消したい貫通広告をタップして選択してください
              </Text>
              <Pressable
                testID="reader-adpicker-cancel"
                accessibilityRole="button"
                onPress={handleToggleAdPicker}
                style={[
                  styles.adPickerBtn,
                  { backgroundColor: colors.surfaceSecondary },
                ]}
              >
                <Text
                  style={[
                    styles.adPickerBtnText,
                    { color: colors.textSecondary },
                  ]}
                >
                  終了
                </Text>
              </Pressable>
            </View>
          )}
        </View>
      ) : null}

      <View style={styles.webViewWrapper}>
        <MusubiWebView
          style={styles.webView}
          url={article.url}
          offlineHtmlPath={offlineHtmlPath}
          adBlockEnabled={true}
          preferOfflineCache={preferCache && Boolean(offlineHtmlPath)}
          autoScrollEnabled={isAutoScrolling}
          autoScrollSpeed={currentSpeedPreset.pointsPerSecond}
          bilingualTranslationEnabled={bilingualEnabled}
          readerModeEnabled={effectiveReaderModeEnabled}
          readerFontSize={readerFontSize}
          readerLineHeight={readerLineHeight}
          darkModeEnabled={effectiveDarkMode}
          adPickerEnabled={adPickerEnabled}
          adPickerExpandTick={adPickerExpandTick}
          adPickerShrinkTick={adPickerShrinkTick}
          customHideSelectors={customHideSelectors}
          customBlockedDomains={customBlockedDomains}
          onLoadStart={handleLoadStart}
          onLoadEnd={handleLoadEnd}
          onAutoScrollStateChange={handleAutoScrollStateChange}
          onTranslationStateChange={handleTranslationStateChange}
          onReaderModeStateChange={handleReaderModeStateChange}
          onAdPickerSelect={handleAdPickerSelect}
        />

        <View style={styles.leftFloatingPills}>
          <Pressable
            testID="reader-mode-toggle"
            accessibilityRole="button"
            accessibilityState={{ selected: effectiveReaderModeEnabled }}
            accessibilityLabel={
              effectiveReaderModeEnabled
                ? '元ページ表示に戻す'
                : 'すっきり表示にする'
            }
            onPress={handleToggleReaderMode}
            style={[
              styles.floatingPill,
              {
                backgroundColor: effectiveReaderModeEnabled
                  ? colors.accent
                  : colors.surface,
                borderColor: effectiveReaderModeEnabled
                  ? colors.accent
                  : colors.border,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[
                styles.autoScrollToggleText,
                { color: effectiveReaderModeEnabled ? '#FFFFFF' : colors.text },
              ]}
            >
              {effectiveReaderModeEnabled ? '📖 元ページ' : '📖 すっきり'}
            </Text>
          </Pressable>

          <Pressable
            testID="reader-bilingual-toggle"
            accessibilityRole="button"
            accessibilityState={{ selected: bilingualEnabled }}
            accessibilityLabel={
              bilingualEnabled ? '日本語対訳を解除' : '日本語対訳を表示'
            }
            onPress={handleToggleBilingualTranslation}
            style={[
              styles.floatingPill,
              {
                backgroundColor: bilingualEnabled
                  ? colors.accent
                  : colors.surface,
                borderColor: bilingualEnabled ? colors.accent : colors.border,
              },
            ]}
          >
            {bilingualEnabled && translationState.status === 'translating' ? (
              <ActivityIndicator size="small" color="#FFFFFF" />
            ) : null}
            <Text
              numberOfLines={1}
              style={[
                styles.autoScrollToggleText,
                { color: bilingualEnabled ? '#FFFFFF' : colors.text },
              ]}
            >
              {bilingualEnabled
                ? translationState.status === 'translating'
                  ? translationState.totalCount > 0
                    ? `翻訳中 ${translationState.translatedCount}/${translationState.totalCount}`
                    : '翻訳中…'
                  : '🌐 対訳中'
                : '🌐 対訳'}
            </Text>
          </Pressable>

          <Pressable
            testID="reader-adpicker-toggle"
            accessibilityRole="button"
            accessibilityState={{ selected: adPickerEnabled }}
            accessibilityLabel={
              adPickerEnabled ? '広告選択を終了' : '貫通広告を選択してブロック'
            }
            onPress={handleToggleAdPicker}
            style={[
              styles.floatingPill,
              styles.compactIconPill,
              {
                backgroundColor: adPickerEnabled
                  ? colors.danger
                  : colors.surface,
                borderColor: adPickerEnabled ? colors.danger : colors.border,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[
                styles.autoScrollToggleText,
                { color: adPickerEnabled ? '#FFFFFF' : colors.text },
              ]}
            >
              🛡️
            </Text>
          </Pressable>
        </View>

        <View
          testID="reader-autoscroll-pill"
          style={[
            styles.autoScrollPill,
            {
              backgroundColor: isAutoScrolling
                ? colors.accent
                : colors.surface,
              borderColor: isAutoScrolling ? colors.accent : colors.border,
            },
          ]}
        >
          <Pressable
            testID="reader-autoscroll-toggle"
            accessibilityRole="button"
            accessibilityLabel={
              isAutoScrolling ? '自動スクロールを停止' : '自動スクロールを開始'
            }
            onPress={handleToggleAutoScroll}
            style={styles.autoScrollToggleBtn}
          >
            <Text
              numberOfLines={1}
              style={[
                styles.autoScrollToggleText,
                { color: isAutoScrolling ? '#FFFFFF' : colors.text },
              ]}
            >
              {isAutoScrolling ? '⏸' : '▶ 自動'}
            </Text>
          </Pressable>

          {isAutoScrolling ? (
            <>
              <View style={styles.autoScrollDivider} />
              <Pressable
                testID="reader-autoscroll-slower"
                accessibilityRole="button"
                accessibilityLabel="スクロールを遅くする"
                disabled={autoScrollSpeedIndex <= 0}
                onPress={() => handleChangeAutoScrollSpeed(-1)}
                style={[
                  styles.autoScrollStepBtn,
                  autoScrollSpeedIndex <= 0 && styles.autoScrollStepDisabled,
                ]}
              >
                <Text style={styles.autoScrollStepText}>−</Text>
              </Pressable>
              <Text
                testID="reader-autoscroll-speed-label"
                style={styles.autoScrollSpeedText}
              >
                {currentSpeedPreset.label}
              </Text>
              <Pressable
                testID="reader-autoscroll-faster"
                accessibilityRole="button"
                accessibilityLabel="スクロールを速くする"
                disabled={
                  autoScrollSpeedIndex >= AUTO_SCROLL_SPEED_PRESETS.length - 1
                }
                onPress={() => handleChangeAutoScrollSpeed(1)}
                style={[
                  styles.autoScrollStepBtn,
                  autoScrollSpeedIndex >=
                    AUTO_SCROLL_SPEED_PRESETS.length - 1 &&
                    styles.autoScrollStepDisabled,
                ]}
              >
                <Text style={styles.autoScrollStepText}>＋</Text>
              </Pressable>
            </>
          ) : null}
        </View>
      </View>

      {renderToolbar(true)}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  webViewWrapper: {
    flex: 1,
    position: 'relative',
  },
  webView: {
    flex: 1,
  },
  leftFloatingPills: {
    position: 'absolute',
    left: 14,
    bottom: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  floatingPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 8,
    minHeight: 38,
    shadowColor: '#000000',
    shadowOpacity: 0.18,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 4,
  },
  typographyBar: {
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  typographyBarContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  typographyLabel: {
    fontSize: 11,
    fontWeight: '700',
    marginRight: 2,
  },
  typographyChip: {
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  typographyChipText: {
    fontSize: 12,
    fontWeight: '600',
  },
  typographyDivider: {
    width: StyleSheet.hairlineWidth,
    height: 16,
    marginHorizontal: 4,
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  headerNavGroup: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  headerNavBtn: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerNavBtnDisabled: {
    opacity: 0.35,
  },
  headerNavBtnText: {
    fontSize: 28,
    fontWeight: '600',
    lineHeight: 32,
  },
  headerNavPosition: {
    minWidth: 44,
    fontSize: 12,
    fontWeight: '700',
    textAlign: 'center',
  },
  headerDarkModeBtn: {
    minHeight: 32,
    paddingHorizontal: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerDarkModeBtnPressed: {
    opacity: 0.6,
  },
  headerDarkModeText: {
    fontSize: 13,
    fontWeight: '700',
  },
  compactIconPill: {
    paddingHorizontal: 10,
  },
  adPickerPanel: {
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderBottomWidth: 2,
    gap: 8,
  },
  adPickerPromptRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  adPickerSummaryText: {
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 17,
  },
  adPickerActionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  adPickerBtn: {
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  adPickerBtnText: {
    fontSize: 12,
    fontWeight: '700',
  },
  autoScrollPill: {
    position: 'absolute',
    right: 14,
    bottom: 14,
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 4,
    minHeight: 38,
    shadowColor: '#000000',
    shadowOpacity: 0.18,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 4,
  },
  autoScrollToggleBtn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  autoScrollToggleText: {
    fontSize: 13,
    fontWeight: '700',
  },
  autoScrollDivider: {
    width: StyleSheet.hairlineWidth,
    height: 18,
    backgroundColor: 'rgba(255, 255, 255, 0.4)',
  },
  autoScrollStepBtn: {
    minWidth: 32,
    paddingHorizontal: 8,
    paddingVertical: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  autoScrollStepDisabled: {
    opacity: 0.4,
  },
  autoScrollStepText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '700',
  },
  autoScrollSpeedText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
    minWidth: 34,
    textAlign: 'center',
  },
  statusBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  statusBannerWithAction: {
    justifyContent: 'space-between',
  },
  bannerActionBtn: {
    flexShrink: 0,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  bannerActionText: {
    fontSize: 11,
    fontWeight: '700',
  },
  statusBannerText: {
    flexShrink: 1,
    fontSize: 12,
    fontWeight: '600',
  },
  statusBannerTextFlex: {
    flex: 1,
  },
  centerBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
    gap: 10,
  },
  centerTitle: {
    fontSize: 16,
    fontWeight: '700',
    textAlign: 'center',
  },
  centerText: {
    fontSize: 13,
    lineHeight: 20,
    textAlign: 'center',
  },
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
    paddingHorizontal: 10,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  toolbarBtn: {
    minHeight: 38,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 8,
    paddingHorizontal: 6,
    borderRadius: 10,
  },
  toolbarBtnFull: {
    flex: 1,
  },
  toolbarBtnCompact: {
    flex: 0.75,
  },
  toolbarBtnMedium: {
    flex: 1.15,
  },
  toolbarBtnWide: {
    flex: 1.65,
  },
  toolbarBtnText: {
    fontSize: 12,
    fontWeight: '600',
  },
});
