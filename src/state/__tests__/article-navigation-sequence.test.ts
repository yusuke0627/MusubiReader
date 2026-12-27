import {
  clearArticleNavigationSequence,
  getArticleNavigationPosition,
  getArticleNavigationSequence,
  releaseArticleNavigationSequence,
  retainArticleNavigationSequence,
  setArticleNavigationSequence,
} from '../article-navigation-sequence';

describe('article navigation sequence', () => {
  beforeEach(() => {
    clearArticleNavigationSequence();
  });

  afterEach(() => {
    clearArticleNavigationSequence();
  });

  test('stores a frozen unique order and reports neighbors', () => {
    setArticleNavigationSequence(['a', 'b', 'b', ' ', 'c']);
    expect(getArticleNavigationSequence()).toEqual(['a', 'b', 'c']);
    expect(getArticleNavigationPosition('b')).toEqual({
      index: 1,
      total: 3,
      previousId: 'a',
      nextId: 'c',
    });
    expect(getArticleNavigationPosition('a')?.previousId).toBeNull();
    expect(getArticleNavigationPosition('c')?.nextId).toBeNull();
    expect(getArticleNavigationPosition('missing')).toBeNull();
  });

  test('keeps the sequence across a retain that cancels a pending release', async () => {
    setArticleNavigationSequence(['a', 'b']);
    releaseArticleNavigationSequence();
    retainArticleNavigationSequence();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(getArticleNavigationSequence()).toEqual(['a', 'b']);
  });

  test('clears the sequence after release when the reader does not remount', async () => {
    setArticleNavigationSequence(['a', 'b']);
    releaseArticleNavigationSequence();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(getArticleNavigationSequence()).toBeNull();
  });
});
