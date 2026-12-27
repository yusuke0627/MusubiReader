import { useSyncExternalStore } from 'react';
import {
  getArticleNavigationPosition,
  getArticleNavigationSequence,
  subscribeArticleNavigationSequence,
  type ArticleNavigationPosition,
} from '../state/article-navigation-sequence';

export function useArticleNavigationPosition(
  articleId: string
): ArticleNavigationPosition | null {
  const sequence = useSyncExternalStore(
    subscribeArticleNavigationSequence,
    getArticleNavigationSequence,
    getArticleNavigationSequence
  );
  if (!sequence) {
    return null;
  }
  return getArticleNavigationPosition(articleId);
}
