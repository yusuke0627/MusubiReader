import ExpoModulesCore
import Foundation
import NaturalLanguage
import SwiftUI
import UIKit
import WebKit
#if canImport(Translation)
import Translation
#endif

@MainActor
final class MusubiAdBlockRuleStore {
  static let shared = MusubiAdBlockRuleStore()
  static let ruleListIdentifier = "musubi-adblock"
  static let rulesDidUpdateNotification = Notification.Name("MusubiAdBlockRulesDidUpdate")

  private(set) var cachedRuleList: WKContentRuleList?

  private init() {}

  func lookupOrFetchRuleList(completion: @escaping (WKContentRuleList?) -> Void) {
    if let cachedRuleList {
      completion(cachedRuleList)
      return
    }

    guard let store = WKContentRuleListStore.default() else {
      completion(nil)
      return
    }

    store.lookUpContentRuleList(forIdentifier: Self.ruleListIdentifier) { [weak self] ruleList, _ in
      Task { @MainActor in
        if self?.cachedRuleList == nil, let ruleList {
          self?.cachedRuleList = ruleList
        }
        completion(self?.cachedRuleList)
      }
    }
  }

  func compileRules(
    primaryJson: String,
    fallbackJson: String?,
    completion: @escaping ([String: Bool]) -> Void
  ) {
    guard let store = WKContentRuleListStore.default() else {
      completion(["compiled": false, "usedFallback": false])
      return
    }

    store.compileContentRuleList(
      forIdentifier: Self.ruleListIdentifier,
      encodedContentRuleList: primaryJson
    ) { [weak self] ruleList, _ in
      Task { @MainActor in
        if let ruleList {
          self?.cachedRuleList = ruleList
          NotificationCenter.default.post(name: Self.rulesDidUpdateNotification, object: nil)
          completion(["compiled": true, "usedFallback": false])
          return
        }

        guard let fallbackJson, !fallbackJson.isEmpty, fallbackJson != primaryJson else {
          completion(["compiled": false, "usedFallback": false])
          return
        }

        store.compileContentRuleList(
          forIdentifier: Self.ruleListIdentifier,
          encodedContentRuleList: fallbackJson
        ) { [weak self] fallbackRuleList, _ in
          Task { @MainActor in
            if let fallbackRuleList {
              self?.cachedRuleList = fallbackRuleList
              NotificationCenter.default.post(name: Self.rulesDidUpdateNotification, object: nil)
              completion(["compiled": true, "usedFallback": true])
            } else {
              completion(["compiled": false, "usedFallback": true])
            }
          }
        }
      }
    }
  }
}

public final class MusubiWebView: ExpoView, WKNavigationDelegate, WKUIDelegate {
  var url: String = ""
  var offlineHtmlPath: String?
  var adBlockEnabled: Bool = true
  var preferOfflineCache: Bool = false
  var ignoreHttpCache: Bool = false
  var autoScrollEnabled: Bool = false
  var autoScrollSpeed: Double = 40.0
  var bilingualTranslationEnabled: Bool = false

  let onLoadStart = EventDispatcher()
  let onLoadEnd = EventDispatcher()
  let onAutoScrollStateChange = EventDispatcher()
  let onTranslationStateChange = EventDispatcher()

  private let webView: WKWebView
  private var displayLink: CADisplayLink?
  private var lastAutoScrollTimestamp: CFTimeInterval?
  private var didDisableIdleTimer = false
  private var appliedBilingualTranslationEnabled: Bool = false
  private var translationGeneration: UInt64 = 0
  private var translationHostController: UIViewController?
  private var translationBridgeBox: AnyObject?
  private var loadedUrl: String?
  private var appliedAdBlockEnabled: Bool?
  private var appliedPreferOfflineCache: Bool?
  private var allowedOfflineDirectory: URL?
  private var hasFinishedInitialLoad = false
  private var initialLoadFailed = false
  private var hasAttemptedOfflineFallback = false
  private var isShowingOfflineFallback = false
  private var isLoadInProgress = false
  private var loadStartedAt: CFTimeInterval?
  private var pendingTargetLoad = false
  private var pendingLoadGeneration: UInt64 = 0

  public required init(appContext: AppContext? = nil) {
    let configuration = WKWebViewConfiguration()
    configuration.allowsInlineMediaPlayback = true
    let createdWebView = WKWebView(frame: .zero, configuration: configuration)
    createdWebView.allowsBackForwardNavigationGestures = true
    self.webView = createdWebView

    super.init(appContext: appContext)

    createdWebView.navigationDelegate = self
    createdWebView.uiDelegate = self
    addSubview(createdWebView)

    NotificationCenter.default.addObserver(
      self,
      selector: #selector(handleRulesUpdated),
      name: MusubiAdBlockRuleStore.rulesDidUpdateNotification,
      object: nil
    )
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
    displayLink?.invalidate()
    displayLink = nil
    if didDisableIdleTimer {
      Task { @MainActor in
        UIApplication.shared.isIdleTimerDisabled = false
      }
    }
  }

  public override func willMove(toWindow newWindow: UIWindow?) {
    super.willMove(toWindow: newWindow)
    if newWindow == nil {
      stopAutoScrollLoop()
      if let host = translationHostController {
        host.willMove(toParent: nil)
        host.view.removeFromSuperview()
        host.removeFromParent()
        translationHostController = nil
        translationBridgeBox = nil
      }
    } else if autoScrollEnabled {
      startAutoScrollLoopIfNeeded()
    }
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    webView.frame = bounds
  }

  private func updateAutoScrollState() {
    if autoScrollEnabled && autoScrollSpeed > 0 {
      startAutoScrollLoopIfNeeded()
    } else {
      stopAutoScrollLoop()
    }
  }

  private func startAutoScrollLoopIfNeeded() {
    guard window != nil, displayLink == nil else {
      return
    }
    lastAutoScrollTimestamp = nil
    let link = CADisplayLink(target: self, selector: #selector(handleAutoScrollTick(_:)))
    link.add(to: .main, forMode: .common)
    displayLink = link
    if !didDisableIdleTimer {
      UIApplication.shared.isIdleTimerDisabled = true
      didDisableIdleTimer = true
    }
  }

  private func stopAutoScrollLoop() {
    displayLink?.invalidate()
    displayLink = nil
    lastAutoScrollTimestamp = nil
    if didDisableIdleTimer {
      UIApplication.shared.isIdleTimerDisabled = false
      didDisableIdleTimer = false
    }
  }

  @objc private func handleAutoScrollTick(_ link: CADisplayLink) {
    guard autoScrollEnabled, autoScrollSpeed > 0 else {
      stopAutoScrollLoop()
      return
    }

    let scrollView = webView.scrollView
    // Pause gently while the user touches or flings the page, then resume cleanly.
    if scrollView.isTracking || scrollView.isDragging || scrollView.isDecelerating {
      lastAutoScrollTimestamp = nil
      return
    }

    let now = link.timestamp
    guard let prev = lastAutoScrollTimestamp else {
      lastAutoScrollTimestamp = now
      return
    }
    lastAutoScrollTimestamp = now

    let dt = min(max(now - prev, 0), 0.1)
    let visibleHeight = scrollView.bounds.height
    let contentHeight = scrollView.contentSize.height
    let bottomInset = scrollView.adjustedContentInset.bottom
    let maxOffsetY = max(0, contentHeight - visibleHeight + bottomInset)

    if maxOffsetY <= 1 {
      return
    }

    let currentY = scrollView.contentOffset.y
    if currentY >= maxOffsetY - 0.5 {
      stopAutoScrollLoop()
      autoScrollEnabled = false
      onAutoScrollStateChange([
        "isScrolling": false,
        "reason": "end_reached",
      ])
      return
    }

    let nextY = min(maxOffsetY, currentY + CGFloat(autoScrollSpeed * dt))
    scrollView.setContentOffset(CGPoint(x: scrollView.contentOffset.x, y: nextY), animated: false)
  }

  @objc private func handleRulesUpdated() {
    guard adBlockEnabled, let ruleList = MusubiAdBlockRuleStore.shared.cachedRuleList else {
      return
    }
    applyContentRuleList(ruleList)
  }

  func applyPendingUpdates() {
    updateAutoScrollState()

    let normalizedUrl = url.trimmingCharacters(in: .whitespacesAndNewlines)
    let urlChanged = normalizedUrl != loadedUrl
    let adBlockChanged = adBlockEnabled != appliedAdBlockEnabled
    let preferCacheChanged = preferOfflineCache != appliedPreferOfflineCache
    let translationChanged = bilingualTranslationEnabled != appliedBilingualTranslationEnabled

    if !urlChanged && !adBlockChanged && !preferCacheChanged {
      if translationChanged {
        appliedBilingualTranslationEnabled = bilingualTranslationEnabled
        updateBilingualTranslationState()
      }
      if initialLoadFailed && !isShowingOfflineFallback && !hasAttemptedOfflineFallback {
        _ = loadOfflineHtmlIfAvailable(baseUrlString: normalizedUrl)
      }
      return
    }

    if urlChanged || preferCacheChanged {
      cancelAndClearBilingualTranslation(emitIdle: appliedBilingualTranslationEnabled)
      appliedBilingualTranslationEnabled = bilingualTranslationEnabled
      loadedUrl = normalizedUrl
      appliedPreferOfflineCache = preferOfflineCache
      allowedOfflineDirectory = nil
      hasFinishedInitialLoad = false
      initialLoadFailed = false
      hasAttemptedOfflineFallback = false
      isShowingOfflineFallback = false
      isLoadInProgress = false
      loadStartedAt = nil
      pendingTargetLoad = true
    }

    pendingLoadGeneration &+= 1
    let generation = pendingLoadGeneration

    if adBlockEnabled {
      MusubiAdBlockRuleStore.shared.lookupOrFetchRuleList { [weak self] ruleList in
        guard let self, self.pendingLoadGeneration == generation else {
          return
        }
        self.applyContentRuleList(ruleList)
        self.appliedAdBlockEnabled = true
        self.triggerLoadOrReload(
          urlChanged: urlChanged || preferCacheChanged,
          adBlockChanged: adBlockChanged,
          targetUrl: normalizedUrl
        )
      }
    } else {
      applyContentRuleList(nil)
      appliedAdBlockEnabled = false
      triggerLoadOrReload(
        urlChanged: urlChanged || preferCacheChanged,
        adBlockChanged: adBlockChanged,
        targetUrl: normalizedUrl
      )
    }
  }

  private func triggerLoadOrReload(urlChanged: Bool, adBlockChanged: Bool, targetUrl: String) {
    if urlChanged || pendingTargetLoad {
      pendingTargetLoad = false
      loadCurrentTarget(targetUrl)
    } else if adBlockChanged && !isShowingOfflineFallback {
      webView.reload()
    }
  }

  private static let cosmeticAdBlockUserScriptSource = """
    (function() {
      if (window.__musubiCosmeticAdBlockInstalled) return;
      window.__musubiCosmeticAdBlockInstalled = true;
      window.__musubiDynamicBlockedCount = 0;

      var HIDE_SELECTORS = [
        '.adsbygoogle',
        'ins.adsbygoogle',
        '[id^="div-gpt-ad"]',
        '[id^="google_ads_iframe"]',
        '.ad-container', '.ad_container',
        '.ad_area', '.ad-area',
        '.ad_banner', '.ad-banner',
        '.ad_box', '.ad-box',
        '.ad_wrapper', '.ad-wrapper',
        '.ld_ad_slot',
        '.microad_banner', '.microad',
        '.nend_wrapper',
        '.gn_ad_area', '.geniee',
        '.imobile_ad', '.imobile_infeed_ad',
        '.adstir',
        '.popin_recommend',
        '.logly-lift-ad',
        '.zucks-ad', '.fluct-ad', '.yads_ad_item', '.criteo_ad',
        '.taboola-widget', '.OUTBRAIN',
        '[id^="taboola-"]', '[id^="outbrain_widget"]',
        '[data-ad-slot]', '[data-google-query-id]',
        '.blogroll-wrapper', '.blogroll-channel', '.rss_blogroll',
        '.antenna_box', '.antenna-box', '.mutual-rss', '.sogo-rss',
        '.pr_area', '.pr-area', '.pr-article',
        '.sponsor-link', '.sponsored-links',
        '.ad-overlay', '.overlay-ad', '.floating-ad', '.sticky-ad', '.fixed-ad',
        '#ad-overlay', '#overlay-ad', '#footer-ad', '.footer-ad', '.sp-footer-ad'
      ];

      function ensureCosmeticStyle() {
        if (document.getElementById('musubi-adblock-v2-style')) return;
        var style = document.createElement('style');
        style.id = 'musubi-adblock-v2-style';
        style.textContent = HIDE_SELECTORS.join(',') + '{display:none!important;height:0!important;min-height:0!important;margin:0!important;padding:0!important;}';
        (document.head || document.documentElement).appendChild(style);
      }

      var AD_HOST_PATTERN = /(doubleclick|googlesyndication|googleadservices|adingo|geniee|i-mobile|microad|nend|ad-stir|ladsp|logly|popin|socdm|criteo|taboola|outbrain|zucks|fluct|gmossp|a8\\.net|accesstrade|valuecommerce|dmm\\.co\\.jp|amazon-adsystem|shinobi\\.jp|blogroll\\.livedoor|yads\\.|teads\\.tv|mgid\\.com)/i;
      var AD_TOKEN_PATTERN = /(^|[-_\\s])(ad|ads|adv|advert|adbox|adarea|adbanner|overlay[-_]?ad|footer[-_]?ad|floating[-_]?ad|sticky[-_]?ad|sponsor|pr[-_]?banner|pr[-_]?box|blogroll|antenna|nend|imobile|zucks|fluct|geniee|microad|adstir)($|[-_\\s0-9])/i;
      var AD_LABEL_ONLY_PATTERN = /^(pr|ad|ads|広告|スポンサーリンク|スポンサードリンク|おすすめpr)$/i;

      function hideNode(el) {
        if (!el || el.getAttribute('data-musubi-hidden') === '1') return;
        el.setAttribute('data-musubi-hidden', '1');
        el.style.setProperty('display', 'none', 'important');
        el.style.setProperty('height', '0', 'important');
        el.style.setProperty('min-height', '0', 'important');
        window.__musubiDynamicBlockedCount += 1;
      }

      function isLikelyStickyAdOverlay(el) {
        if (!el || el === document.body || el === document.documentElement) return false;
        var tag = el.tagName;
        if (tag === 'HEADER' || tag === 'NAV' || tag === 'MAIN' || tag === 'ARTICLE') return false;
        var style = window.getComputedStyle(el);
        if (!style || (style.position !== 'fixed' && style.position !== 'sticky')) return false;
        if (style.display === 'none' || style.visibility === 'hidden') return false;

        var rect = el.getBoundingClientRect();
        var vh = window.innerHeight || 800;
        var vw = window.innerWidth || 390;
        if (rect.width < vw * 0.45 || rect.height < 36 || rect.height > 210) return false;

        var nearBottom = rect.bottom >= vh - 32;
        var nearTop = rect.top <= 16;
        if (!nearBottom && !nearTop) return false;

        var ident = ((el.id || '') + ' ' + (typeof el.className === 'string' ? el.className : '')).trim();
        if (AD_TOKEN_PATTERN.test(ident)) return true;

        var iframe = el.querySelector('iframe');
        if (iframe) return true;

        var links = el.querySelectorAll('a[href]');
        for (var i = 0; i < links.length; i++) {
          if (AD_HOST_PATTERN.test(links[i].getAttribute('href') || '')) {
            return true;
          }
        }
        return false;
      }

      function sweepPage() {
        try {
          ensureCosmeticStyle();

          // 1. Remove third-party ad iframes and hide empty ad containers
          var iframes = document.querySelectorAll('iframe[src]');
          for (var i = 0; i < iframes.length; i++) {
            var src = iframes[i].getAttribute('src') || '';
            if (AD_HOST_PATTERN.test(src)) {
              hideNode(iframes[i]);
            }
          }

          // 2. Collapse empty or label-only ad boxes so no white gaps remain
          var boxes = document.querySelectorAll('div, section, aside');
          for (var j = 0; j < boxes.length; j++) {
            var box = boxes[j];
            if (box.getAttribute('data-musubi-hidden') === '1') continue;
            if (isLikelyStickyAdOverlay(box)) {
              hideNode(box);
              continue;
            }
            var ident = ((box.id || '') + ' ' + (typeof box.className === 'string' ? box.className : '')).trim();
            if (!ident || !AD_TOKEN_PATTERN.test(ident)) continue;
            if (box.querySelector('article, main, h1, h2')) continue;
            var txt = (box.innerText || '').replace(/\\s+/g, ' ').trim();
            if (txt.length === 0 || AD_LABEL_ONLY_PATTERN.test(txt)) {
              hideNode(box);
            }
          }
        } catch (e) {}
      }

      sweepPage();
      setTimeout(sweepPage, 400);
      setTimeout(sweepPage, 1400);

      if (typeof MutationObserver !== 'undefined' && document.body) {
        var timer = null;
        var observer = new MutationObserver(function() {
          if (timer) return;
          timer = setTimeout(function() {
            timer = null;
            sweepPage();
          }, 300);
        });
        observer.observe(document.body, { childList: true, subtree: true });
        setTimeout(function() {
          observer.disconnect();
        }, 8000);
      }
    })();
  """

  private func applyContentRuleList(_ ruleList: WKContentRuleList?) {
    let controller = webView.configuration.userContentController
    controller.removeAllContentRuleLists()
    controller.removeAllUserScripts()
    if let ruleList {
      controller.add(ruleList)
    }
    if adBlockEnabled {
      let script = WKUserScript(
        source: Self.cosmeticAdBlockUserScriptSource,
        injectionTime: .atDocumentEnd,
        forMainFrameOnly: true
      )
      controller.addUserScript(script)
    }
  }

  private func loadCurrentTarget(_ targetUrlString: String) {
    guard !targetUrlString.isEmpty else {
      return
    }

    if preferOfflineCache && loadOfflineHtmlIfAvailable(baseUrlString: targetUrlString) {
      return
    }

    guard let targetUrl = URL(string: targetUrlString),
          let scheme = targetUrl.scheme?.lowercased(),
          scheme == "http" || scheme == "https" else {
      if !loadOfflineHtmlIfAvailable(baseUrlString: targetUrlString) {
        onLoadEnd([
          "url": targetUrlString,
          "success": false,
          "usedOfflineFallback": false,
          "durationMs": 0,
          "error": "Invalid article URL"
        ])
      }
      return
    }

    loadStartedAt = CACurrentMediaTime()
    var request = URLRequest(url: targetUrl)
    request.timeoutInterval = 15
    if ignoreHttpCache {
      request.cachePolicy = .reloadIgnoringLocalCacheData
    }
    webView.load(request)
  }

  private func resolveLocalFileURL(_ path: String) -> URL? {
    if path.hasPrefix("file://") {
      return URL(string: path)
    }
    return URL(fileURLWithPath: path)
  }

  private func isFileUrl(_ fileUrl: URL, inside directoryUrl: URL) -> Bool {
    let resolvedFile = fileUrl.resolvingSymlinksInPath().standardizedFileURL.path
    let resolvedDir = directoryUrl.resolvingSymlinksInPath().standardizedFileURL.path
    let dirPrefix = resolvedDir.hasSuffix("/") ? resolvedDir : resolvedDir + "/"
    return resolvedFile == resolvedDir || resolvedFile.hasPrefix(dirPrefix)
  }

  private func extractDeclaredCharset(from data: Data) -> String.Encoding? {
    if data.starts(with: [0xEF, 0xBB, 0xBF]) {
      return .utf8
    }

    let prefixCount = min(data.count, 4096)
    guard prefixCount > 0,
          let head = String(data: data.prefix(prefixCount), encoding: .isoLatin1) else {
      return nil
    }

    let pattern = #"<meta\b[^>]*\bcharset\s*=\s*["']?([A-Za-z0-9._-]+)"#
    guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]),
          let match = regex.firstMatch(in: head, range: NSRange(head.startIndex..., in: head)),
          let range = Range(match.range(at: 1), in: head) else {
      return nil
    }

    let charsetName = String(head[range]).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    switch charsetName {
    case "utf-8", "utf8":
      return .utf8
    case "euc-jp", "euc_jp", "eucjp", "x-euc-jp":
      return .japaneseEUC
    case "shift_jis", "shift-jis", "sjis", "x-sjis", "ms_kanji", "cp932", "ms932", "windows-31j":
      return .shiftJIS
    case "iso-2022-jp", "csiso2022jp":
      return .iso2022JP
    case "iso-8859-1", "latin1":
      return .isoLatin1
    default:
      let cfEncoding = CFStringConvertIANACharSetNameToEncoding(charsetName as CFString)
      if cfEncoding != kCFStringEncodingInvalidId {
        let nsEncoding = CFStringConvertEncodingToNSStringEncoding(cfEncoding)
        return String.Encoding(rawValue: nsEncoding)
      }
      return nil
    }
  }

  private func decodeHtmlData(_ data: Data) -> String? {
    var encodings: [String.Encoding] = []
    if let declared = extractDeclaredCharset(from: data) {
      encodings.append(declared)
    }
    for fallback: String.Encoding in [.utf8, .japaneseEUC, .shiftJIS, .isoLatin1] {
      if !encodings.contains(fallback) {
        encodings.append(fallback)
      }
    }
    for encoding in encodings {
      if let text = String(data: data, encoding: encoding) {
        return text
      }
    }
    return nil
  }

  private func ensureUtf8MetaCharset(in html: String) -> String {
    guard let metaRegex = try? NSRegularExpression(pattern: #"<meta\b[^>]*>"#, options: [.caseInsensitive]),
          let charsetRegex = try? NSRegularExpression(pattern: #"(charset\s*=\s*["']?)[A-Za-z0-9._-]+"#, options: [.caseInsensitive]) else {
      return "<meta charset=\"utf-8\">" + html
    }

    let matches = metaRegex.matches(in: html, range: NSRange(html.startIndex..., in: html))
    var replacedCharset = false
    var mutableHtml = html

    for match in matches.reversed() {
      guard let swiftRange = Range(match.range, in: mutableHtml) else {
        continue
      }
      let tag = String(mutableHtml[swiftRange])
      let tagNsRange = NSRange(tag.startIndex..., in: tag)
      if charsetRegex.firstMatch(in: tag, range: tagNsRange) != nil {
        replacedCharset = true
        let updatedTag = charsetRegex.stringByReplacingMatches(
          in: tag,
          range: tagNsRange,
          withTemplate: "$1utf-8"
        )
        mutableHtml.replaceSubrange(swiftRange, with: updatedTag)
      }
    }

    if replacedCharset {
      return mutableHtml
    }
    if let headRange = mutableHtml.range(of: #"<head\b[^>]*>"#, options: [.regularExpression, .caseInsensitive]) {
      mutableHtml.insert(contentsOf: "<meta charset=\"utf-8\">", at: headRange.upperBound)
      return mutableHtml
    }
    return "<meta charset=\"utf-8\">" + mutableHtml
  }

  private func prepareOfflineFileURL(_ fileUrl: URL, in cacheDir: URL) -> URL? {
    guard let data = try? Data(contentsOf: fileUrl) else {
      return nil
    }
    if extractDeclaredCharset(from: data) == .utf8,
       String(data: data, encoding: .utf8) != nil {
      return fileUrl
    }
    guard let decoded = decodeHtmlData(data) else {
      return nil
    }
    let utf8Html = ensureUtf8MetaCharset(in: decoded)
    guard let utf8Data = utf8Html.data(using: .utf8) else {
      return nil
    }
    let normalizedUrl = cacheDir.appendingPathComponent("index.utf8.html")
    do {
      try utf8Data.write(to: normalizedUrl, options: .atomic)
      return normalizedUrl
    } catch {
      return nil
    }
  }

  private func loadOfflineHtmlIfAvailable(baseUrlString: String) -> Bool {
    guard let path = offlineHtmlPath?.trimmingCharacters(in: .whitespacesAndNewlines),
          !path.isEmpty,
          let fileUrl = resolveLocalFileURL(path),
          fileUrl.isFileURL,
          FileManager.default.isReadableFile(atPath: fileUrl.path) else {
      return false
    }

    let cacheDir = fileUrl.deletingLastPathComponent().standardizedFileURL
    guard let targetFileUrl = prepareOfflineFileURL(fileUrl, in: cacheDir) else {
      return false
    }

    allowedOfflineDirectory = cacheDir
    hasAttemptedOfflineFallback = true
    isShowingOfflineFallback = true
    loadStartedAt = CACurrentMediaTime()
    if !isLoadInProgress {
      isLoadInProgress = true
      onLoadStart(["url": baseUrlString])
    }
    webView.loadFileURL(targetFileUrl, allowingReadAccessTo: cacheDir)
    return true
  }

  private func elapsedDurationMs() -> Int {
    guard let startedAt = loadStartedAt else {
      return 0
    }
    return max(0, Int(((CACurrentMediaTime() - startedAt) * 1000.0).rounded()))
  }

  private func currentEventUrl() -> String {
    if isShowingOfflineFallback {
      return loadedUrl ?? url
    }
    if let active = webView.url?.absoluteString, !active.isEmpty {
      return active
    }
    return loadedUrl ?? url
  }

  private func handleNavigationFailure(error: Error) {
    let nsError = error as NSError
    if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
      return
    }

    let currentUrl = loadedUrl ?? url
    if !hasFinishedInitialLoad && !hasAttemptedOfflineFallback {
      if loadOfflineHtmlIfAvailable(baseUrlString: currentUrl) {
        return
      }
      initialLoadFailed = true
    }

    let durationMs = elapsedDurationMs()
    loadStartedAt = nil
    isLoadInProgress = false
    onLoadEnd([
      "url": currentUrl,
      "success": false,
      "usedOfflineFallback": isShowingOfflineFallback,
      "durationMs": durationMs,
      "error": error.localizedDescription
    ])
  }

  // MARK: - WKNavigationDelegate

  public func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
    if loadStartedAt == nil {
      loadStartedAt = CACurrentMediaTime()
    }
    if !isLoadInProgress {
      isLoadInProgress = true
      onLoadStart(["url": currentEventUrl()])
    }
  }

  private static let blockedCountScript = """
    (function() {
      try {
        var meta = document.querySelector('meta[name="musubi-blocked-count"]');
        var stripped = meta ? (parseInt(meta.getAttribute('content') || '0', 10) || 0) : 0;
        var selectors = [
          '.adsbygoogle',
          '.ad_banner',
          '.ad-banner',
          '.imobile_ad',
          '.microad',
          '.geniee',
          '.nend_wrapper',
          '.adstir',
          '.popin_recommend',
          '.logly-lift-ad',
          'ins.adsbygoogle',
          'iframe[src*="doubleclick"]',
          'iframe[src*="googlesyndication"]',
          'iframe[src*="adingo"]',
          'iframe[src*="i-mobile"]',
          'iframe[src*="microad"]',
          'iframe[src*="geniee"]',
          'iframe[src*="ad-stir"]',
          'iframe[src*="nend"]'
        ].join(',');
        var hiddenNodes = document.querySelectorAll(selectors).length;
        var dynamicHidden = typeof window.__musubiDynamicBlockedCount === 'number'
          ? window.__musubiDynamicBlockedCount
          : 0;
        return stripped + hiddenNodes + dynamicHidden;
      } catch (e) {
        return 0;
      }
    })();
  """

  public func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    let durationMs = elapsedDurationMs()
    let eventUrl = currentEventUrl()
    let offlineUsed = isShowingOfflineFallback
    loadStartedAt = nil
    isLoadInProgress = false
    hasFinishedInitialLoad = true
    initialLoadFailed = false

    if !adBlockEnabled && !offlineUsed {
      onLoadEnd([
        "url": eventUrl,
        "success": true,
        "usedOfflineFallback": offlineUsed,
        "durationMs": durationMs,
        "blockedCount": 0
      ])
      if bilingualTranslationEnabled {
        startBilingualTranslationIfReady()
      }
      return
    }

    webView.evaluateJavaScript(Self.blockedCountScript) { [weak self] result, _ in
      Task { @MainActor in
        guard let self else { return }
        let count: Int
        if let num = result as? NSNumber {
          count = max(0, num.intValue)
        } else {
          count = 0
        }
        self.onLoadEnd([
          "url": eventUrl,
          "success": true,
          "usedOfflineFallback": offlineUsed,
          "durationMs": durationMs,
          "blockedCount": count
        ])
        if self.bilingualTranslationEnabled {
          self.startBilingualTranslationIfReady()
        }
      }
    }
  }

  public func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    handleNavigationFailure(error: error)
  }

  public func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    handleNavigationFailure(error: error)
  }

  public func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    guard let requestUrl = navigationAction.request.url,
          let scheme = requestUrl.scheme?.lowercased() else {
      decisionHandler(.cancel)
      return
    }

    if scheme == "file" {
      if isShowingOfflineFallback,
         let allowedDir = allowedOfflineDirectory,
         isFileUrl(requestUrl, inside: allowedDir) {
        decisionHandler(.allow)
        return
      }
      decisionHandler(.cancel)
      return
    }

    if scheme == "http" || scheme == "https" || scheme == "about" || scheme == "data" || scheme == "blob" {
      if isShowingOfflineFallback && (scheme == "http" || scheme == "https") && (navigationAction.targetFrame?.isMainFrame ?? true) {
        isShowingOfflineFallback = false
      }
      decisionHandler(.allow)
      return
    }

    decisionHandler(.cancel)
  }

  // MARK: - WKUIDelegate

  public func webView(
    _ webView: WKWebView,
    createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    if navigationAction.targetFrame == nil, let targetUrl = navigationAction.request.url {
      let scheme = targetUrl.scheme?.lowercased()
      if scheme == "http" || scheme == "https" {
        webView.load(navigationAction.request)
      }
    }
    return nil
  }

  // MARK: - iOS 18+ Bilingual Translation (Immersive Translate Style)

  private static let extractTranslatableBlocksScript = """
    (function() {
      try {
        if (!document.getElementById('musubi-bilingual-style')) {
          var style = document.createElement('style');
          style.id = 'musubi-bilingual-style';
          style.textContent = [
            '.musubi-bilingual-tr {',
            '  display: block;',
            '  margin: 0.35em 0 0.7em 0;',
            '  padding: 0.32em 0.65em;',
            '  border-left: 3px solid #2563EB;',
            '  background: rgba(37, 99, 235, 0.08);',
            '  border-radius: 0 6px 6px 0;',
            '  font-size: 0.94em;',
            '  line-height: 1.65;',
            '  font-weight: 400;',
            '  word-break: break-word;',
            '}',
            '@media (prefers-color-scheme: dark) {',
            '  .musubi-bilingual-tr {',
            '    border-left-color: #60A5FA;',
            '    background: rgba(96, 165, 250, 0.14);',
            '  }',
            '}'
          ].join('\\n');
          (document.head || document.documentElement).appendChild(style);
        }

        document.querySelectorAll('.musubi-bilingual-tr').forEach(function(el) {
          el.remove();
        });

        var candidates = document.querySelectorAll('h1, h2, h3, h4, p, li, blockquote, figcaption, td');
        var skipParentSelector = 'script, style, noscript, nav, footer, code, pre, svg, textarea, input, select, button, .musubi-bilingual-tr';
        var nestedBlockSelector = 'p, h1, h2, h3, h4, blockquote, li';
        var results = [];
        var maxBlocks = 120;

        for (var i = 0; i < candidates.length && results.length < maxBlocks; i++) {
          var el = candidates[i];
          if (el.closest(skipParentSelector)) {
            continue;
          }
          if (el.tagName === 'LI' && el.querySelector(nestedBlockSelector)) {
            continue;
          }
          var text = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
          if (text.length < 8 || text.length > 2000) {
            continue;
          }
          var jpMatches = text.match(/[\\u3040-\\u309F\\u30A0-\\u30FF]/g);
          var jpRatio = jpMatches ? jpMatches.length / text.length : 0;
          if (jpRatio > 0.2) {
            continue;
          }
          var id = 'm-' + results.length;
          el.setAttribute('data-musubi-tr-id', id);
          results.push({ id: id, text: text });
        }

        return JSON.stringify(results);
      } catch (e) {
        return '[]';
      }
    })();
  """

  private static let clearBilingualTranslationsScript = """
    (function() {
      try {
        document.querySelectorAll('.musubi-bilingual-tr').forEach(function(el) {
          el.remove();
        });
        document.querySelectorAll('[data-musubi-tr-id]').forEach(function(el) {
          el.removeAttribute('data-musubi-tr-id');
        });
      } catch (e) {}
    })();
  """

  private func updateBilingualTranslationState() {
    if bilingualTranslationEnabled {
      startBilingualTranslationIfReady()
    } else {
      cancelAndClearBilingualTranslation(emitIdle: true)
    }
  }

  private func cancelAndClearBilingualTranslation(emitIdle: Bool) {
    translationGeneration &+= 1
    #if canImport(Translation)
    if #available(iOS 18.0, *), let bridge = translationBridgeBox as? MusubiTranslationBridgeModel {
      bridge.cancel()
    }
    #endif
    webView.evaluateJavaScript(Self.clearBilingualTranslationsScript, completionHandler: nil)
    if emitIdle {
      onTranslationStateChange([
        "status": "idle",
        "translatedCount": 0,
        "totalCount": 0,
      ])
    }
  }

  private func startBilingualTranslationIfReady() {
    guard bilingualTranslationEnabled else {
      return
    }
    guard hasFinishedInitialLoad && !isLoadInProgress else {
      onTranslationStateChange([
        "status": "translating",
        "translatedCount": 0,
        "totalCount": 0,
      ])
      return
    }

    #if canImport(Translation)
    if #available(iOS 18.0, *) {
      runNativeBilingualTranslation()
      return
    }
    #endif

    onTranslationStateChange([
      "status": "unsupported",
      "translatedCount": 0,
      "totalCount": 0,
      "error": "対訳機能には iOS 18 以降が必要です",
    ])
  }

  private func injectTranslatedParagraph(id: String, translatedText: String) {
    guard let idData = try? JSONSerialization.data(withJSONObject: [id]),
          let textData = try? JSONSerialization.data(withJSONObject: [translatedText]),
          let idArrayJson = String(data: idData, encoding: .utf8),
          let textArrayJson = String(data: textData, encoding: .utf8) else {
      return
    }

    let script = """
      (function() {
        try {
          var id = (\(idArrayJson))[0];
          var translated = (\(textArrayJson))[0];
          var target = document.querySelector('[data-musubi-tr-id="' + id + '"]');
          if (!target || !translated) return;
          var existing = target.nextElementSibling;
          if (existing && existing.classList && existing.classList.contains('musubi-bilingual-tr') && existing.getAttribute('data-musubi-for') === id) {
            existing.textContent = translated;
            return;
          }
          var div = document.createElement('div');
          div.className = 'musubi-bilingual-tr';
          div.setAttribute('data-musubi-for', id);
          div.textContent = translated;
          target.insertAdjacentElement('afterend', div);
        } catch (e) {}
      })();
    """
    webView.evaluateJavaScript(script, completionHandler: nil)
  }

  #if canImport(Translation)
  private func findParentViewController() -> UIViewController? {
    var responder: UIResponder? = self.next
    while let current = responder {
      if let vc = current as? UIViewController {
        return vc
      }
      responder = current.next
    }
    return window?.rootViewController
  }

  private func detectSourceLanguage(from texts: [String]) -> Locale.Language {
    let sample = texts.prefix(6).joined(separator: "\n")
    let recognizer = NLLanguageRecognizer()
    recognizer.processString(sample)
    if let dominant = recognizer.dominantLanguage, dominant != .japanese, dominant != .undetermined {
      return Locale.Language(identifier: dominant.rawValue)
    }
    return Locale.Language(identifier: "en")
  }

  @available(iOS 18.0, *)
  private func ensureTranslationBridge() -> (model: MusubiTranslationBridgeModel, newlyCreated: Bool) {
    if let existing = translationBridgeBox as? MusubiTranslationBridgeModel,
       let host = translationHostController {
      if host.parent == nil, let parentVC = findParentViewController() {
        parentVC.addChild(host)
        if host.view.superview == nil {
          addSubview(host.view)
        }
        host.didMove(toParent: parentVC)
      }
      return (existing, false)
    }
    let model = MusubiTranslationBridgeModel()
    let host = UIHostingController(rootView: MusubiTranslationHostView(model: model))
    host.view.backgroundColor = .clear
    host.view.isUserInteractionEnabled = false
    host.view.frame = CGRect(x: 0, y: 0, width: 1, height: 1)

    if let parentVC = findParentViewController() {
      parentVC.addChild(host)
      addSubview(host.view)
      host.didMove(toParent: parentVC)
    } else {
      addSubview(host.view)
    }

    translationHostController = host
    translationBridgeBox = model
    return (model, true)
  }

  @available(iOS 18.0, *)
  private func runNativeBilingualTranslation() {
    translationGeneration &+= 1
    let currentGen = translationGeneration

    onTranslationStateChange([
      "status": "translating",
      "translatedCount": 0,
      "totalCount": 0,
    ])

    webView.evaluateJavaScript(Self.extractTranslatableBlocksScript) { [weak self] result, _ in
      Task { @MainActor in
        guard let self, self.translationGeneration == currentGen, self.bilingualTranslationEnabled else {
          return
        }
        guard let jsonString = result as? String,
              let data = jsonString.data(using: .utf8),
              let rawItems = try? JSONSerialization.jsonObject(with: data) as? [[String: String]] else {
          self.onTranslationStateChange([
            "status": "error",
            "translatedCount": 0,
            "totalCount": 0,
            "error": "ページ本文の抽出に失敗しました",
          ])
          return
        }

        let requests: [TranslationSession.Request] = rawItems.compactMap { item in
          guard let id = item["id"], let text = item["text"], !text.isEmpty else {
            return nil
          }
          return TranslationSession.Request(sourceText: text, clientIdentifier: id)
        }

        if requests.isEmpty {
          self.onTranslationStateChange([
            "status": "done",
            "translatedCount": 0,
            "totalCount": 0,
            "message": "翻訳対象の外国語テキストがありません",
          ])
          return
        }

        let sourceLang = self.detectSourceLanguage(from: rawItems.compactMap { $0["text"] })
        let total = requests.count
        var translatedSoFar = 0
        self.onTranslationStateChange([
          "status": "translating",
          "translatedCount": 0,
          "totalCount": total,
        ])

        let (bridge, newlyCreated) = self.ensureTranslationBridge()
        if newlyCreated {
          // Give SwiftUI one layout pass to mount .translationTask before mutating configuration.
          try? await Task.sleep(nanoseconds: 80_000_000)
          guard self.translationGeneration == currentGen, self.bilingualTranslationEnabled else {
            return
          }
        }
        bridge.start(
          sourceLanguage: sourceLang,
          requests: requests,
          onTranslated: { [weak self] id, translatedText in
            guard let self, self.translationGeneration == currentGen, self.bilingualTranslationEnabled else {
              return
            }
            translatedSoFar += 1
            self.injectTranslatedParagraph(id: id, translatedText: translatedText)
            self.onTranslationStateChange([
              "status": "translating",
              "translatedCount": translatedSoFar,
              "totalCount": total,
            ])
          },
          onFinished: { [weak self] errorMessage in
            guard let self, self.translationGeneration == currentGen else {
              return
            }
            if let errorMessage {
              self.onTranslationStateChange([
                "status": "error",
                "translatedCount": translatedSoFar,
                "totalCount": total,
                "error": errorMessage,
              ])
            } else {
              self.onTranslationStateChange([
                "status": "done",
                "translatedCount": translatedSoFar,
                "totalCount": total,
              ])
            }
          }
        )
      }
    }
  }
  #endif
}

#if canImport(Translation)
@available(iOS 18.0, *)
@MainActor
private final class MusubiTranslationBridgeModel: ObservableObject {
  @Published var configuration: TranslationSession.Configuration?

  private var pendingRequests: [TranslationSession.Request] = []
  private var onTranslated: ((String, String) -> Void)?
  private var onFinished: ((String?) -> Void)?
  private var runGeneration: UInt64 = 0
  private var lastSourceLanguage: Locale.Language?

  func start(
    sourceLanguage: Locale.Language,
    requests: [TranslationSession.Request],
    onTranslated: @escaping (String, String) -> Void,
    onFinished: @escaping (String?) -> Void
  ) {
    runGeneration &+= 1
    self.pendingRequests = requests
    self.onTranslated = onTranslated
    self.onFinished = onFinished

    let targetLanguage = Locale.Language(identifier: "ja")
    if configuration == nil || lastSourceLanguage != sourceLanguage {
      lastSourceLanguage = sourceLanguage
      configuration = TranslationSession.Configuration(
        source: sourceLanguage,
        target: targetLanguage
      )
    } else {
      configuration?.invalidate()
    }
  }

  func cancel() {
    runGeneration &+= 1
    pendingRequests = []
    onTranslated = nil
    onFinished = nil
    configuration = nil
  }

  func runSession(_ session: TranslationSession) async {
    let myGen = runGeneration
    let requests = pendingRequests
    let translatedCallback = onTranslated
    let finishedCallback = onFinished

    guard !requests.isEmpty else {
      return
    }

    do {
      try await session.prepareTranslation()
      for try await response in session.translate(batch: requests) {
        if Task.isCancelled || runGeneration != myGen {
          return
        }
        if let id = response.clientIdentifier {
          translatedCallback?(id, response.targetText)
        }
      }
      if !Task.isCancelled && runGeneration == myGen {
        finishedCallback?(nil)
      }
    } catch {
      if Task.isCancelled || runGeneration != myGen {
        return
      }
      finishedCallback?(error.localizedDescription)
    }
  }
}

@available(iOS 18.0, *)
private struct MusubiTranslationHostView: View {
  @ObservedObject var model: MusubiTranslationBridgeModel

  var body: some View {
    Color.clear
      .frame(width: 1, height: 1)
      .allowsHitTesting(false)
      .translationTask(model.configuration) { session in
        await model.runSession(session)
      }
  }
}
#endif
