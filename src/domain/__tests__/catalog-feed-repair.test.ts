import defaultPacks from '../../../assets/catalog/default-packs.json';
import { repairKnownUnreachableCatalogFeeds } from '../catalog-feed-repair';
import type { RemoteCatalog } from '../types';

function staleCatalog(): RemoteCatalog {
  return {
    schemaVersion: 1,
    updatedAt: '2026-11-26T04:35:00Z',
    packs: [
      {
        packId: 'matome-5ch',
        name: '5chまとめ',
        description: 'まとめ',
        defaultEnabled: true,
        feeds: [
          {
            packId: 'matome-5ch',
            siteId: 'it-sokuhou',
            name: 'IT速報',
            rssUrl: 'https://blog.livedoor.jp/itsoku/index.rdf',
            category: 'IT・ガジェット',
            deprecated: false,
          },
          {
            packId: 'matome-5ch',
            siteId: 'himasoku',
            name: '暇人速報',
            rssUrl: 'https://himasoku.com/index.rdf',
            category: 'ニュース・雑談',
            deprecated: false,
          },
          {
            packId: 'matome-5ch',
            siteId: 'kinisoku',
            name: 'キニ速',
            rssUrl: 'https://blog.livedoor.jp/kinisoku/index.rdf',
            category: 'ライフスタイル',
            deprecated: false,
          },
          {
            packId: 'matome-5ch',
            siteId: 'nwknews',
            name: '哲学ニュースnwk',
            rssUrl: 'https://blog.livedoor.jp/nwknews/index.rdf',
            category: '教養・雑学',
            deprecated: false,
          },
          {
            packId: 'matome-5ch',
            siteId: 'hamusoku',
            name: 'ハムスター速報',
            rssUrl: 'https://hamusoku.com/index.rdf',
            category: 'ニュース・雑談',
            deprecated: false,
          },
        ],
      },
    ],
  };
}

describe('repairKnownUnreachableCatalogFeeds', () => {
  test('rewrites the two HTTPS feeds and drops the HTTP-only sites', () => {
    const repaired = repairKnownUnreachableCatalogFeeds(staleCatalog());
    const feeds = repaired.packs[0]?.feeds ?? [];

    expect(feeds.map((feed) => feed.siteId)).toEqual([
      'it-sokuhou',
      'nwknews',
      'hamusoku',
    ]);
    expect(feeds.find((feed) => feed.siteId === 'it-sokuhou')?.rssUrl).toBe(
      'https://itsoku.org/index.rdf'
    );
    expect(feeds.find((feed) => feed.siteId === 'nwknews')?.rssUrl).toBe(
      'https://nwknews.jp/index.rdf'
    );
  });

  test('leaves a later catalog URL and the bundled catalog unchanged', () => {
    const later: RemoteCatalog = {
      ...staleCatalog(),
      packs: [
        {
          ...staleCatalog().packs[0]!,
          feeds: [
            {
              packId: 'matome-5ch',
              siteId: 'it-sokuhou',
              name: 'IT速報',
              rssUrl: 'https://cdn.example.jp/itsoku/new.rdf',
              category: 'IT・ガジェット',
              deprecated: false,
            },
          ],
        },
      ],
    };

    expect(repairKnownUnreachableCatalogFeeds(later)).toBe(later);
    expect(repairKnownUnreachableCatalogFeeds(defaultPacks)).toBe(defaultPacks);
  });
});
