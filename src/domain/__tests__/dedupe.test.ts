import {
  dedupeArticles,
  normalizeArticleTitle,
  normalizeArticleUrl,
  titleSimilarity,
} from '../dedupe';
import type { Article } from '../types';

function makeArticle(overrides: Partial<Article> = {}): Article {
  return {
    id: overrides.id ?? 'art-1',
    packId: 'matome-5ch',
    siteId: 'site-a',
    siteName: 'ハムスター速報',
    category: 'ニュース・雑談',
    title: 'サンプル記事タイトル',
    url: 'https://example.com/a/1',
    summary: '',
    tags: [],
    publishedAt: 1_700_000_000_000,
    fetchedAt: 1_700_000_000_000,
    isSaved: false,
    isRead: false,
    isPrefetched: false,
    ...overrides,
  };
}

describe('dedupe domain helpers', () => {
  test('normalizeArticleUrl strips tracking query params, hash, and trailing slash', () => {
    expect(
      normalizeArticleUrl(
        'https://Example.COM/news/123/?utm_source=rss&id=42&utm_medium=feed#top'
      )
    ).toBe('https://example.com/news/123?id=42');
  });

  test('normalizeArticleTitle removes matome brackets, laughter, and punctuation', () => {
    expect(
      normalizeArticleTitle('【悲報】セブンイレブン、26日から揚げ物半額セールｗｗｗ！！')
    ).toBe('セブンイレブン26日から揚げ物半額セール');
    expect(
      normalizeArticleTitle('【朗報】セブンイレブン、26日から揚げ物半額セール')
    ).toBe('セブンイレブン26日から揚げ物半額セール');
  });

  test('titleSimilarity detects Japanese 5ch matome and English near-duplicates without false positives', () => {
    const matomeSim = titleSimilarity(
      '【悲報】セブンイレブン、26日から揚げ物半額セールｗｗｗ',
      '【朗報】セブンイレブンが26日から揚げ物半額セール開催！'
    );
    expect(matomeSim).toBeGreaterThanOrEqual(0.58);

    const englishSim = titleSimilarity(
      'Apple announces new M5 MacBook Pro with faster neural engine',
      'Apple announces new M5 MacBook Pro featuring faster neural engine'
    );
    expect(englishSim).toBeGreaterThanOrEqual(0.58);

    const unrelatedSim = titleSimilarity(
      'スズキがレアメタル使わないEV電池生産へ',
      'アメリカンドッグ69円、セブンが26日から揚げ物半額セール'
    );
    expect(unrelatedSim).toBeLessThan(0.2);

    // Short titles (< 6 chars) must not fuzzy-match unless identical
    expect(titleSimilarity('テスト1', 'テスト2')).toBe(0);
    expect(titleSimilarity('テスト', 'テスト')).toBe(1);
  });

  test('dedupeArticles collapses duplicate URLs and similar titles while prioritizing saved > prefetched > newest', () => {
    const olderNormal = makeArticle({
      id: 'a-1',
      siteName: 'サイトA',
      title: '【悲報】セブンイレブン、26日から揚げ物半額セールｗｗｗ',
      url: 'https://site-a.example/1',
      publishedAt: 1000,
    });
    const prefetchedDup = makeArticle({
      id: 'a-2',
      siteName: 'サイトB',
      title: '【朗報】セブンイレブン、26日から揚げ物半額セール！',
      url: 'https://site-b.example/2',
      publishedAt: 900,
      isPrefetched: true,
    });
    const urlDupSaved = makeArticle({
      id: 'a-3',
      siteName: 'サイトC',
      title: '別の見出しだけどURLが同じ記事',
      url: 'https://site-a.example/1?utm_source=twitter',
      publishedAt: 800,
      isSaved: true,
    });
    const distinct = makeArticle({
      id: 'b-1',
      siteName: 'サイトD',
      title: 'スズキがレアメタル使わないEV電池を量産開始',
      url: 'https://site-d.example/9',
      publishedAt: 1200,
    });

    const result = dedupeArticles([olderNormal, prefetchedDup, urlDupSaved, distinct]);
    expect(result.hiddenCount).toBe(2);
    expect(result.articles.map((a) => a.id)).toEqual(['a-3', 'b-1']);
  });

  test('dedupeArticles never hides a bookmarked article when both duplicates are saved', () => {
    const savedA = makeArticle({
      id: 's-1',
      title: '【速報】新型Switch 2 の発売日が正式発表される',
      url: 'https://site-a.example/s1',
      isSaved: true,
    });
    const savedB = makeArticle({
      id: 's-2',
      title: '【朗報】新型Switch 2 の発売日が正式発表される！',
      url: 'https://site-b.example/s2',
      isSaved: true,
    });

    const result = dedupeArticles([savedA, savedB]);
    expect(result.hiddenCount).toBe(0);
    expect(result.articles.map((a) => a.id)).toEqual(['s-1', 's-2']);
  });

  test('dedupeArticles scales cleanly to 1,500 distinct articles without blocking', () => {
    const alphabet = 'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをん';
    const largeList = Array.from({ length: 1500 }, (_, i) => {
      let state = (i + 1) * 2654435761;
      let title = '';
      for (let c = 0; c < 24; c += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        title += alphabet[state % alphabet.length];
      }
      return makeArticle({
        id: `perf-${i}`,
        url: `https://example.com/perf/${i}`,
        title,
        publishedAt: 1_700_000_000_000 - i * 1000,
      });
    });

    const startMs = Date.now();
    const result = dedupeArticles(largeList);
    const elapsedMs = Date.now() - startMs;

    expect(result.articles.length).toBeGreaterThan(1400);
    expect(elapsedMs).toBeLessThan(1500);
  });
});
