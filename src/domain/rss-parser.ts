import { XMLParser } from 'fast-xml-parser';
import iconv from 'iconv-lite';
import {
  detectBomOrHeaderCharset,
  normalizeCharset,
  readAsciiPrefix,
} from './charset';
import { isValidHttpUrl } from './catalog-merge';
import type { ParsedFeedItem } from './types';

const CDATA_SPLIT_REGEX = /(<!\[CDATA\[[\s\S]*?\]\]>)/g;
const BARE_AMP_REGEX = /&(?!(?:[a-zA-Z][a-zA-Z0-9]*|#\d+|#x[0-9a-fA-F]+);)/g;
const HTML_TAG_REGEX = /<!--[\s\S]*?-->|<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s+[^<>]*)?\/?>/g;

const HTML_NAMED_ENTITIES: Record<string, string> = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&#39;': "'",
};

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  trimValues: true,
  processEntities: true,
  isArray: (tagName) =>
    tagName === 'item' ||
    tagName === 'entry' ||
    tagName === 'category' ||
    tagName === 'dc:subject' ||
    tagName === 'link',
});

function detectEncoding(bytes: Uint8Array, contentType?: string): string {
  const fromBomOrHeader = detectBomOrHeaderCharset(bytes, contentType);
  if (fromBomOrHeader) {
    return fromBomOrHeader;
  }

  const head = readAsciiPrefix(bytes);
  const xmlDeclMatch = /<\?xml[^>]*encoding\s*=\s*["']([a-zA-Z0-9._-]+)["']/i.exec(head);
  const xmlCharset = normalizeCharset(xmlDeclMatch?.[1]);
  if (xmlCharset) {
    return xmlCharset;
  }

  return 'utf-8';
}

export const MAX_ITEMS_PER_FEED = 50;

const MAX_CONTENT_BLOCK_CHARS = 1200;
const CONTENT_ENCODED_BLOCK_REGEX =
  /<content:encoded\b[^>]*>([\s\S]*?)<\/content:encoded>/gi;
const ITEM_OR_ENTRY_CLOSE_REGEX = /<\/(item|entry)\s*>/gi;

/**
 * Slices oversized feeds (e.g. 1,000+ historical items in OpenAI News / gihyo.jp)
 * right after the Nth `</item>` or `</entry>` BEFORE XML parsing so Hermes never
 * stalls for seconds parsing years-old archive entries.
 */
function truncateFeedItemsBeforeParse(
  xml: string,
  maxItems: number = MAX_ITEMS_PER_FEED
): string {
  ITEM_OR_ENTRY_CLOSE_REGEX.lastIndex = 0;
  let count = 0;
  let lastTag = '';
  let cutIndex = -1;
  let match: RegExpExecArray | null;

  while ((match = ITEM_OR_ENTRY_CLOSE_REGEX.exec(xml)) !== null) {
    count += 1;
    if (count === maxItems) {
      lastTag = match[1].toLowerCase();
      cutIndex = match.index + match[0].length;
      break;
    }
  }

  if (cutIndex === -1) {
    return xml;
  }

  const head = xml.slice(0, cutIndex);
  if (lastTag === 'entry') {
    return `${head}</feed>`;
  }
  const rdfMatch = /<((?:rdf:)?RDF)\b/i.exec(head.slice(0, 1024));
  if (rdfMatch) {
    return `${head}</${rdfMatch[1]}>`;
  }
  return `${head}</channel></rss>`;
}

/**
 * Truncates oversized `<content:encoded>` HTML payloads (common in Japanese
 * Livedoor/matome RDF feeds, often 50KB+ per item) before XML parsing so
 * `fast-xml-parser` only processes lightweight metadata and short summaries.
 */
function stripBloatedContentBlocks(xml: string): string {
  if (!xml.includes('content:encoded')) {
    return xml;
  }
  return xml.replace(CONTENT_ENCODED_BLOCK_REGEX, (fullMatch, inner: string) => {
    if (fullMatch.length <= MAX_CONTENT_BLOCK_CHARS) {
      return fullMatch;
    }
    const cleaned = inner
      .replace(/<!\[CDATA\[/g, '')
      .replace(/\]\]>/g, '')
      .slice(0, MAX_SUMMARY_SOURCE_CHARS);
    return `<content:encoded><![CDATA[${cleaned}]]></content:encoded>`;
  });
}

function sanitizeXml(xml: string): string {
  return xml
    .split(CDATA_SPLIT_REGEX)
    .map((segment) =>
      segment.startsWith('<![CDATA[')
        ? segment
        : segment.replace(BARE_AMP_REGEX, '&amp;')
    )
    .join('');
}

function extractText(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'string') {
    return value.trim();
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value).trim();
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const text = extractText(entry);
      if (text) {
        return text;
      }
    }
    return '';
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if ('#text' in record) {
      return extractText(record['#text']);
    }
    if ('__cdata' in record) {
      return extractText(record.__cdata);
    }
  }
  return '';
}

const MAX_SUMMARY_SOURCE_CHARS = 800;

function decodeTextBytes(bytes: Uint8Array, encoding: string): string {
  if (encoding === 'utf-8' && typeof TextDecoder !== 'undefined') {
    try {
      return new TextDecoder('utf-8').decode(bytes);
    } catch {
      // Fall through to iconv-lite on environments without utf-8 TextDecoder support.
    }
  }
  return iconv.decode(bytes, encoding);
}

function decodeHtmlText(raw: string): string {
  if (!raw) {
    return '';
  }
  const bounded =
    raw.length > MAX_SUMMARY_SOURCE_CHARS
      ? raw.slice(0, MAX_SUMMARY_SOURCE_CHARS)
      : raw;
  const stripped = bounded.replace(HTML_TAG_REGEX, ' ');
  const decoded = stripped
    .replace(/&(?:nbsp|amp|lt|gt|quot|apos|#39);/gi, (entity) => {
      return HTML_NAMED_ENTITIES[entity.toLowerCase()] ?? entity;
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    });

  return decoded.replace(/\s+/g, ' ').trim();
}

function parseTimestamp(value: unknown): number {
  const raw = extractText(value);
  if (!raw) {
    return 0;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function extractCategories(...sources: unknown[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const source of sources) {
    if (!source) {
      continue;
    }
    const list = Array.isArray(source) ? source : [source];
    for (const entry of list) {
      let category = '';
      if (entry && typeof entry === 'object') {
        const record = entry as Record<string, unknown>;
        category = extractText(record['@_term'] ?? record['@_label'] ?? record['#text']);
      } else {
        category = extractText(entry);
      }
      if (category && !seen.has(category)) {
        seen.add(category);
        result.push(category);
      }
    }
  }

  return result;
}

function extractAtomLink(links: unknown): string {
  if (!links) {
    return '';
  }
  const list = Array.isArray(links) ? links : [links];

  for (const link of list) {
    if (link && typeof link === 'object') {
      const record = link as Record<string, unknown>;
      const rel = extractText(record['@_rel']);
      const href = extractText(record['@_href']);
      if (href && (!rel || rel === 'alternate')) {
        return href;
      }
    }
  }

  for (const link of list) {
    if (link && typeof link === 'object') {
      const href = extractText((link as Record<string, unknown>)['@_href']);
      if (href) {
        return href;
      }
    }
    const text = extractText(link);
    if (text) {
      return text;
    }
  }

  return '';
}

function extractRssLink(item: Record<string, unknown>): string {
  const link = extractText(item.link);
  if (link) {
    return link;
  }
  const guid = extractText(item.guid);
  if (guid.startsWith('http://') || guid.startsWith('https://')) {
    return guid;
  }
  return extractText(item['@_rdf:about']);
}

function buildParsedItem(fields: {
  rawTitle: unknown;
  url: string;
  rawSummary: string;
  rawDate: unknown;
  categorySources: unknown[];
}): ParsedFeedItem | null {
  const title = decodeHtmlText(extractText(fields.rawTitle));
  const url = isValidHttpUrl(fields.url) ? fields.url.trim() : '';
  if (!title && !url) {
    return null;
  }
  if (!url) {
    return null;
  }
  return {
    title,
    url,
    summary: decodeHtmlText(fields.rawSummary),
    publishedAt: parseTimestamp(fields.rawDate),
    categories: extractCategories(...fields.categorySources),
  };
}

function normalizeRssItems(rawItems: unknown): ParsedFeedItem[] {
  if (!Array.isArray(rawItems)) {
    return [];
  }

  const items: ParsedFeedItem[] = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const item = raw as Record<string, unknown>;
    const normalized = buildParsedItem({
      rawTitle: item.title,
      url: extractRssLink(item),
      rawSummary: extractText(item.description) || extractText(item['content:encoded']),
      rawDate: item.pubDate ?? item['dc:date'],
      categorySources: [item.category, item['dc:subject']],
    });
    if (normalized) {
      items.push(normalized);
    }
  }

  return items;
}

function normalizeAtomEntries(rawEntries: unknown): ParsedFeedItem[] {
  if (!Array.isArray(rawEntries)) {
    return [];
  }

  const items: ParsedFeedItem[] = [];
  for (const raw of rawEntries) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const entry = raw as Record<string, unknown>;
    const normalized = buildParsedItem({
      rawTitle: entry.title,
      url: extractAtomLink(entry.link),
      rawSummary: extractText(entry.summary) || extractText(entry.content),
      rawDate: entry.updated ?? entry.published,
      categorySources: [entry.category],
    });
    if (normalized) {
      items.push(normalized);
    }
  }

  return items;
}

/**
 * Parses an already-decoded RSS 1.0 (RDF), RSS 2.0, or Atom XML string.
 * Strips oversized `<content:encoded>` payloads prior to parsing for fast
 * main-thread execution on mobile JS engines (Hermes).
 */
export function parseFeedXml(rawXml: string): ParsedFeedItem[] {
  const trimmed = rawXml?.trim();
  if (!trimmed || !trimmed.includes('<')) {
    return [];
  }

  try {
    const truncated = truncateFeedItemsBeforeParse(trimmed);
    const compact = stripBloatedContentBlocks(truncated);
    const sanitized = sanitizeXml(compact);
    const parsed = xmlParser.parse(sanitized) as Record<string, unknown> | undefined;
    if (!parsed || typeof parsed !== 'object') {
      return [];
    }

    // RSS 2.0
    const rss = parsed.rss as Record<string, unknown> | undefined;
    const channel = rss?.channel as Record<string, unknown> | undefined;
    if (channel && 'item' in channel) {
      return normalizeRssItems(channel.item);
    }

    // RSS 1.0 (RDF)
    const rdf = (parsed['rdf:RDF'] ?? parsed.RDF) as Record<string, unknown> | undefined;
    if (rdf && 'item' in rdf) {
      return normalizeRssItems(rdf.item);
    }

    // Atom
    const feed = parsed.feed as Record<string, unknown> | undefined;
    if (feed && 'entry' in feed) {
      return normalizeAtomEntries(feed.entry);
    }

    return [];
  } catch {
    return [];
  }
}

/**
 * Parses RSS 1.0 (RDF), RSS 2.0, or Atom bytes into normalized feed items.
 * Handles Japanese charsets (UTF-8, Shift_JIS, EUC-JP), bare ampersands,
 * and returns an empty array on unrecoverable input without throwing.
 */
export function parseFeedBytes(bytes: Uint8Array, contentType?: string): ParsedFeedItem[] {
  if (!bytes || bytes.length === 0) {
    return [];
  }

  try {
    const encoding = detectEncoding(bytes, contentType);
    const decoded = decodeTextBytes(bytes, encoding);
    return parseFeedXml(decoded);
  } catch {
    return [];
  }
}
