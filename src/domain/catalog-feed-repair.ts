import type { FeedDefinition, RemoteCatalog } from './types';

/**
 * Remote catalog entries that iOS cannot fetch. Livedoor's shared
 * `blog.livedoor.jp` host and `himasoku.com` present an invalid certificate,
 * and the two retired sites publish feeds only over plain HTTP.
 */
const RETIRED_SITE_IDS = new Set(['himasoku', 'kinisoku']);

const RETIRED_FEED_URLS = new Set([
  'https://himasoku.com/index.rdf',
  'http://himasoku.com/index.rdf',
  'https://blog.livedoor.jp/kinisoku/index.rdf',
  'http://blog.livedoor.jp/kinisoku/index.rdf',
]);

const REPLACED_FEED_URLS = new Map<string, string>([
  ['https://blog.livedoor.jp/itsoku/index.rdf', 'https://itsoku.org/index.rdf'],
  ['http://blog.livedoor.jp/itsoku/index.rdf', 'https://itsoku.org/index.rdf'],
  ['https://blog.livedoor.jp/nwknews/index.rdf', 'https://nwknews.jp/index.rdf'],
  ['http://blog.livedoor.jp/nwknews/index.rdf', 'https://nwknews.jp/index.rdf'],
]);

function repairFeed(feed: FeedDefinition): FeedDefinition | null {
  if (RETIRED_SITE_IDS.has(feed.siteId) || RETIRED_FEED_URLS.has(feed.rssUrl)) {
    return null;
  }

  const replacement = REPLACED_FEED_URLS.get(feed.rssUrl);
  if (!replacement || replacement === feed.rssUrl) {
    return feed;
  }

  return { ...feed, rssUrl: replacement };
}

/**
 * Rewrites a stored or freshly downloaded catalog so known unreachable preset
 * feeds are corrected even when GitHub Pages still serves the previous JSON.
 * Unrelated feed URLs, including a later catalog replacement, are left alone.
 */
export function repairKnownUnreachableCatalogFeeds(
  catalog: RemoteCatalog
): RemoteCatalog {
  let changed = false;
  const packs = catalog.packs.map((pack) => {
    const feeds: FeedDefinition[] = [];
    for (const feed of pack.feeds) {
      const repaired = repairFeed(feed);
      if (repaired !== feed) {
        changed = true;
      }
      if (repaired) {
        feeds.push(repaired);
      }
    }
    if (feeds.length !== pack.feeds.length) {
      changed = true;
    }
    return { ...pack, feeds };
  });

  return changed ? { ...catalog, packs } : catalog;
}
