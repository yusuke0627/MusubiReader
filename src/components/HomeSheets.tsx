import React, { useEffect, useMemo, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { PREFETCH_BATCH_SIZE_OPTIONS } from '../data/repositories/settings-repository';
import { useThemeColors } from '../theme/tokens';

const PREFETCH_BATCH_DESCRIPTIONS: Record<number, string> = {
  10: 'サクッと短時間',
  20: 'ちょい外出',
  30: 'バランス',
  50: '半日のお出かけ',
  100: '長時間・ガッツリ',
};

export interface CategorySection {
  readonly packId: string;
  readonly packName: string;
  readonly categories: readonly string[];
}

export interface DisplayFilterSheetProps {
  visible: boolean;
  unreadOnly: boolean;
  hideDuplicates: boolean;
  downloadedOnly: boolean;
  unreadInTabCount: number;
  hiddenDuplicateCount: number;
  downloadedInTabCount: number;
  hasNonDefaultFilter: boolean;
  onToggleUnreadOnly: () => void;
  onToggleHideDuplicates: () => void;
  onToggleDownloadedOnly: () => void;
  onResetFilters: () => void;
  onClose: () => void;
}

/**
 * 表示フィルターをチェック可能なリストボックス形式で切り替えるボトムシート（タップ即時反映）。
 */
export function DisplayFilterSheet({
  visible,
  unreadOnly,
  hideDuplicates,
  downloadedOnly,
  unreadInTabCount,
  hiddenDuplicateCount,
  downloadedInTabCount,
  hasNonDefaultFilter,
  onToggleUnreadOnly,
  onToggleHideDuplicates,
  onToggleDownloadedOnly,
  onResetFilters,
  onClose,
}: DisplayFilterSheetProps) {
  const colors = useThemeColors();

  const items = [
    {
      key: 'unread',
      testID: 'home-unread-filter-button',
      label: '未読のみ表示',
      description: `このタブの未読 ${unreadInTabCount}件`,
      checked: unreadOnly,
      accentBg: colors.accent,
      rowHighlight: colors.accentSoft,
      onToggle: onToggleUnreadOnly,
    },
    {
      key: 'dedupe',
      testID: 'home-dedupe-filter-button',
      label: '重複記事を除外',
      description:
        hideDuplicates && hiddenDuplicateCount > 0
          ? `同一話題の重複を非表示中（-${hiddenDuplicateCount}件）`
          : '同一話題の重複記事を自動でまとめる（デフォルトON）',
      checked: hideDuplicates,
      accentBg: colors.accent,
      rowHighlight: colors.accentSoft,
      onToggle: onToggleHideDuplicates,
    },
    {
      key: 'downloaded',
      testID: 'home-downloaded-filter-button',
      label: 'ダウンロード済みのみ',
      description: `オフライン保存済み ${downloadedInTabCount}件`,
      checked: downloadedOnly,
      accentBg: colors.badgeSuccessText,
      rowHighlight: colors.badgeSuccessBg,
      onToggle: onToggleDownloadedOnly,
    },
  ] as const;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <View style={styles.sheetOverlay}>
        <Pressable
          testID="home-filter-sheet-backdrop"
          style={styles.sheetBackdrop}
          onPress={onClose}
        />
        <View
          testID="home-filter-sheet"
          style={[
            styles.sheetContainer,
            { backgroundColor: colors.surface, borderColor: colors.border },
          ]}
        >
          <View
            style={[styles.sheetHandle, { backgroundColor: colors.border }]}
          />
          <Text style={[styles.sheetTitle, { color: colors.text }]}>
            表示フィルター
          </Text>
          <Text style={[styles.sheetSubtitle, { color: colors.textSecondary }]}>
            タップするとリスト表示へ即座に反映されます
          </Text>

          <View
            style={[
              styles.listbox,
              { borderColor: colors.border, backgroundColor: colors.background },
            ]}
          >
            {items.map((item, index) => (
              <Pressable
                key={item.key}
                testID={item.testID}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: item.checked }}
                onPress={item.onToggle}
                style={[
                  styles.checkRow,
                  index > 0 && {
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: colors.border,
                  },
                  item.checked && { backgroundColor: item.rowHighlight },
                ]}
              >
                <View
                  style={[
                    styles.checkbox,
                    item.checked
                      ? {
                          backgroundColor: item.accentBg,
                          borderColor: item.accentBg,
                        }
                      : {
                          backgroundColor: colors.surface,
                          borderColor: colors.border,
                        },
                  ]}
                >
                  {item.checked ? (
                    <Text style={styles.checkboxMark}>✓</Text>
                  ) : null}
                </View>
                <View style={styles.checkRowTextCol}>
                  <Text style={[styles.checkRowTitle, { color: colors.text }]}>
                    {item.label}
                  </Text>
                  <Text
                    style={[
                      styles.checkRowDesc,
                      { color: colors.textSecondary },
                    ]}
                  >
                    {item.description}
                  </Text>
                </View>
              </Pressable>
            ))}
          </View>

          <View style={styles.footerRow}>
            {hasNonDefaultFilter ? (
              <Pressable
                testID="home-filter-sheet-reset"
                accessibilityRole="button"
                onPress={onResetFilters}
                style={[
                  styles.footerSecondaryBtn,
                  {
                    backgroundColor: colors.surfaceSecondary,
                    borderColor: colors.border,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.footerSecondaryText,
                    { color: colors.textSecondary },
                  ]}
                >
                  デフォルトに戻す
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              testID="home-filter-sheet-close"
              accessibilityRole="button"
              onPress={onClose}
              style={[
                styles.footerPrimaryBtn,
                { backgroundColor: colors.surfaceSecondary },
              ]}
            >
              <Text style={[styles.footerCloseText, { color: colors.text }]}>
                閉じる
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

export interface HomeActionSheetProps {
  visible: boolean;
  packName: string;
  isSyncing: boolean;
  isPrefetching: boolean;
  prefetchBatchSize: number;
  unreadCount: number;
  onStartWifiDownload: () => void;
  onCancelWifiDownload: () => void;
  onSelectBatchSize: (count: number) => void;
  onMarkAllRead: () => void;
  onClose: () => void;
}

/**
 * ホーム画面のアクション（Wi-Fi DL / 件数変更 / すべて既読）を集約したボトムシート。
 */
export function HomeActionSheet({
  visible,
  packName,
  isSyncing,
  isPrefetching,
  prefetchBatchSize,
  unreadCount,
  onStartWifiDownload,
  onCancelWifiDownload,
  onSelectBatchSize,
  onMarkAllRead,
  onClose,
}: HomeActionSheetProps) {
  const colors = useThemeColors();
  const isBusy = isSyncing || isPrefetching;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <View style={styles.sheetOverlay}>
        <Pressable
          testID="home-action-sheet-backdrop"
          style={styles.sheetBackdrop}
          onPress={onClose}
        />
        <View
          testID="home-action-sheet"
          style={[
            styles.sheetContainer,
            { backgroundColor: colors.surface, borderColor: colors.border },
          ]}
        >
          <View
            style={[styles.sheetHandle, { backgroundColor: colors.border }]}
          />
          <Text style={[styles.sheetTitle, { color: colors.text }]}>
            アクション
          </Text>
          <Text style={[styles.sheetSubtitle, { color: colors.textSecondary }]}>
            {`表示中：${packName}`}
          </Text>

          {/* Wi-Fi ダウンロード */}
          <Text style={[styles.sectionLabel, { color: colors.textSecondary }]}>
            Wi-Fi ダウンロード
          </Text>
          <View
            style={[
              styles.listbox,
              { borderColor: colors.border, backgroundColor: colors.background },
            ]}
          >
            {isBusy ? (
              <Pressable
                testID="home-action-cancel-prefetch"
                accessibilityRole="button"
                onPress={onCancelWifiDownload}
                style={[
                  styles.actionRow,
                  { backgroundColor: colors.dangerSoft },
                ]}
              >
                <View style={styles.checkRowTextCol}>
                  <Text
                    style={[styles.checkRowTitle, { color: colors.danger }]}
                  >
                    {isSyncing ? '記事取得をキャンセル' : 'Wi-Fi DL をキャンセル'}
                  </Text>
                  <Text
                    style={[styles.checkRowDesc, { color: colors.danger }]}
                  >
                    実行中の処理を中止します
                  </Text>
                </View>
                <Text style={[styles.actionBadge, { color: colors.danger }]}>
                  ✕
                </Text>
              </Pressable>
            ) : (
              <Pressable
                testID="home-prefetch-button"
                accessibilityRole="button"
                onPress={onStartWifiDownload}
                style={styles.actionRow}
              >
                <View style={styles.checkRowTextCol}>
                  <Text style={[styles.checkRowTitle, { color: colors.text }]}>
                    {`Wi-Fi DL を開始（${prefetchBatchSize}件）`}
                  </Text>
                  <Text
                    style={[
                      styles.checkRowDesc,
                      { color: colors.textSecondary },
                    ]}
                  >
                    現在のパック・選択カテゴリを優先してオフライン保存
                  </Text>
                </View>
                <Text style={[styles.actionBadge, { color: colors.accent }]}>
                  実行
                </Text>
              </Pressable>
            )}

            <View
              style={[
                styles.batchSizeBlock,
                {
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderTopColor: colors.border,
                },
              ]}
            >
              <View style={styles.batchSizeHeader}>
                <Text
                  style={[
                    styles.batchSizeLabel,
                    { color: colors.textSecondary },
                  ]}
                >
                  ダウンロード件数
                </Text>
                <Text
                  style={[styles.batchSizeHint, { color: colors.textMuted }]}
                >
                  {`${prefetchBatchSize}件・${PREFETCH_BATCH_DESCRIPTIONS[prefetchBatchSize] ?? ''}`}
                </Text>
              </View>
              <View style={styles.batchSizePills}>
                {PREFETCH_BATCH_SIZE_OPTIONS.map((count) => {
                  const selected = count === prefetchBatchSize;
                  return (
                    <Pressable
                      key={count}
                      testID={`home-prefetch-count-option-${count}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => onSelectBatchSize(count)}
                      style={[
                        styles.batchPill,
                        selected
                          ? {
                              backgroundColor: colors.accent,
                              borderColor: colors.accent,
                            }
                          : {
                              backgroundColor: colors.surface,
                              borderColor: colors.border,
                            },
                      ]}
                    >
                      <Text
                        style={[
                          styles.batchPillText,
                          { color: selected ? '#FFFFFF' : colors.text },
                        ]}
                      >
                        {`${count}件`}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          </View>

          {/* 既読操作 */}
          <Text
            style={[
              styles.sectionLabel,
              styles.sectionLabelSpaced,
              { color: colors.textSecondary },
            ]}
          >
            既読操作
          </Text>
          <View
            style={[
              styles.listbox,
              { borderColor: colors.border, backgroundColor: colors.background },
            ]}
          >
            <Pressable
              testID="home-mark-all-read-button"
              accessibilityRole="button"
              accessibilityState={{ disabled: unreadCount === 0 }}
              disabled={unreadCount === 0}
              onPress={onMarkAllRead}
              style={[
                styles.actionRow,
                unreadCount === 0 && styles.actionRowDisabled,
              ]}
            >
              <View style={styles.checkRowTextCol}>
                <Text style={[styles.checkRowTitle, { color: colors.text }]}>
                  表示中の未読をすべて既読
                </Text>
                <Text
                  style={[
                    styles.checkRowDesc,
                    { color: colors.textSecondary },
                  ]}
                >
                  {unreadCount > 0
                    ? `未読 ${unreadCount}件 を確認ダイアログ後に一括既読`
                    : '現在表示中の未読記事はありません'}
                </Text>
              </View>
              <Text
                style={[
                  styles.actionBadge,
                  {
                    color:
                      unreadCount > 0 ? colors.accent : colors.textMuted,
                  },
                ]}
              >
                {unreadCount > 0 ? `${unreadCount}件` : '0件'}
              </Text>
            </Pressable>
          </View>

          <Pressable
            testID="home-action-sheet-close"
            accessibilityRole="button"
            onPress={onClose}
            style={[
              styles.singleCloseBtn,
              { backgroundColor: colors.surfaceSecondary },
            ]}
          >
            <Text style={[styles.footerCloseText, { color: colors.text }]}>
              閉じる
            </Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

export interface CategoryPickerSheetProps {
  visible: boolean;
  packName: string;
  /** パック別セクション（単一パック時は1セクション、すべてタブ時は複数セクション） */
  sections: readonly CategorySection[];
  /** true のとき各セクションにパック名ヘッダーを表示（「すべて」タブ用） */
  showSectionHeaders: boolean;
  /** 現在適用中のカテゴリ一覧（null は全選択） */
  selectedCategories: readonly string[] | null;
  /** 確定コールバック（全選択時は null を渡す） */
  onApply: (nextCategories: string[] | null) => void;
  onClose: () => void;
}

/**
 * パック内のサイトカテゴリを複数チェックボックスで選択するボトムシート。
 * ドラフト状態で選択・全選択/全解除ができ、0件選択時は適用不可にして空リスト事故を防ぎます。
 */
export function CategoryPickerSheet({
  visible,
  packName,
  sections,
  showSectionHeaders,
  selectedCategories,
  onApply,
  onClose,
}: CategoryPickerSheetProps) {
  const colors = useThemeColors();

  const allCategories = useMemo(() => {
    const list: string[] = [];
    const seen = new Set<string>();
    for (const section of sections) {
      for (const category of section.categories) {
        if (!seen.has(category)) {
          seen.add(category);
          list.push(category);
        }
      }
    }
    return list;
  }, [sections]);

  const [draftSelected, setDraftSelected] = useState<Set<string>>(
    () => new Set(selectedCategories ?? allCategories)
  );

  // シートを開くたびに現在の適用状態からドラフトを初期化する
  useEffect(() => {
    if (!visible) {
      return;
    }
    if (selectedCategories === null) {
      setDraftSelected(new Set(allCategories));
      return;
    }
    const valid = selectedCategories.filter((cat) =>
      allCategories.includes(cat)
    );
    setDraftSelected(new Set(valid.length > 0 ? valid : allCategories));
  }, [visible, selectedCategories, allCategories]);

  const selectedCount = draftSelected.size;
  const totalCount = allCategories.length;
  const isAllSelected = totalCount > 0 && selectedCount === totalCount;
  const canApply = selectedCount > 0;

  const handleToggleCategory = (category: string) => {
    setDraftSelected((prev) => {
      const next = new Set(prev);
      if (next.has(category)) {
        next.delete(category);
      } else {
        next.add(category);
      }
      return next;
    });
  };

  const handleSelectAll = () => {
    setDraftSelected(new Set(allCategories));
  };

  const handleClearAll = () => {
    setDraftSelected(new Set());
  };

  const handleApply = () => {
    if (!canApply) {
      return;
    }
    if (selectedCount >= totalCount) {
      onApply(null);
      return;
    }
    const ordered = allCategories.filter((cat) => draftSelected.has(cat));
    onApply(ordered);
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <View style={styles.sheetOverlay}>
        <Pressable
          testID="home-category-sheet-backdrop"
          style={styles.sheetBackdrop}
          onPress={onClose}
        />
        <View
          testID="home-category-sheet"
          style={[
            styles.sheetContainer,
            { backgroundColor: colors.surface, borderColor: colors.border },
          ]}
        >
          <View
            style={[styles.sheetHandle, { backgroundColor: colors.border }]}
          />
          <Text style={[styles.sheetTitle, { color: colors.text }]}>
            {`${packName} のカテゴリ`}
          </Text>
          <Text style={[styles.sheetSubtitle, { color: colors.textSecondary }]}>
            {selectedCount === 0
              ? '1つ以上のカテゴリを選択してください'
              : `選択中：${selectedCount} / ${totalCount} カテゴリ`}
          </Text>

          <View style={styles.quickSelectRow}>
            <Pressable
              testID="home-category-select-all"
              accessibilityRole="button"
              accessibilityState={{ disabled: isAllSelected }}
              disabled={isAllSelected}
              onPress={handleSelectAll}
              style={[
                styles.quickSelectBtn,
                {
                  backgroundColor: colors.surfaceSecondary,
                  borderColor: colors.border,
                  opacity: isAllSelected ? 0.5 : 1,
                },
              ]}
            >
              <Text
                style={[styles.quickSelectText, { color: colors.accentText }]}
              >
                すべて選択
              </Text>
            </Pressable>
            <Pressable
              testID="home-category-clear-all"
              accessibilityRole="button"
              accessibilityState={{ disabled: selectedCount === 0 }}
              disabled={selectedCount === 0}
              onPress={handleClearAll}
              style={[
                styles.quickSelectBtn,
                {
                  backgroundColor: colors.surfaceSecondary,
                  borderColor: colors.border,
                  opacity: selectedCount === 0 ? 0.5 : 1,
                },
              ]}
            >
              <Text
                style={[
                  styles.quickSelectText,
                  { color: colors.textSecondary },
                ]}
              >
                すべて解除
              </Text>
            </Pressable>
          </View>

          <ScrollView
            style={styles.categoryScroll}
            contentContainerStyle={styles.categoryScrollContent}
          >
            {sections.map((section, sectionIdx) => (
              <View
                key={section.packId}
                style={sectionIdx > 0 ? styles.categorySectionSpaced : undefined}
              >
                {showSectionHeaders ? (
                  <Text
                    testID={`home-category-section-${section.packId}`}
                    style={[
                      styles.sectionLabel,
                      { color: colors.textSecondary },
                    ]}
                  >
                    {section.packName}
                  </Text>
                ) : null}
                <View
                  style={[
                    styles.listbox,
                    {
                      borderColor: colors.border,
                      backgroundColor: colors.background,
                    },
                  ]}
                >
                  {section.categories.map((category, index) => {
                    const checked = draftSelected.has(category);
                    return (
                      <Pressable
                        key={`${section.packId}-${category}`}
                        testID={`home-category-option-${category}`}
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked }}
                        onPress={() => handleToggleCategory(category)}
                        style={[
                          styles.checkRowCompact,
                          index > 0 && {
                            borderTopWidth: StyleSheet.hairlineWidth,
                            borderTopColor: colors.border,
                          },
                          checked && { backgroundColor: colors.accentSoft },
                        ]}
                      >
                        <View
                          style={[
                            styles.checkbox,
                            checked
                              ? {
                                  backgroundColor: colors.accent,
                                  borderColor: colors.accent,
                                }
                              : {
                                  backgroundColor: colors.surface,
                                  borderColor: colors.border,
                                },
                          ]}
                        >
                          {checked ? (
                            <Text style={styles.checkboxMark}>✓</Text>
                          ) : null}
                        </View>
                        <Text
                          style={[
                            styles.categoryOptionText,
                            {
                              color: checked ? colors.accentText : colors.text,
                            },
                          ]}
                        >
                          {category}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ))}
          </ScrollView>

          <View style={styles.footerRow}>
            <Pressable
              testID="home-category-cancel"
              accessibilityRole="button"
              onPress={onClose}
              style={[
                styles.footerSecondaryBtn,
                {
                  backgroundColor: colors.surfaceSecondary,
                  borderColor: colors.border,
                },
              ]}
            >
              <Text style={[styles.footerCloseText, { color: colors.text }]}>
                キャンセル
              </Text>
            </Pressable>
            <Pressable
              testID="home-category-apply"
              accessibilityRole="button"
              accessibilityState={{ disabled: !canApply }}
              disabled={!canApply}
              onPress={handleApply}
              style={[
                styles.footerPrimaryBtn,
                {
                  backgroundColor: canApply
                    ? colors.accent
                    : colors.surfaceSecondary,
                  opacity: canApply ? 1 : 0.55,
                },
              ]}
            >
              <Text
                style={[
                  styles.footerApplyText,
                  { color: canApply ? '#FFFFFF' : colors.textMuted },
                ]}
              >
                {canApply ? `適用（${selectedCount}件）` : '適用'}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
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
    paddingBottom: 30,
    maxHeight: '82%',
  },
  sheetHandle: {
    width: 36,
    height: 4,
    borderRadius: 999,
    alignSelf: 'center',
    marginBottom: 12,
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
  sectionLabel: {
    fontSize: 12,
    fontWeight: '700',
    marginBottom: 6,
    marginLeft: 4,
  },
  sectionLabelSpaced: {
    marginTop: 14,
  },
  listbox: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  checkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 13,
  },
  checkRowCompact: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 11,
  },
  checkbox: {
    width: 22,
    height: 22,
    borderRadius: 6,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkboxMark: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '800',
  },
  checkRowTextCol: {
    flex: 1,
    gap: 2,
  },
  checkRowTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  checkRowDesc: {
    fontSize: 12,
    lineHeight: 16,
  },
  categoryOptionText: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 13,
  },
  actionRowDisabled: {
    opacity: 0.45,
  },
  actionBadge: {
    fontSize: 13,
    fontWeight: '700',
  },
  batchSizeBlock: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 8,
  },
  batchSizeHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  batchSizeLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
  batchSizeHint: {
    fontSize: 11,
    fontWeight: '500',
  },
  batchSizePills: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  batchPill: {
    flexGrow: 1,
    minWidth: 54,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  batchPillText: {
    fontSize: 12,
    fontWeight: '700',
  },
  quickSelectRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 10,
  },
  quickSelectBtn: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickSelectText: {
    fontSize: 13,
    fontWeight: '600',
  },
  categoryScroll: {
    maxHeight: 320,
  },
  categoryScrollContent: {
    paddingBottom: 4,
  },
  categorySectionSpaced: {
    marginTop: 12,
  },
  footerRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 14,
  },
  footerSecondaryBtn: {
    flex: 1,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  footerSecondaryText: {
    fontSize: 14,
    fontWeight: '600',
  },
  footerPrimaryBtn: {
    flex: 1,
    borderRadius: 12,
    paddingVertical: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  footerCloseText: {
    fontSize: 15,
    fontWeight: '600',
  },
  footerApplyText: {
    fontSize: 15,
    fontWeight: '700',
  },
  singleCloseBtn: {
    marginTop: 14,
    borderRadius: 12,
    paddingVertical: 13,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
