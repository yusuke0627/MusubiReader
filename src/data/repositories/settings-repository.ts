import type {
  CustomAdBlockRule,
  CustomAdBlockRuleType,
  CustomFeed,
  InterestKeyword,
  NgWord,
  UserFeedOverride,
  UserPackSetting,
} from '../../domain/types';
import type { SQLiteDatabaseLike } from '../database';
import {
  mapCustomFeedRow,
  mapFeedOverrideRow,
  mapPackSettingRow,
  queryCustomFeeds,
  queryFeedOverrides,
  queryPackSettings,
  queryWordRules,
  toSqlBool,
  type WordRuleTable,
} from './sql-helpers';

/**
 * Manages user-owned settings and curation rules: interest keywords, NG words,
 * pack toggles, per-site mute overrides, and custom RSS feeds.
 */
const PREFETCH_BATCH_SIZE_KEY = 'prefetch_batch_size';
const TOTAL_BLOCKED_ADS_KEY = 'total_blocked_ads';
const READER_FONT_SIZE_KEY = 'reader_font_size';
const READER_LINE_HEIGHT_KEY = 'reader_line_height';
const READER_MODE_ENABLED_KEY = 'reader_mode_enabled';
const AUTO_SCROLL_ENABLED_KEY = 'auto_scroll_enabled';
const AUTO_SCROLL_SPEED_INDEX_KEY = 'auto_scroll_speed_index';
const WEBVIEW_DARK_MODE_KEY = 'webview_dark_mode';
const CONTENT_NOTICE_ACKNOWLEDGED_KEY = 'content_notice_acknowledged';
export const DEFAULT_USER_PREFETCH_BATCH_SIZE = 20;
export const PREFETCH_BATCH_SIZE_OPTIONS = [10, 20, 30, 50, 100] as const;
const MIN_PREFETCH_BATCH_SIZE = 1;
const MAX_PREFETCH_BATCH_SIZE = 200;

export const DEFAULT_READER_FONT_SIZE = 17;
export const READER_FONT_SIZE_OPTIONS = [
  { label: '小', size: 14 },
  { label: '標準', size: 17 },
  { label: '大', size: 20 },
  { label: '特大', size: 23 },
] as const;
const MIN_READER_FONT_SIZE = 12;
const MAX_READER_FONT_SIZE = 28;

export const DEFAULT_READER_LINE_HEIGHT = 1.75;
export const READER_LINE_HEIGHT_OPTIONS = [
  { label: '狭', value: 1.5 },
  { label: '標準', value: 1.75 },
  { label: '広', value: 2.0 },
] as const;
const MIN_READER_LINE_HEIGHT = 1.3;
const MAX_READER_LINE_HEIGHT = 2.4;

export const DEFAULT_AUTO_SCROLL_SPEED_INDEX = 1;
const MIN_AUTO_SCROLL_SPEED_INDEX = 0;
const MAX_AUTO_SCROLL_SPEED_INDEX = 4;

export type WebViewDarkModePreference = 'auto' | 'on' | 'off';
export const DEFAULT_WEBVIEW_DARK_MODE: WebViewDarkModePreference = 'auto';

export function normalizeWebViewDarkMode(
  value: unknown
): WebViewDarkModePreference {
  if (value === 'auto' || value === 'on' || value === 'off') {
    return value;
  }
  return DEFAULT_WEBVIEW_DARK_MODE;
}

export function clampPrefetchBatchSize(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_USER_PREFETCH_BATCH_SIZE;
  }
  return Math.max(
    MIN_PREFETCH_BATCH_SIZE,
    Math.min(MAX_PREFETCH_BATCH_SIZE, Math.floor(value))
  );
}

export function clampReaderFontSize(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_READER_FONT_SIZE;
  }
  return Math.max(
    MIN_READER_FONT_SIZE,
    Math.min(MAX_READER_FONT_SIZE, Math.round(value))
  );
}

export function clampReaderLineHeight(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_READER_LINE_HEIGHT;
  }
  const rounded = Math.round(value * 100) / 100;
  return Math.max(
    MIN_READER_LINE_HEIGHT,
    Math.min(MAX_READER_LINE_HEIGHT, rounded)
  );
}

export function clampAutoScrollSpeedIndex(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_AUTO_SCROLL_SPEED_INDEX;
  }
  return Math.max(
    MIN_AUTO_SCROLL_SPEED_INDEX,
    Math.min(MAX_AUTO_SCROLL_SPEED_INDEX, Math.floor(value))
  );
}

export class SettingsRepository {
  constructor(private readonly db: SQLiteDatabaseLike) {}

  // --- interest_keywords ---

  async listInterestKeywords(): Promise<InterestKeyword[]> {
    return queryWordRules(this.db, 'interest_keywords');
  }

  async upsertInterestKeyword(keyword: InterestKeyword): Promise<void> {
    await this.upsertWordRule('interest_keywords', keyword);
  }

  async setInterestKeywordEnabled(id: string, enabled: boolean): Promise<void> {
    await this.setWordRuleEnabled('interest_keywords', id, enabled);
  }

  async deleteInterestKeyword(id: string): Promise<void> {
    await this.deleteWordRule('interest_keywords', id);
  }

  // --- ng_words ---

  async listNgWords(): Promise<NgWord[]> {
    return queryWordRules(this.db, 'ng_words');
  }

  async upsertNgWord(ngWord: NgWord): Promise<void> {
    await this.upsertWordRule('ng_words', ngWord);
  }

  async setNgWordEnabled(id: string, enabled: boolean): Promise<void> {
    await this.setWordRuleEnabled('ng_words', id, enabled);
  }

  async deleteNgWord(id: string): Promise<void> {
    await this.deleteWordRule('ng_words', id);
  }

  // --- user_pack_settings ---

  async listPackSettings(): Promise<UserPackSetting[]> {
    return queryPackSettings(this.db);
  }

  async getPackSetting(packId: string): Promise<UserPackSetting | null> {
    const row = await this.db.getFirstAsync<{
      pack_id: string;
      enabled: number;
      updated_at: number;
    }>(
      'SELECT pack_id, enabled, updated_at FROM user_pack_settings WHERE pack_id = ?',
      [packId]
    );
    return row ? mapPackSettingRow(row) : null;
  }

  async upsertPackSetting(setting: UserPackSetting): Promise<void> {
    await this.db.runAsync(
      `INSERT INTO user_pack_settings (pack_id, enabled, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(pack_id) DO UPDATE SET
         enabled = excluded.enabled,
         updated_at = excluded.updated_at`,
      [setting.packId, toSqlBool(setting.enabled), setting.updatedAt]
    );
  }

  async deletePackSetting(packId: string): Promise<void> {
    await this.db.runAsync('DELETE FROM user_pack_settings WHERE pack_id = ?', [
      packId,
    ]);
  }

  // --- user_feed_overrides ---

  async listFeedOverrides(): Promise<UserFeedOverride[]> {
    return queryFeedOverrides(this.db);
  }

  async getFeedOverride(siteId: string): Promise<UserFeedOverride | null> {
    const row = await this.db.getFirstAsync<{
      site_id: string;
      muted: number;
      updated_at: number;
    }>(
      'SELECT site_id, muted, updated_at FROM user_feed_overrides WHERE site_id = ?',
      [siteId]
    );
    return row ? mapFeedOverrideRow(row) : null;
  }

  async upsertFeedOverride(override: UserFeedOverride): Promise<void> {
    await this.db.runAsync(
      `INSERT INTO user_feed_overrides (site_id, muted, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(site_id) DO UPDATE SET
         muted = excluded.muted,
         updated_at = excluded.updated_at`,
      [override.siteId, toSqlBool(override.muted), override.updatedAt]
    );
  }

  async deleteFeedOverride(siteId: string): Promise<void> {
    await this.db.runAsync('DELETE FROM user_feed_overrides WHERE site_id = ?', [
      siteId,
    ]);
  }

  // --- custom_feeds ---

  async listCustomFeeds(): Promise<CustomFeed[]> {
    return queryCustomFeeds(this.db);
  }

  async getCustomFeed(siteId: string): Promise<CustomFeed | null> {
    const row = await this.db.getFirstAsync<{
      site_id: string;
      name: string;
      rss_url: string;
      category: string;
      muted: number;
      created_at: number;
    }>(
      'SELECT site_id, name, rss_url, category, muted, created_at FROM custom_feeds WHERE site_id = ?',
      [siteId]
    );
    return row ? mapCustomFeedRow(row) : null;
  }

  async upsertCustomFeed(feed: CustomFeed): Promise<void> {
    await this.db.runAsync(
      `INSERT INTO custom_feeds (site_id, name, rss_url, category, muted, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(site_id) DO UPDATE SET
         name = excluded.name,
         rss_url = excluded.rss_url,
         category = excluded.category,
         muted = excluded.muted`,
      [
        feed.siteId,
        feed.name,
        feed.rssUrl,
        feed.category,
        toSqlBool(feed.muted),
        feed.createdAt,
      ]
    );
  }

  async setCustomFeedMuted(siteId: string, muted: boolean): Promise<void> {
    await this.db.runAsync(
      'UPDATE custom_feeds SET muted = ? WHERE site_id = ?',
      [toSqlBool(muted), siteId]
    );
  }

  async deleteCustomFeed(siteId: string): Promise<void> {
    await this.db.runAsync('DELETE FROM custom_feeds WHERE site_id = ?', [
      siteId,
    ]);
  }

  // --- app_preferences ---

  async getPrefetchBatchSize(): Promise<number> {
    const row = await this.db.getFirstAsync<{ value: string }>(
      'SELECT value FROM app_preferences WHERE key = ?',
      [PREFETCH_BATCH_SIZE_KEY]
    );
    if (!row) {
      return DEFAULT_USER_PREFETCH_BATCH_SIZE;
    }
    const parsed = Number(row.value);
    return clampPrefetchBatchSize(parsed);
  }

  async setPrefetchBatchSize(
    count: number,
    updatedAt: number = Date.now()
  ): Promise<number> {
    const clamped = clampPrefetchBatchSize(count);
    await this.db.runAsync(
      `INSERT INTO app_preferences (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`,
      [PREFETCH_BATCH_SIZE_KEY, String(clamped), updatedAt]
    );
    return clamped;
  }

  async getTotalBlockedAds(): Promise<number> {
    const row = await this.db.getFirstAsync<{ value: string }>(
      'SELECT value FROM app_preferences WHERE key = ?',
      [TOTAL_BLOCKED_ADS_KEY]
    );
    if (!row) {
      return 0;
    }
    const parsed = Number(row.value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
  }

  async incrementTotalBlockedAds(
    delta: number,
    updatedAt: number = Date.now()
  ): Promise<number> {
    const safeDelta = Number.isFinite(delta) ? Math.max(0, Math.floor(delta)) : 0;
    if (safeDelta === 0) {
      return this.getTotalBlockedAds();
    }
    let nextTotal = safeDelta;
    await this.db.withTransactionAsync(async () => {
      const current = await this.getTotalBlockedAds();
      nextTotal = current + safeDelta;
      await this.db.runAsync(
        `INSERT INTO app_preferences (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
        [TOTAL_BLOCKED_ADS_KEY, String(nextTotal), updatedAt]
      );
    });
    return nextTotal;
  }

  async getReaderFontSize(): Promise<number> {
    const row = await this.db.getFirstAsync<{ value: string }>(
      'SELECT value FROM app_preferences WHERE key = ?',
      [READER_FONT_SIZE_KEY]
    );
    if (!row) {
      return DEFAULT_READER_FONT_SIZE;
    }
    return clampReaderFontSize(Number(row.value));
  }

  async setReaderFontSize(
    size: number,
    updatedAt: number = Date.now()
  ): Promise<number> {
    const clamped = clampReaderFontSize(size);
    await this.db.runAsync(
      `INSERT INTO app_preferences (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`,
      [READER_FONT_SIZE_KEY, String(clamped), updatedAt]
    );
    return clamped;
  }

  async getReaderLineHeight(): Promise<number> {
    const row = await this.db.getFirstAsync<{ value: string }>(
      'SELECT value FROM app_preferences WHERE key = ?',
      [READER_LINE_HEIGHT_KEY]
    );
    if (!row) {
      return DEFAULT_READER_LINE_HEIGHT;
    }
    return clampReaderLineHeight(Number(row.value));
  }

  async setReaderLineHeight(
    lineHeight: number,
    updatedAt: number = Date.now()
  ): Promise<number> {
    const clamped = clampReaderLineHeight(lineHeight);
    await this.db.runAsync(
      `INSERT INTO app_preferences (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`,
      [READER_LINE_HEIGHT_KEY, String(clamped), updatedAt]
    );
    return clamped;
  }

  async getReaderModeEnabled(): Promise<boolean> {
    const row = await this.db.getFirstAsync<{ value: string }>(
      'SELECT value FROM app_preferences WHERE key = ?',
      [READER_MODE_ENABLED_KEY]
    );
    return row?.value === '1';
  }

  async setReaderModeEnabled(
    enabled: boolean,
    updatedAt: number = Date.now()
  ): Promise<boolean> {
    await this.db.runAsync(
      `INSERT INTO app_preferences (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`,
      [READER_MODE_ENABLED_KEY, enabled ? '1' : '0', updatedAt]
    );
    return enabled;
  }

  async getAutoScrollEnabled(): Promise<boolean> {
    const row = await this.db.getFirstAsync<{ value: string }>(
      'SELECT value FROM app_preferences WHERE key = ?',
      [AUTO_SCROLL_ENABLED_KEY]
    );
    return row?.value === '1';
  }

  async setAutoScrollEnabled(
    enabled: boolean,
    updatedAt: number = Date.now()
  ): Promise<boolean> {
    await this.db.runAsync(
      `INSERT INTO app_preferences (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`,
      [AUTO_SCROLL_ENABLED_KEY, enabled ? '1' : '0', updatedAt]
    );
    return enabled;
  }

  async getAutoScrollSpeedIndex(): Promise<number> {
    const row = await this.db.getFirstAsync<{ value: string }>(
      'SELECT value FROM app_preferences WHERE key = ?',
      [AUTO_SCROLL_SPEED_INDEX_KEY]
    );
    if (!row) {
      return DEFAULT_AUTO_SCROLL_SPEED_INDEX;
    }
    return clampAutoScrollSpeedIndex(Number(row.value));
  }

  async setAutoScrollSpeedIndex(
    index: number,
    updatedAt: number = Date.now()
  ): Promise<number> {
    const clamped = clampAutoScrollSpeedIndex(index);
    await this.db.runAsync(
      `INSERT INTO app_preferences (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`,
      [AUTO_SCROLL_SPEED_INDEX_KEY, String(clamped), updatedAt]
    );
    return clamped;
  }

  async getWebViewDarkMode(): Promise<WebViewDarkModePreference> {
    const row = await this.db.getFirstAsync<{ value: string }>(
      'SELECT value FROM app_preferences WHERE key = ?',
      [WEBVIEW_DARK_MODE_KEY]
    );
    return normalizeWebViewDarkMode(row?.value);
  }

  async setWebViewDarkMode(
    mode: WebViewDarkModePreference,
    updatedAt: number = Date.now()
  ): Promise<WebViewDarkModePreference> {
    const normalized = normalizeWebViewDarkMode(mode);
    await this.db.runAsync(
      `INSERT INTO app_preferences (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`,
      [WEBVIEW_DARK_MODE_KEY, normalized, updatedAt]
    );
    return normalized;
  }

  async getContentNoticeAcknowledged(): Promise<boolean> {
    const row = await this.db.getFirstAsync<{ value: string }>(
      'SELECT value FROM app_preferences WHERE key = ?',
      [CONTENT_NOTICE_ACKNOWLEDGED_KEY]
    );
    return row?.value === '1';
  }

  async setContentNoticeAcknowledged(
    acknowledged: boolean,
    updatedAt: number = Date.now()
  ): Promise<boolean> {
    await this.db.runAsync(
      `INSERT INTO app_preferences (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`,
      [CONTENT_NOTICE_ACKNOWLEDGED_KEY, acknowledged ? '1' : '0', updatedAt]
    );
    return acknowledged;
  }

  // --- custom_adblock_rules ---

  async listCustomAdBlockRules(): Promise<CustomAdBlockRule[]> {
    const rows = await this.db.getAllAsync<{
      id: string;
      rule_type: string;
      pattern: string;
      site_host: string;
      sample_url: string;
      created_at: number;
    }>(
      `SELECT id, rule_type, pattern, site_host, sample_url, created_at
       FROM custom_adblock_rules
       ORDER BY created_at DESC, id ASC`
    );
    return rows.map((row) => ({
      id: row.id,
      ruleType: (row.rule_type === 'domain'
        ? 'domain'
        : 'selector') as CustomAdBlockRuleType,
      pattern: row.pattern,
      siteHost: row.site_host,
      sampleUrl: row.sample_url,
      createdAt: row.created_at,
    }));
  }

  async upsertCustomAdBlockRule(rule: CustomAdBlockRule): Promise<void> {
    await this.db.runAsync(
      `INSERT INTO custom_adblock_rules (id, rule_type, pattern, site_host, sample_url, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         rule_type = excluded.rule_type,
         pattern = excluded.pattern,
         site_host = excluded.site_host,
         sample_url = excluded.sample_url`,
      [
        rule.id,
        rule.ruleType,
        rule.pattern,
        rule.siteHost,
        rule.sampleUrl,
        rule.createdAt,
      ]
    );
  }

  async deleteCustomAdBlockRule(id: string): Promise<void> {
    await this.db.runAsync(
      'DELETE FROM custom_adblock_rules WHERE id = ?',
      [id]
    );
  }

  // --- shared helpers ---

  private async upsertWordRule(
    table: WordRuleTable,
    rule: InterestKeyword | NgWord
  ): Promise<void> {
    await this.db.runAsync(
      `INSERT INTO ${table} (id, word, enabled, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         word = excluded.word,
         enabled = excluded.enabled`,
      [rule.id, rule.word, toSqlBool(rule.enabled), rule.createdAt]
    );
  }

  private async setWordRuleEnabled(
    table: WordRuleTable,
    id: string,
    enabled: boolean
  ): Promise<void> {
    await this.db.runAsync(`UPDATE ${table} SET enabled = ? WHERE id = ?`, [
      toSqlBool(enabled),
      id,
    ]);
  }

  private async deleteWordRule(table: WordRuleTable, id: string): Promise<void> {
    await this.db.runAsync(`DELETE FROM ${table} WHERE id = ?`, [id]);
  }
}
