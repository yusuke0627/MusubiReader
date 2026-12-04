import { type Href, useRouter } from 'expo-router';
import { useCallback, useRef } from 'react';
import type { Article } from '../domain/types';

export const ARTICLE_NAVIGATION_COOLDOWN_MS = 800;

/**
 * Guards article navigation against rapid repeat taps (e.g. while background
 * sync is active) so the same `/article/[id]` screen is never pushed multiple
 * times onto the navigation stack.
 */
export function useOpenArticle(
  cooldownMs: number = ARTICLE_NAVIGATION_COOLDOWN_MS
): (article: Article) => void {
  const router = useRouter();
  const lastNavigatedAtRef = useRef<number>(0);

  return useCallback(
    (article: Article) => {
      const now = Date.now();
      if (now - lastNavigatedAtRef.current < cooldownMs) {
        return;
      }
      lastNavigatedAtRef.current = now;
      router.push(`/article/${article.id}` as Href);
    },
    [router, cooldownMs]
  );
}
