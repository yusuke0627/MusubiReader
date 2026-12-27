export interface SyncFailureSummary {
  readonly fetchedFeeds: number;
  readonly failedFeeds: number;
  readonly failedFeedNames?: readonly string[];
}

/**
 * Builds the home and sources sync-failure banner. Site names are included
 * when the sync result provides them so a persistent failure is identifiable.
 */
export function formatSyncErrorMessage(
  result: SyncFailureSummary
): string | null {
  if (result.failedFeeds <= 0) {
    return null;
  }

  const names = (result.failedFeedNames ?? [])
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  const named = names.length > 0 ? `: ${names.join('、')}` : '';

  if (result.fetchedFeeds === 0) {
    return `フィードを取得できませんでした${named}。通信状態を確認して再度お試しください。`;
  }

  if (named) {
    return `取得できませんでした${named}`;
  }

  return `${result.failedFeeds}件のフィードを取得できませんでした。`;
}
