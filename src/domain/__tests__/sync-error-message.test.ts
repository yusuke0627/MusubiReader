import { formatSyncErrorMessage } from '../sync-error-message';

describe('formatSyncErrorMessage', () => {
  test('returns null when every feed succeeded', () => {
    expect(
      formatSyncErrorMessage({
        fetchedFeeds: 4,
        failedFeeds: 0,
        failedFeedNames: [],
      })
    ).toBeNull();
  });

  test('names the failed feeds on a partial sync failure', () => {
    expect(
      formatSyncErrorMessage({
        fetchedFeeds: 8,
        failedFeeds: 2,
        failedFeedNames: ['IT速報', '哲学ニュースnwk'],
      })
    ).toBe('取得できませんでした: IT速報、哲学ニュースnwk');
  });

  test('names the failed feeds when every feed failed', () => {
    expect(
      formatSyncErrorMessage({
        fetchedFeeds: 0,
        failedFeeds: 2,
        failedFeedNames: ['IT速報', 'キニ速'],
      })
    ).toBe(
      'フィードを取得できませんでした: IT速報、キニ速。通信状態を確認して再度お試しください。'
    );
  });
});
