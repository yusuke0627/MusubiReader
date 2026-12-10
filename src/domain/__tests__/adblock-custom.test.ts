import {
  buildCustomContentRuleEntries,
  exportCustomAdBlockRulesJson,
  getCustomHideSelectorsForUrl,
  isSafeCssSelector,
  mergeAdBlockRulesJson,
  normalizeAdBlockDomain,
} from '../adblock-rules';
import type { CustomAdBlockRule } from '../types';

describe('adaptive ad-block custom rules', () => {
  test('normalizes domains from hostnames and URLs while rejecting invalid inputs', () => {
    expect(normalizeAdBlockDomain('https://www.Ad-Network.Example.jp/banner?x=1')).toBe(
      'ad-network.example.jp'
    );
    expect(normalizeAdBlockDomain('  WWW.Tracking.Net  ')).toBe('tracking.net');
    expect(normalizeAdBlockDomain('localhost')).toBeNull();
    expect(normalizeAdBlockDomain('')).toBeNull();
    expect(normalizeAdBlockDomain('not a domain!')).toBeNull();
  });

  test('validates CSS selectors safely', () => {
    expect(isSafeCssSelector('#sticky-ad-banner')).toBe(true);
    expect(isSafeCssSelector('div.ad-slot.floating')).toBe(true);
    expect(isSafeCssSelector('#article-contents > span:nth-of-type(1)')).toBe(true);
    expect(isSafeCssSelector('')).toBe(false);
    expect(isSafeCssSelector('div{display:block}')).toBe(false);
    expect(isSafeCssSelector('<script>alert(1)</script>')).toBe(false);
    expect(isSafeCssSelector('a[href="javascript:alert(1)"]')).toBe(false);
  });

  test('merges domain and selector rules into base WKContentRuleList JSON without duplicates', () => {
    const baseJson = JSON.stringify([
      {
        trigger: { 'url-filter': '^https?://([a-z0-9-]+\\.)*existing\\.ad(/|$)' },
        action: { type: 'block' },
      },
    ]);

    const customRules: CustomAdBlockRule[] = [
      {
        id: 'r1',
        ruleType: 'domain',
        pattern: 'new-tracker.example',
        siteHost: 'blog.example.jp',
        sampleUrl: 'https://blog.example.jp/post/1',
        createdAt: 1000,
      },
      {
        id: 'r2',
        ruleType: 'domain',
        pattern: 'www.new-tracker.example',
        siteHost: 'blog.example.jp',
        sampleUrl: 'https://blog.example.jp/post/2',
        createdAt: 2000,
      },
      {
        id: 'r3',
        ruleType: 'selector',
        pattern: 'div.annoying-banner',
        siteHost: 'blog.example.jp',
        sampleUrl: 'https://blog.example.jp/post/1',
        createdAt: 3000,
      },
    ];

    const merged = JSON.parse(mergeAdBlockRulesJson(baseJson, customRules)) as Array<{
      trigger: Record<string, unknown>;
      action: Record<string, unknown>;
    }>;

    // 1 base + 1 deduplicated domain + 1 selector = 3
    expect(merged).toHaveLength(3);
    expect(merged[1].action).toEqual({ type: 'block' });
    expect(merged[1].trigger['url-filter']).toContain('new-tracker\\.example');
    expect(merged[2]).toEqual({
      trigger: {
        'url-filter': '.*',
        'if-domain': ['*blog.example.jp'],
      },
      action: {
        type: 'css-display-none',
        selector: 'div.annoying-banner',
      },
    });

    const exported = JSON.parse(
      exportCustomAdBlockRulesJson(customRules)
    ) as unknown[];
    expect(exported).toHaveLength(2);
    expect(buildCustomContentRuleEntries(customRules)).toHaveLength(2);
  });

  test('filters custom hide selectors for matching article host and subdomains', () => {
    const rules: CustomAdBlockRule[] = [
      {
        id: 's1',
        ruleType: 'selector',
        pattern: '.site-a-ad',
        siteHost: 'alfalfa.example.jp',
        sampleUrl: '',
        createdAt: 1000,
      },
      {
        id: 's2',
        ruleType: 'selector',
        pattern: '.site-b-ad',
        siteHost: 'other.example.jp',
        sampleUrl: '',
        createdAt: 2000,
      },
      {
        id: 's3',
        ruleType: 'selector',
        pattern: '.global-ad',
        siteHost: '',
        sampleUrl: '',
        createdAt: 3000,
      },
      {
        id: 'd1',
        ruleType: 'domain',
        pattern: 'ads.example.com',
        siteHost: 'alfalfa.example.jp',
        sampleUrl: '',
        createdAt: 4000,
      },
    ];

    expect(
      getCustomHideSelectorsForUrl(
        'https://sp.alfalfa.example.jp/archives/123',
        rules
      )
    ).toEqual(['.site-a-ad', '.global-ad']);
  });
});
