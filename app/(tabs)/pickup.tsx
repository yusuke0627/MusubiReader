import { useScrollToTop } from 'expo-router';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { ArticleRow } from '../../src/components/ArticleRow';
import { MY_RSS_PACK_ID } from '../../src/domain/catalog-merge';
import { isInterestKeywordLongEnough } from '../../src/domain/curation';
import type { Article } from '../../src/domain/types';
import { useOpenArticle } from '../../src/hooks/use-open-article';
import { useAppData } from '../../src/state/app-context';
import { useThemeColors } from '../../src/theme/tokens';

interface PickupDisplayItem {
  article: Article;
  matchedKeywords?: string[];
}

export default function PickupScreen() {
  const colors = useThemeColors();
  const {
    isReady,
    initError,
    interestKeywords,
    dataVersion,
    sessionReadIds,
    sessionUnreadIds,
    syncNow,
    listPickupArticles,
    addInterestKeyword,
    deleteInterestKeyword,
    toggleArticleRead,
    toggleSaved,
    muteSite,
  } = useAppData();

  const listRef = useRef<FlatList<PickupDisplayItem>>(null);
  useScrollToTop(listRef);

  const [keywordDraft, setKeywordDraft] = useState('');
  const [keywordError, setKeywordError] = useState<string | null>(null);
  const [items, setItems] = useState<PickupDisplayItem[]>([]);
  const [isLoadingItems, setIsLoadingItems] = useState(false);
  const [isPullRefreshing, setIsPullRefreshing] = useState(false);

  const handlePullRefresh = useCallback(async () => {
    setIsPullRefreshing(true);
    try {
      await syncNow();
    } finally {
      setIsPullRefreshing(false);
    }
  }, [syncNow]);

  const loadRequestIdRef = React.useRef(0);

  const loadItems = useCallback(async () => {
    if (!isReady || initError) {
      return;
    }
    const requestId = ++loadRequestIdRef.current;
    setIsLoadingItems(true);
    try {
      const matched = await listPickupArticles();
      if (loadRequestIdRef.current === requestId) {
        setItems(matched);
      }
    } finally {
      if (loadRequestIdRef.current === requestId) {
        setIsLoadingItems(false);
      }
    }
  }, [isReady, initError, listPickupArticles]);

  useEffect(() => {
    void loadItems();
  }, [loadItems, dataVersion]);

  const handleAddKeyword = useCallback(async () => {
    if (!isInterestKeywordLongEnough(keywordDraft)) {
      setKeywordError('興味ワードは2文字以上で入力してください。');
      return;
    }
    const added = await addInterestKeyword(keywordDraft);
    if (added) {
      setKeywordDraft('');
      setKeywordError(null);
      return;
    }
    setKeywordError('同じ興味ワードがすでに登録されています。');
  }, [addInterestKeyword, keywordDraft]);

  const handleOpenArticle = useOpenArticle({
    getSequenceIds: () => items.map((item) => item.article.id),
  });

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

  const renderKeywordsHeader = () => (
    <View
      style={[
        styles.keywordPanel,
        { backgroundColor: colors.surface, borderBottomColor: colors.border },
      ]}
    >
      <Text style={[styles.sectionLabel, { color: colors.textSecondary }]}>
        登録中の興味ワード（全パック横断で監視）
      </Text>
      <View style={styles.inputRow}>
        <TextInput
          testID="pickup-keyword-input"
          value={keywordDraft}
          onChangeText={(text) => {
            setKeywordDraft(text);
            if (keywordError) setKeywordError(null);
          }}
          accessibilityLabel="興味ワードを追加"
          placeholder="興味ワードを追加（例: TypeScript, AI）"
          placeholderTextColor={colors.textMuted}
          returnKeyType="done"
          onSubmitEditing={() => void handleAddKeyword()}
          style={[
            styles.input,
            {
              backgroundColor: colors.background,
              borderColor: colors.border,
              color: colors.text,
            },
          ]}
        />
        <Pressable
          testID="pickup-keyword-add"
          accessibilityRole="button"
          accessibilityLabel="興味ワードを追加する"
          onPress={() => void handleAddKeyword()}
          style={[styles.addBtn, { backgroundColor: colors.accent }]}
        >
          <Text style={styles.addBtnText}>追加</Text>
        </Pressable>
      </View>

      {interestKeywords.length > 0 ? (
        <View style={styles.chipsWrap}>
          {interestKeywords.map((kw) => (
            <View
              key={kw.id}
              style={[
                styles.chip,
                {
                  backgroundColor: colors.accentSoft,
                  borderColor: colors.accent,
                },
              ]}
            >
              <Text style={[styles.chipWord, { color: colors.accentText }]}>
                {kw.word}
              </Text>
              <Pressable
                testID={`pickup-keyword-delete-${kw.id}`}
                accessibilityRole="button"
                accessibilityLabel={`${kw.word}を削除`}
                onPress={() => void deleteInterestKeyword(kw.id)}
                style={[
                  styles.chipDeleteBtn,
                  { backgroundColor: colors.surface },
                ]}
              >
                <Text
                  style={[styles.chipDeleteText, { color: colors.danger }]}
                >
                  削除
                </Text>
              </Pressable>
            </View>
          ))}
        </View>
      ) : (
        <Text style={[styles.helperText, { color: colors.textMuted }]}>
          興味ワードを追加すると、一致する新着記事を自動でピックアップします。
        </Text>
      )}
      {keywordError ? (
        <Text
          testID="pickup-keyword-error"
          style={[styles.helperText, { color: colors.danger }]}
        >
          {keywordError}
        </Text>
      ) : null}
    </View>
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
    if (!isReady || isLoadingItems) {
      return (
        <View style={styles.emptyContainer}>
          <ActivityIndicator color={colors.accent} />
          <Text style={[styles.emptyText, { color: colors.textSecondary }]}>
            記事を読み込み中です…
          </Text>
        </View>
      );
    }
    return (
      <View style={styles.emptyContainer}>
        <Text style={[styles.emptyTitle, { color: colors.text }]}>
          一致する記事がまだありません
        </Text>
        <Text style={[styles.emptyText, { color: colors.textSecondary }]}>
          興味ワードを登録すると、5chまとめ・Tech・マイRSSを横断して一致した記事が表示されます。
        </Text>
      </View>
    );
  };

  return (
    <View style={[styles.container, { backgroundColor: colors.background }]}>
      {renderKeywordsHeader()}

      <FlatList
        ref={listRef}
        testID="pickup-article-list"
        data={items}
        extraData={{ sessionReadIds, sessionUnreadIds }}
        keyExtractor={(item) => item.article.id}
        contentContainerStyle={
          items.length === 0 ? styles.emptyListContent : styles.listContent
        }
        refreshControl={
          <RefreshControl
            refreshing={isPullRefreshing}
            onRefresh={() => void handlePullRefresh()}
            tintColor={colors.accent}
          />
        }
        renderItem={({ item }) => {
          const effectiveRead = sessionReadIds.has(item.article.id)
            ? true
            : sessionUnreadIds.has(item.article.id)
              ? false
              : item.article.isRead;
          const resolvedArticle =
            effectiveRead !== item.article.isRead
              ? { ...item.article, isRead: effectiveRead }
              : item.article;
          return (
            <ArticleRow
              article={resolvedArticle}
              matchedKeywords={item.matchedKeywords}
              onPress={handleOpenArticle}
              onToggleSave={handleToggleSave}
              onToggleRead={(target) =>
                void toggleArticleRead(target.id, !target.isRead, target.category)
              }
              onMuteSite={handleMuteSite}
            />
          );
        }}
        ListEmptyComponent={renderEmpty}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  keywordPanel: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
  inputRow: {
    flexDirection: 'row',
    gap: 8,
    alignItems: 'center',
  },
  input: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 14,
  },
  addBtn: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 10,
  },
  addBtnText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
  },
  chipsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingLeft: 10,
    paddingRight: 5,
    paddingVertical: 5,
    borderRadius: 16,
    borderWidth: 1,
  },
  chipWord: {
    fontSize: 13,
    fontWeight: '600',
  },
  chipDeleteBtn: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 10,
  },
  chipDeleteText: {
    fontSize: 11,
    fontWeight: '600',
  },
  helperText: {
    fontSize: 13,
    lineHeight: 18,
  },
  listContent: {
    paddingVertical: 8,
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
    gap: 8,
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
});
