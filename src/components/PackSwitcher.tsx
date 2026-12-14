import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useThemeColors } from '../theme/tokens';

export const ALL_PACKS_ID = '__ALL__';

export interface PackTabItem {
  readonly packId: string;
  readonly name: string;
  /** カテゴリが2つ以上あり、タップで複数カテゴリ絞り込みを開けるパックのみ true */
  readonly hasCategories?: boolean;
}

export interface PackCategoryBadge {
  readonly selected: number;
  readonly total: number;
}

export interface PackSwitcherProps {
  packs: readonly PackTabItem[];
  selectedPackId: string;
  /** 選択中パックでカテゴリを絞り込んでいるときの件数バッジ（全選択時は undefined） */
  selectedCategoryBadge?: PackCategoryBadge;
  onSelectPack: (packId: string) => void;
  /** 選択中パックを再タップしたときにカテゴリ複数選択シートを開く */
  onOpenCategories?: (packId: string) => void;
}

/**
 * ホーム画面上部のパック切替バー（すべて / 各パック / マイRSS）。
 * 未選択パックは1タップで切替、選択中パックを再タップすると複数カテゴリ絞り込みを開きます。
 */
export function PackSwitcher({
  packs,
  selectedPackId,
  selectedCategoryBadge,
  onSelectPack,
  onOpenCategories,
}: PackSwitcherProps) {
  const colors = useThemeColors();

  return (
    <View
      style={[
        styles.wrapper,
        { backgroundColor: colors.surface, borderBottomColor: colors.border },
      ]}
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.scrollContent}
      >
        {packs.map((pack) => {
          const isSelected = pack.packId === selectedPackId;
          const canOpenCategories = Boolean(
            isSelected && pack.hasCategories && onOpenCategories
          );
          const countLabel =
            canOpenCategories && selectedCategoryBadge
              ? ` (${selectedCategoryBadge.selected}/${selectedCategoryBadge.total})`
              : '';
          const accessibilityLabel = canOpenCategories
            ? selectedCategoryBadge
              ? `${pack.name}、カテゴリ ${selectedCategoryBadge.selected}/${selectedCategoryBadge.total} 選択中。タップでカテゴリを変更`
              : `${pack.name}。タップでカテゴリを絞り込み`
            : pack.name;

          return (
            <Pressable
              key={pack.packId}
              testID={`pack-tab-${pack.packId}`}
              accessibilityRole="tab"
              accessibilityLabel={accessibilityLabel}
              accessibilityState={{ selected: isSelected }}
              onPress={() => {
                if (canOpenCategories && onOpenCategories) {
                  onOpenCategories(pack.packId);
                  return;
                }
                onSelectPack(pack.packId);
              }}
              style={[
                styles.pill,
                {
                  backgroundColor: isSelected
                    ? colors.accent
                    : colors.surfaceSecondary,
                },
              ]}
            >
              <Text
                style={[
                  styles.pillText,
                  { color: isSelected ? '#FFFFFF' : colors.text },
                ]}
              >
                {`${pack.name}${countLabel}`}
              </Text>
              {canOpenCategories ? (
                <Text
                  testID={`pack-tab-chevron-${pack.packId}`}
                  style={styles.pillChevron}
                >
                  ▾
                </Text>
              ) : null}
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  scrollContent: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 8,
    flexDirection: 'row',
    alignItems: 'center',
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 18,
  },
  pillText: {
    fontSize: 14,
    fontWeight: '600',
  },
  pillChevron: {
    color: 'rgba(255, 255, 255, 0.9)',
    fontSize: 12,
    fontWeight: '700',
    marginLeft: 1,
  },
});
