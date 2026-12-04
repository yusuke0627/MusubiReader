import type { Article } from './types';

export const DEFAULT_TITLE_SIMILARITY_THRESHOLD = 0.58;

const TRACKING_PARAM_PREFIXES = ['utm_'];
const TRACKING_PARAM_NAMES = new Set([
  'fbclid',
  'gclid',
  'yclid',
  'ref',
  'ref_src',
  'mc_cid',
  'mc_eid',
]);

const DECORATIVE_BRACKET_REGEX =
  /【[^】]{1,20}】|\[[^\]]{1,20}\]|〔[^〕]{1,20}〕|［[^］]{1,20}］/g;
const LAUGHTER_REGEX = /(?:^|[\s、。！？!?])w{2,}|w{3,}/g;
const STRIP_PUNCTUATION_AND_SPACE_REGEX =
  /[\s\p{P}\p{S}・…―\-_~〜!！?？「」『』()（）:：;；,、。."'`]+/gu;

/**
 * Canonicalizes an article URL by lowercasing the host, removing common
 * tracking query parameters and hash fragments, and trimming trailing slashes.
 */
export function normalizeArticleUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return '';
  }
  try {
    const parsed = new URL(trimmed);
    const params = new URLSearchParams(parsed.search);
    const keptEntries: Array<[string, string]> = [];
    for (const [key, value] of params.entries()) {
      const lowerKey = key.toLowerCase();
      if (
        TRACKING_PARAM_NAMES.has(lowerKey) ||
        TRACKING_PARAM_PREFIXES.some((prefix) => lowerKey.startsWith(prefix))
      ) {
        continue;
      }
      keptEntries.push([key, value]);
    }
    keptEntries.sort(([a], [b]) => a.localeCompare(b));
    const normalizedQuery =
      keptEntries.length > 0
        ? `?${new URLSearchParams(keptEntries).toString()}`
        : '';
    const normalizedPath =
      parsed.pathname.length > 1 && parsed.pathname.endsWith('/')
        ? parsed.pathname.slice(0, -1)
        : parsed.pathname;
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${normalizedPath}${normalizedQuery}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

/**
 * Normalizes Japanese and English article titles for fuzzy duplicate detection:
 * applies NFKC + lowercase, strips matome bracket tags (e.g. 【悲報】) and
 * repeated laughter ("ｗｗｗ"), and removes punctuation/whitespace.
 */
export function normalizeArticleTitle(rawTitle: string): string {
  const nfkc = rawTitle.normalize('NFKC').toLowerCase();
  const withoutBrackets = nfkc.replace(DECORATIVE_BRACKET_REGEX, ' ');
  const withoutLaughter = withoutBrackets.replace(LAUGHTER_REGEX, ' ');
  return withoutLaughter.replace(STRIP_PUNCTUATION_AND_SPACE_REGEX, '').trim();
}

function buildBigramCounts(text: string): { counts: Map<string, number>; total: number } {
  const counts = new Map<string, number>();
  const chars = Array.from(text);
  const total = Math.max(0, chars.length - 1);
  for (let i = 0; i < total; i += 1) {
    const gram = `${chars[i]}${chars[i + 1]}`;
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  return { counts, total };
}

/**
 * Computes character 2-gram Dice similarity in [0, 1] between two article titles.
 * Short normalized titles (< 6 chars) require exact equality to avoid false positives.
 */
export function titleSimilarity(titleA: string, titleB: string): number {
  const normA = normalizeArticleTitle(titleA);
  const normB = normalizeArticleTitle(titleB);
  if (!normA || !normB) {
    return 0;
  }
  if (normA === normB) {
    return 1;
  }
  if (Array.from(normA).length < 6 || Array.from(normB).length < 6) {
    return 0;
  }

  const bigramsA = buildBigramCounts(normA);
  const bigramsB = buildBigramCounts(normB);
  if (bigramsA.total === 0 || bigramsB.total === 0) {
    return 0;
  }

  let intersection = 0;
  for (const [gram, countA] of bigramsA.counts.entries()) {
    const countB = bigramsB.counts.get(gram);
    if (countB !== undefined) {
      intersection += Math.min(countA, countB);
    }
  }

  return (2 * intersection) / (bigramsA.total + bigramsB.total);
}

export interface DedupeArticlesOptions {
  cachedIds?: ReadonlySet<string>;
  similarityThreshold?: number;
}

export interface DedupeArticlesResult {
  articles: Article[];
  hiddenCount: number;
}

function articlePriorityScore(
  article: Article,
  cachedIds?: ReadonlySet<string>
): number {
  let score = 0;
  if (article.isSaved) {
    score += 4;
  }
  if (article.isPrefetched || cachedIds?.has(article.id)) {
    score += 2;
  }
  if (!article.isRead) {
    score += 1;
  }
  return score;
}

function isBetterRepresentative(
  candidate: Article,
  current: Article,
  cachedIds?: ReadonlySet<string>
): boolean {
  const candidateScore = articlePriorityScore(candidate, cachedIds);
  const currentScore = articlePriorityScore(current, cachedIds);
  if (candidateScore !== currentScore) {
    return candidateScore > currentScore;
  }
  return candidate.publishedAt > current.publishedAt;
}

interface KeptEntry {
  article: Article;
  urls: Set<string>;
  normalizedTitle: string;
  bigrams: { counts: Map<string, number>; total: number };
  charLength: number;
}

function diceFromPrecomputed(a: KeptEntry, b: KeptEntry): number {
  if (!a.normalizedTitle || !b.normalizedTitle) {
    return 0;
  }
  if (a.normalizedTitle === b.normalizedTitle) {
    return 1;
  }
  if (a.charLength < 6 || b.charLength < 6) {
    return 0;
  }
  if (a.bigrams.total === 0 || b.bigrams.total === 0) {
    return 0;
  }
  let intersection = 0;
  for (const [gram, countA] of a.bigrams.counts.entries()) {
    const countB = b.bigrams.counts.get(gram);
    if (countB !== undefined) {
      intersection += Math.min(countA, countB);
    }
  }
  return (2 * intersection) / (a.bigrams.total + b.bigrams.total);
}

/**
 * Deduplicates an ordered article list by canonical URL and 2-gram title similarity.
 * Uses O(1) URL/title maps and an inverted bigram index so large feeds (1,000+ rows)
 * deduplicate in a few milliseconds without blocking the JS thread.
 * Preserves list order and prioritizes saved > prefetched > unread > newest articles.
 * Saved articles are never hidden by another duplicate.
 */
export function dedupeArticles(
  articles: readonly Article[],
  options: DedupeArticlesOptions = {}
): DedupeArticlesResult {
  if (articles.length <= 1) {
    return { articles: [...articles], hiddenCount: 0 };
  }

  const threshold =
    options.similarityThreshold ?? DEFAULT_TITLE_SIMILARITY_THRESHOLD;
  const kept: KeptEntry[] = [];
  const urlToCluster = new Map<string, number>();
  const exactTitleToCluster = new Map<string, number>();
  const bigramIndex = new Map<string, number[]>();
  const indexedBigramsPerCluster: Array<Set<string>> = [];
  let hiddenCount = 0;

  const indexClusterEntry = (clusterIdx: number, entry: KeptEntry) => {
    for (const u of entry.urls) {
      urlToCluster.set(u, clusterIdx);
    }
    if (entry.normalizedTitle && !exactTitleToCluster.has(entry.normalizedTitle)) {
      exactTitleToCluster.set(entry.normalizedTitle, clusterIdx);
    }
    if (entry.charLength >= 6) {
      let seen = indexedBigramsPerCluster[clusterIdx];
      if (!seen) {
        seen = new Set<string>();
        indexedBigramsPerCluster[clusterIdx] = seen;
      }
      for (const gram of entry.bigrams.counts.keys()) {
        if (seen.has(gram)) {
          continue;
        }
        seen.add(gram);
        let list = bigramIndex.get(gram);
        if (!list) {
          list = [];
          bigramIndex.set(gram, list);
        }
        if (list.length < 48) {
          list.push(clusterIdx);
        }
      }
    }
  };

  for (const article of articles) {
    const normalizedUrl = normalizeArticleUrl(article.url);
    const normalizedTitle = normalizeArticleTitle(article.title);
    const entryUrls = new Set<string>();
    if (normalizedUrl) {
      entryUrls.add(normalizedUrl);
    }
    const entry: KeptEntry = {
      article,
      urls: entryUrls,
      normalizedTitle,
      bigrams: buildBigramCounts(normalizedTitle),
      charLength: Array.from(normalizedTitle).length,
    };

    let matchedIndex = -1;

    // 1. O(1) canonical URL match
    if (normalizedUrl) {
      const byUrl = urlToCluster.get(normalizedUrl);
      if (byUrl !== undefined) {
        matchedIndex = byUrl;
      }
    }

    // 2. O(1) exact normalized title match
    if (matchedIndex === -1 && normalizedTitle) {
      const byTitle = exactTitleToCluster.get(normalizedTitle);
      if (byTitle !== undefined) {
        matchedIndex = byTitle;
      }
    }

    // 3. Inverted bigram index candidate lookup (exact mathematical lower bound)
    if (matchedIndex === -1 && entry.charLength >= 6 && entry.bigrams.total > 0) {
      const candidateHits = new Map<number, number>();
      for (const [gram, countA] of entry.bigrams.counts.entries()) {
        const postings = bigramIndex.get(gram);
        if (!postings) {
          continue;
        }
        for (let p = 0; p < postings.length; p += 1) {
          const clusterIdx = postings[p];
          candidateHits.set(
            clusterIdx,
            (candidateHits.get(clusterIdx) ?? 0) + countA
          );
        }
      }

      // Necessary condition: 2 * inter / (totalA + minTotalB) >= threshold, minTotalB >= 5
      const minOverlap = Math.max(
        1,
        Math.ceil((threshold * (entry.bigrams.total + 5)) / 2)
      );

      let bestCluster = -1;
      for (const [clusterIdx, hits] of candidateHits.entries()) {
        if (hits < minOverlap) {
          continue;
        }
        if (bestCluster !== -1 && clusterIdx >= bestCluster) {
          continue;
        }
        if (diceFromPrecomputed(entry, kept[clusterIdx]) >= threshold) {
          bestCluster = clusterIdx;
        }
      }
      matchedIndex = bestCluster;
    }

    if (matchedIndex === -1) {
      const newIndex = kept.length;
      kept.push(entry);
      indexClusterEntry(newIndex, entry);
      continue;
    }

    const existing = kept[matchedIndex];
    // Never hide a saved article behind another duplicate.
    if (article.isSaved && existing.article.isSaved) {
      const newIndex = kept.length;
      kept.push(entry);
      indexClusterEntry(newIndex, entry);
      continue;
    }

    hiddenCount += 1;
    if (isBetterRepresentative(article, existing.article, options.cachedIds)) {
      for (const prevUrl of existing.urls) {
        entry.urls.add(prevUrl);
      }
      kept[matchedIndex] = entry;
      indexClusterEntry(matchedIndex, entry);
    } else if (normalizedUrl) {
      existing.urls.add(normalizedUrl);
      urlToCluster.set(normalizedUrl, matchedIndex);
    }
  }

  return {
    articles: kept.map((item) => item.article),
    hiddenCount,
  };
}
