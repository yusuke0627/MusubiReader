import { type Href, useRouter } from 'expo-router';
import { useCallback, useRef } from 'react';
import type { Article } from '../domain/types';
import {
  clearArticleNavigationSequence,
  setArticleNavigationSequence,
} from '../state/article-navigation-sequence';

export const ARTICLE_NAVIGATION_COOLDOWN_MS = 800;

export interface UseOpenArticleOptions {
  getSequenceIds?: () => readonly string[];
}

/**
 * Guards article navigation against rapid repeat taps (e.g. while background
 * sync is active) so the same `/article/[id]` screen is never pushed multiple
 * times onto the navigation stack.
 */
export function useOpenArticle(
  options: UseOpenArticleOptions | number = {},
  cooldownMs: number = ARTICLE_NAVIGATION_COOLDOWN_MS
): (article: Article) => void {
  const resolvedOptions = typeof options === 'number' ? {} : options;
  const resolvedCooldown =
    typeof options === 'number' ? options : cooldownMs;
  const router = useRouter();
  const lastNavigatedAtRef = useRef<number>(0);
  const getSequenceIdsRef = useRef(resolvedOptions.getSequenceIds);
  getSequenceIdsRef.current = resolvedOptions.getSequenceIds;

  return useCallback(
    (article: Article) => {
      const now = Date.now();
      if (now - lastNavigatedAtRef.current < resolvedCooldown) {
        return;
      }
      lastNavigatedAtRef.current = now;
      const getSequenceIds = getSequenceIdsRef.current;
      if (getSequenceIds) {
        setArticleNavigationSequence(getSequenceIds());
      } else {
        clearArticleNavigationSequence();
      }
      router.push(`/article/${article.id}` as Href);
    },
    [router, resolvedCooldown]
  );
}
