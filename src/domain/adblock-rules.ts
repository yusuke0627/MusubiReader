import type { CustomAdBlockRule } from './types';

interface ContentRuleEntry {
  trigger: {
    'url-filter': string;
    'load-type'?: string[];
    'if-domain'?: string[];
  };
  action: {
    type: 'block' | 'css-display-none';
    selector?: string;
  };
}

const DOMAIN_HOST_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

const UNSAFE_SELECTOR_PATTERN = /[{};<>\\\r\n\0]|javascript:|expression\(/i;

/**
 * Normalizes a host or URL string into a lowercase hostname suitable for
 * WKContentRuleList domain rules, or returns null if invalid.
 */
export function normalizeAdBlockDomain(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }

  let host = trimmed;
  if (trimmed.includes('://')) {
    try {
      host = new URL(trimmed).hostname.toLowerCase();
    } catch {
      return null;
    }
  } else {
    host = trimmed.replace(/^https?:\/\//i, '').split(/[/?#:]/)[0] ?? '';
  }

  host = host.replace(/^\.+|\.+$/g, '').replace(/^www\./, '');
  if (!host || host.length > 253 || !DOMAIN_HOST_PATTERN.test(host)) {
    return null;
  }
  return host;
}

/**
 * Validates that a CSS selector is non-empty, bounded in length, and free of
 * characters that could break WKContentRuleList or injected style blocks.
 */
export function isSafeCssSelector(selector: string): boolean {
  const trimmed = selector.trim();
  if (!trimmed || trimmed.length > 240) {
    return false;
  }
  if (UNSAFE_SELECTOR_PATTERN.test(trimmed)) {
    return false;
  }
  return true;
}

function escapeRegexForUrlFilter(host: string): string {
  return host.replace(/\./g, '\\.');
}

/**
 * Converts user-accumulated custom ad-block rules into WKContentRuleList entries.
 */
export function buildCustomContentRuleEntries(
  customRules: readonly CustomAdBlockRule[]
): ContentRuleEntry[] {
  const entries: ContentRuleEntry[] = [];
  const seenKeys = new Set<string>();

  for (const rule of customRules) {
    if (rule.ruleType === 'domain') {
      const host = normalizeAdBlockDomain(rule.pattern);
      if (!host) {
        continue;
      }
      const key = `domain:${host}`;
      if (seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);
      entries.push({
        trigger: {
          'url-filter': `^https?://([a-z0-9-]+\\.)*${escapeRegexForUrlFilter(host)}(/|$)`,
          'load-type': ['third-party'],
        },
        action: { type: 'block' },
      });
    } else if (rule.ruleType === 'selector') {
      const selector = rule.pattern.trim();
      if (!isSafeCssSelector(selector)) {
        continue;
      }
      const siteHost = normalizeAdBlockDomain(rule.siteHost);
      const key = `selector:${siteHost ?? '*'}:${selector}`;
      if (seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);
      const trigger: ContentRuleEntry['trigger'] = {
        'url-filter': '.*',
      };
      if (siteHost) {
        trigger['if-domain'] = [`*${siteHost}`];
      }
      entries.push({
        trigger,
        action: {
          type: 'css-display-none',
          selector,
        },
      });
    }
  }

  return entries;
}

/**
 * Merges user-accumulated custom rules into a base WKContentRuleList JSON array.
 * Falls back to `baseRulesJson` unchanged if the base JSON cannot be parsed.
 */
export function mergeAdBlockRulesJson(
  baseRulesJson: string,
  customRules: readonly CustomAdBlockRule[]
): string {
  if (customRules.length === 0) {
    return baseRulesJson;
  }

  let baseParsed: unknown;
  try {
    baseParsed = JSON.parse(baseRulesJson);
  } catch {
    return baseRulesJson;
  }
  if (!Array.isArray(baseParsed)) {
    return baseRulesJson;
  }

  const customEntries = buildCustomContentRuleEntries(customRules);
  if (customEntries.length === 0) {
    return baseRulesJson;
  }

  const existingSignatures = new Set(
    baseParsed.map((item) => JSON.stringify(item))
  );
  const merged = [...baseParsed];
  for (const entry of customEntries) {
    const sig = JSON.stringify(entry);
    if (!existingSignatures.has(sig)) {
      existingSignatures.add(sig);
      merged.push(entry);
    }
  }

  return JSON.stringify(merged);
}

/**
 * Exports user-accumulated rules as pretty-printed WKContentRuleList JSON
 * ready to be pasted into `assets/adblock/default-rules.json` or remote rules.
 */
export function exportCustomAdBlockRulesJson(
  customRules: readonly CustomAdBlockRule[]
): string {
  const entries = buildCustomContentRuleEntries(customRules);
  return JSON.stringify(entries, null, 2);
}

/**
 * Returns deduplicated CSS selectors applicable to the given article URL's host
 * for runtime cosmetic hiding (covers offline cached HTML and dynamic DOM).
 */
export function getCustomHideSelectorsForUrl(
  articleUrl: string,
  customRules: readonly CustomAdBlockRule[]
): string[] {
  const targetHost = normalizeAdBlockDomain(articleUrl);
  const selectors: string[] = [];
  const seen = new Set<string>();

  for (const rule of customRules) {
    if (rule.ruleType !== 'selector') {
      continue;
    }
    const selector = rule.pattern.trim();
    if (!isSafeCssSelector(selector)) {
      continue;
    }
    const ruleHost = normalizeAdBlockDomain(rule.siteHost);
    const hostMatches =
      !ruleHost ||
      (targetHost !== null &&
        (targetHost === ruleHost || targetHost.endsWith(`.${ruleHost}`)));
    if (hostMatches && !seen.has(selector)) {
      seen.add(selector);
      selectors.push(selector);
    }
  }

  return selectors;
}
