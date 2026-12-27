import {
  curatePickupArticles,
  isArticleBlocked,
} from '../../domain/curation';
import type { planPurge } from '../../domain/purge-policy';
import type {
  Article,
  BookmarkFolder,
  CacheEntry,
  NgWord,
  ReadHistoryEntry,
} from '../../domain/types';
import type { SQLiteDatabaseLike } from '../database';
import {
  buildInPlaceholders,
  chunkItems,
  fromSqlBool,
  queryCustomFeeds,
  queryFeedOverrides,
  queryWordRules,
  toSqlBool,
} from './sql-helpers';

export type PurgePlan = ReturnType<typeof planPurge>;

export interface ArticleSyncIndexEntry {
  id: string;
  packId: string;
  siteName: string;
  category: string;
  title: string;
  summary: string;
  publishedAt: number;
  fetchedAt: number;
  isSaved: boolean;
  isRead: boolean;
  isPrefetched: boolean;
}

interface ArticleRow {
  id: string;
  pack_id: string;
  site_id: string;
  site_name: string;
  category: string;
  title: string;
  url: string;
  summary: string;
  tags_json: string;
  published_at: number;
  fetched_at: number;
  is_saved: number;
  is_read: number;
  is_prefetched: number;
  bookmark_folder_id: string | null;
}

interface BookmarkFolderRow {
  id: string;
  name: string;
  created_at: number;
}

interface ReadHistoryRow {
  id: string;
  article_id: string;
  category: string;
  read_at: number;
}

interface CacheEntryRow {
  article_id: string;
  local_path: string;
  size_bytes: number;
  cached_at: number;
  last_accessed_at: number;
}

const ARTICLE_SELECT_COLUMNS = `
  id, pack_id, site_id, site_name, category, title, url, summary,
  tags_json, published_at, fetched_at, is_saved, is_read, is_prefetched,
  bookmark_folder_id
`;

let readHistorySeq = 0;

function parseTagsJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string');
    }
    return [];
  } catch {
    return [];
  }
}

function mapCacheEntryRow(row: CacheEntryRow): CacheEntry {
  return {
    articleId: row.article_id,
    localPath: row.local_path,
    sizeBytes: row.size_bytes,
    cachedAt: row.cached_at,
    lastAccessedAt: row.last_accessed_at,
  };
}

function mapArticleRow(row: ArticleRow): Article {
  return {
    id: row.id,
    packId: row.pack_id,
    siteId: row.site_id,
    siteName: row.site_name,
    category: row.category,
    title: row.title,
    url: row.url,
    summary: row.summary,
    tags: parseTagsJson(row.tags_json),
    publishedAt: row.published_at,
    fetchedAt: row.fetched_at,
    isSaved: fromSqlBool(row.is_saved),
    isRead: fromSqlBool(row.is_read),
    isPrefetched: fromSqlBool(row.is_prefetched),
    bookmarkFolderId: row.bookmark_folder_id ?? null,
  };
}

/**
 * Persists fetched articles, curates Pickup/blocked views, tracks read history,
 * and executes cache/metadata purge plans while protecting saved articles.
 */
export class ArticleRepository {
  constructor(private readonly db: SQLiteDatabaseLike) {}

  async upsertArticles(items: readonly Article[]): Promise<void> {
    if (items.length === 0) {
      return;
    }

    const chunks = chunkItems(items, 50);
    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
      const chunk = chunks[chunkIndex];
      await this.db.withTransactionAsync(async () => {
        for (const item of chunk) {
          await this.db.runAsync(
            `INSERT INTO articles (
               id, pack_id, site_id, site_name, category, title, url, summary,
               tags_json, published_at, fetched_at, is_saved, is_read, is_prefetched
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               pack_id = excluded.pack_id,
               site_id = excluded.site_id,
               site_name = excluded.site_name,
               category = excluded.category,
               title = excluded.title,
               url = excluded.url,
               summary = excluded.summary,
               tags_json = excluded.tags_json,
               published_at = excluded.published_at,
               fetched_at = excluded.fetched_at,
               is_saved = MAX(articles.is_saved, excluded.is_saved),
               is_read = MAX(articles.is_read, excluded.is_read),
               is_prefetched = MAX(articles.is_prefetched, excluded.is_prefetched)`,
            [
              item.id,
              item.packId,
              item.siteId,
              item.siteName,
              item.category,
              item.title,
              item.url,
              item.summary,
              JSON.stringify(item.tags),
              item.publishedAt,
              item.fetchedAt,
              toSqlBool(item.isSaved),
              toSqlBool(item.isRead),
              toSqlBool(item.isPrefetched ?? false),
            ]
          );
        }
      });
      // Yield between write chunks so UI touch events and article reads are never starved during sync.
      if (chunkIndex + 1 < chunks.length) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
  }

  async listByPackAndCategory(
    packId: string,
    category?: string | readonly string[],
    limit?: number
  ): Promise<Article[]> {
    return this.listArticles({ packIds: [packId], category, limit });
  }

  async listByPacksAndCategory(
    packIds: readonly string[],
    category?: string | readonly string[],
    limit?: number
  ): Promise<Article[]> {
    if (packIds.length === 0) {
      return [];
    }
    return this.listArticles({ packIds, category, limit });
  }

  async listPickup(): Promise<
    Array<{ article: Article; matchedKeywords: string[] }>
  > {
    const [articles, keywords, blocking] = await Promise.all([
      this.listArticles({}),
      queryWordRules(this.db, 'interest_keywords'),
      this.loadBlockingContext(),
    ]);

    return curatePickupArticles(
      articles,
      keywords,
      blocking.ngWords,
      blocking.mutedSiteIds
    );
  }

  async listSaved(): Promise<Article[]> {
    const rows = await this.db.getAllAsync<ArticleRow>(
      `SELECT ${ARTICLE_SELECT_COLUMNS} FROM articles
       WHERE is_saved = 1
       ORDER BY published_at DESC, fetched_at DESC, id ASC`,
      []
    );
    return rows.map(mapArticleRow);
  }

  async listAllArticles(): Promise<Article[]> {
    const rows = await this.db.getAllAsync<ArticleRow>(
      `SELECT ${ARTICLE_SELECT_COLUMNS} FROM articles
       ORDER BY published_at DESC, fetched_at DESC, id ASC`,
      []
    );
    return rows.map(mapArticleRow);
  }

  async listArticleSyncIndex(): Promise<ArticleSyncIndexEntry[]> {
    const rows = await this.db.getAllAsync<{
      id: string;
      pack_id: string;
      site_name: string;
      category: string;
      title: string;
      summary: string;
      published_at: number;
      fetched_at: number;
      is_saved: number;
      is_read: number;
      is_prefetched: number;
    }>(
      `SELECT id, pack_id, site_name, category, title, summary,
              published_at, fetched_at, is_saved, is_read, is_prefetched
       FROM articles`,
      []
    );
    return rows.map((row) => ({
      id: row.id,
      packId: row.pack_id,
      siteName: row.site_name,
      category: row.category,
      title: row.title,
      summary: row.summary,
      publishedAt: row.published_at,
      fetchedAt: row.fetched_at,
      isSaved: fromSqlBool(row.is_saved),
      isRead: fromSqlBool(row.is_read),
      isPrefetched: fromSqlBool(row.is_prefetched),
    }));
  }

  async getById(articleId: string): Promise<Article | null> {
    if (!articleId) {
      return null;
    }
    const row = await this.db.getFirstAsync<ArticleRow>(
      `SELECT ${ARTICLE_SELECT_COLUMNS} FROM articles WHERE id = ?`,
      [articleId]
    );
    return row ? mapArticleRow(row) : null;
  }

  async toggleSaved(articleId: string): Promise<boolean> {
    let nextSaved = false;
    await this.db.withTransactionAsync(async () => {
      const existing = await this.db.getFirstAsync<{ is_saved: number }>(
        'SELECT is_saved FROM articles WHERE id = ?',
        [articleId]
      );
      if (!existing) {
        throw new Error(`Article not found: ${articleId}`);
      }
      nextSaved = !fromSqlBool(existing.is_saved);
      await this.db.runAsync('UPDATE articles SET is_saved = ? WHERE id = ?', [
        toSqlBool(nextSaved),
        articleId,
      ]);
    });
    return nextSaved;
  }

  async recordRead(
    articleId: string,
    category: string,
    nowMs: number
  ): Promise<void> {
    const historyId = `${nowMs}-${++readHistorySeq}-${articleId}`;
    await this.db.withTransactionAsync(async () => {
      await this.db.runAsync('UPDATE articles SET is_read = 1 WHERE id = ?', [
        articleId,
      ]);
      await this.db.runAsync(
        'UPDATE prefetch_cache SET last_accessed_at = ? WHERE article_id = ?',
        [nowMs, articleId]
      );
      await this.db.runAsync(
        'INSERT INTO read_history (id, article_id, category, read_at) VALUES (?, ?, ?, ?)',
        [historyId, articleId, category, nowMs]
      );
    });
  }

  async setArticleRead(
    articleId: string,
    isRead: boolean,
    category?: string,
    nowMs: number = Date.now()
  ): Promise<void> {
    if (!articleId) {
      return;
    }
    if (isRead) {
      const article = await this.getById(articleId);
      await this.recordRead(
        articleId,
        category ?? article?.category ?? '',
        nowMs
      );
      return;
    }
    await this.db.withTransactionAsync(async () => {
      await this.db.runAsync('UPDATE articles SET is_read = 0 WHERE id = ?', [
        articleId,
      ]);
      await this.db.runAsync('DELETE FROM read_history WHERE article_id = ?', [
        articleId,
      ]);
    });
  }

  async markArticlesRead(
    articleIds: readonly string[],
    nowMs: number = Date.now()
  ): Promise<number> {
    const uniqueIds = Array.from(new Set(articleIds.filter(Boolean)));
    if (uniqueIds.length === 0) {
      return 0;
    }
    const CHUNK_SIZE = 200;
    let totalChanges = 0;
    await this.db.withTransactionAsync(async () => {
      for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
        const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
        const placeholders = buildInPlaceholders(chunk.length);
        const unreadRows = await this.db.getAllAsync<{
          id: string;
          category: string;
        }>(
          `SELECT id, category FROM articles WHERE id IN (${placeholders}) AND is_read = 0`,
          chunk
        );
        const res = await this.db.runAsync(
          `UPDATE articles SET is_read = 1 WHERE id IN (${placeholders}) AND is_read = 0`,
          chunk
        );
        totalChanges += res.changes;
        for (const row of unreadRows) {
          const historyId = `${nowMs}-${++readHistorySeq}-${row.id}`;
          await this.db.runAsync(
            'INSERT INTO read_history (id, article_id, category, read_at) VALUES (?, ?, ?, ?)',
            [historyId, row.id, row.category, nowMs]
          );
        }
      }
    });
    return totalChanges;
  }

  async deleteUnsavedArticlesBySite(siteId: string): Promise<void> {
    if (!siteId) {
      return;
    }
    await this.db.withTransactionAsync(async () => {
      await this.db.runAsync(
        `DELETE FROM prefetch_cache
         WHERE article_id IN (
           SELECT id FROM articles WHERE site_id = ? AND is_saved = 0
         )`,
        [siteId]
      );
      await this.db.runAsync(
        'DELETE FROM articles WHERE site_id = ? AND is_saved = 0',
        [siteId]
      );
    });
  }

  async listReadHistory(sinceMs?: number): Promise<ReadHistoryEntry[]> {
    const rows =
      sinceMs !== undefined
        ? await this.db.getAllAsync<ReadHistoryRow>(
            'SELECT id, article_id, category, read_at FROM read_history WHERE read_at >= ? ORDER BY read_at DESC',
            [sinceMs]
          )
        : await this.db.getAllAsync<ReadHistoryRow>(
            'SELECT id, article_id, category, read_at FROM read_history ORDER BY read_at DESC',
            []
          );

    return rows.map((row) => ({
      id: row.id,
      articleId: row.article_id,
      category: row.category,
      readAt: row.read_at,
    }));
  }

  async upsertCacheEntry(entry: CacheEntry): Promise<void> {
    await this.db.withTransactionAsync(async () => {
      await this.db.runAsync(
        `INSERT INTO prefetch_cache (article_id, local_path, size_bytes, cached_at, last_accessed_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(article_id) DO UPDATE SET
           local_path = excluded.local_path,
           size_bytes = excluded.size_bytes,
           cached_at = excluded.cached_at,
           last_accessed_at = excluded.last_accessed_at`,
        [
          entry.articleId,
          entry.localPath,
          entry.sizeBytes,
          entry.cachedAt,
          entry.lastAccessedAt,
        ]
      );
      await this.db.runAsync(
        'UPDATE articles SET is_prefetched = 1 WHERE id = ?',
        [entry.articleId]
      );
    });
  }

  async listCacheEntries(): Promise<CacheEntry[]> {
    const rows = await this.db.getAllAsync<CacheEntryRow>(
      'SELECT article_id, local_path, size_bytes, cached_at, last_accessed_at FROM prefetch_cache ORDER BY last_accessed_at ASC',
      []
    );
    return rows.map(mapCacheEntryRow);
  }

  async getCacheEntry(articleId: string): Promise<CacheEntry | null> {
    if (!articleId) {
      return null;
    }
    const row = await this.db.getFirstAsync<CacheEntryRow>(
      'SELECT article_id, local_path, size_bytes, cached_at, last_accessed_at FROM prefetch_cache WHERE article_id = ?',
      [articleId]
    );
    return row ? mapCacheEntryRow(row) : null;
  }

  async applyPurgePlan(plan: PurgePlan): Promise<void> {
    if (
      plan.deleteCacheArticleIds.length === 0 &&
      plan.deleteMetadataArticleIds.length === 0
    ) {
      return;
    }

    await this.db.withTransactionAsync(async () => {
      for (const batch of chunkItems(plan.deleteCacheArticleIds)) {
        const placeholders = buildInPlaceholders(batch.length);
        await this.db.runAsync(
          `DELETE FROM prefetch_cache WHERE article_id IN (${placeholders})`,
          batch
        );
        await this.db.runAsync(
          `UPDATE articles SET is_prefetched = 0 WHERE id IN (${placeholders})`,
          batch
        );
      }

      for (const batch of chunkItems(plan.deleteMetadataArticleIds)) {
        const placeholders = buildInPlaceholders(batch.length);
        // Defense-in-depth: never purge metadata for saved articles even if a plan is stale.
        await this.db.runAsync(
          `DELETE FROM articles WHERE id IN (${placeholders}) AND is_saved = 0`,
          batch
        );
        await this.db.runAsync(
          `DELETE FROM prefetch_cache
           WHERE article_id IN (${placeholders})
             AND article_id NOT IN (SELECT id FROM articles WHERE is_saved = 1)`,
          batch
        );
      }
    });
  }

  async listBookmarkFolders(): Promise<BookmarkFolder[]> {
    const rows = await this.db.getAllAsync<BookmarkFolderRow>(
      `SELECT id, name, created_at
       FROM bookmark_folders
       ORDER BY created_at ASC, id ASC`
    );
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
    }));
  }

  async upsertBookmarkFolder(folder: BookmarkFolder): Promise<void> {
    await this.db.runAsync(
      `INSERT INTO bookmark_folders (id, name, created_at)
       VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name`,
      [folder.id, folder.name, folder.createdAt]
    );
  }

  async deleteBookmarkFolder(folderId: string): Promise<void> {
    await this.db.withTransactionAsync(async () => {
      await this.db.runAsync(
        'UPDATE articles SET bookmark_folder_id = NULL WHERE bookmark_folder_id = ?',
        [folderId]
      );
      await this.db.runAsync('DELETE FROM bookmark_folders WHERE id = ?', [
        folderId,
      ]);
    });
  }

  async setBookmarkFolder(
    articleId: string,
    folderId: string | null
  ): Promise<void> {
    await this.db.runAsync(
      'UPDATE articles SET bookmark_folder_id = ? WHERE id = ?',
      [folderId, articleId]
    );
  }

  private async listArticles(options: {
    packIds?: readonly string[];
    category?: string | readonly string[];
    limit?: number;
  }): Promise<Article[]> {
    const categoryList =
      options.category === undefined
        ? undefined
        : typeof options.category === 'string'
          ? [options.category]
          : Array.from(new Set(options.category.filter(Boolean)));
    if (categoryList && categoryList.length === 0) {
      return [];
    }

    const blocking = await this.loadBlockingContext();
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (options.packIds && options.packIds.length > 0) {
      where.push(`pack_id IN (${buildInPlaceholders(options.packIds.length)})`);
      params.push(...options.packIds);
    }
    if (categoryList?.length === 1) {
      where.push('category = ?');
      params.push(categoryList[0]);
    } else if (categoryList && categoryList.length > 1) {
      where.push(`category IN (${buildInPlaceholders(categoryList.length)})`);
      params.push(...categoryList);
    }
    if (blocking.mutedSiteIds.size > 0) {
      const mutedIds = Array.from(blocking.mutedSiteIds);
      where.push(`site_id NOT IN (${buildInPlaceholders(mutedIds.length)})`);
      params.push(...mutedIds);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    let sql = `SELECT ${ARTICLE_SELECT_COLUMNS} FROM articles
           ${whereSql}
           ORDER BY published_at DESC, fetched_at DESC, id ASC`;
    if (options.limit !== undefined) {
      sql += '\n           LIMIT ?';
      params.push(Math.max(1, Math.floor(options.limit)));
    }

    const rows = await this.db.getAllAsync<ArticleRow>(sql, params);
    return rows
      .map(mapArticleRow)
      .filter(
        (article) =>
          !isArticleBlocked(article, blocking.ngWords, blocking.mutedSiteIds)
      );
  }

  private async loadBlockingContext(): Promise<{
    ngWords: NgWord[];
    mutedSiteIds: Set<string>;
  }> {
    const [ngWords, overrides, customFeeds] = await Promise.all([
      queryWordRules(this.db, 'ng_words'),
      queryFeedOverrides(this.db),
      queryCustomFeeds(this.db),
    ]);

    const mutedSiteIds = new Set<string>();
    for (const override of overrides) {
      if (override.muted) {
        mutedSiteIds.add(override.siteId);
      }
    }
    for (const custom of customFeeds) {
      if (custom.muted) {
        mutedSiteIds.add(custom.siteId);
      }
    }

    return { ngWords, mutedSiteIds };
  }
}
