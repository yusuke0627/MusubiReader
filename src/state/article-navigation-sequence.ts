export interface ArticleNavigationPosition {
  index: number;
  total: number;
  previousId: string | null;
  nextId: string | null;
}

let sequence: readonly string[] | null = null;
let releaseTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function normalizeIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of ids) {
    const id = raw.trim();
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    normalized.push(id);
  }
  return normalized;
}

export function subscribeArticleNavigationSequence(
  listener: () => void
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getArticleNavigationSequence(): readonly string[] | null {
  return sequence;
}

export function setArticleNavigationSequence(ids: readonly string[]): void {
  if (releaseTimer !== null) {
    clearTimeout(releaseTimer);
    releaseTimer = null;
  }
  const normalized = normalizeIds(ids);
  sequence = normalized.length > 0 ? normalized : null;
  emit();
}

export function clearArticleNavigationSequence(): void {
  if (releaseTimer !== null) {
    clearTimeout(releaseTimer);
    releaseTimer = null;
  }
  if (sequence === null) {
    return;
  }
  sequence = null;
  emit();
}

/** Keep the frozen order across a same-screen article replace/remount. */
export function retainArticleNavigationSequence(): void {
  if (releaseTimer !== null) {
    clearTimeout(releaseTimer);
    releaseTimer = null;
  }
}

/** Drop the frozen order after the reader actually leaves the stack. */
export function releaseArticleNavigationSequence(): void {
  if (releaseTimer !== null) {
    clearTimeout(releaseTimer);
  }
  releaseTimer = setTimeout(() => {
    releaseTimer = null;
    if (sequence === null) {
      return;
    }
    sequence = null;
    emit();
  }, 0);
}

export function getArticleNavigationPosition(
  articleId: string
): ArticleNavigationPosition | null {
  if (!sequence || !articleId) {
    return null;
  }
  const index = sequence.indexOf(articleId);
  if (index < 0) {
    return null;
  }
  return {
    index,
    total: sequence.length,
    previousId: index > 0 ? sequence[index - 1] ?? null : null,
    nextId: index < sequence.length - 1 ? sequence[index + 1] ?? null : null,
  };
}
