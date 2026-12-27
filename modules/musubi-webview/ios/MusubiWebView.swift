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

public final class MusubiWebView: ExpoView, WKNavigationDelegate, WKUIDelegate, UIGestureRecognizerDelegate {
  var url: String = ""
  var offlineHtmlPath: String?
  var adBlockEnabled: Bool = true
  var preferOfflineCache: Bool = false
  var ignoreHttpCache: Bool = false
  var autoScrollEnabled: Bool = false
  var autoScrollSpeed: Double = 40.0
  var bilingualTranslationEnabled: Bool = false
  var readerModeEnabled: Bool = false
  var readerFontSize: Double = 17.0
  var readerLineHeight: Double = 1.75
  var darkModeEnabled: Bool = false
  var adPickerEnabled: Bool = false
  var adPickerExpandTick: Int = 0
  var adPickerShrinkTick: Int = 0
  var customHideSelectors: [String] = []
  var customBlockedDomains: [String] = []

  let onLoadStart = EventDispatcher()
  let onLoadEnd = EventDispatcher()
  let onAutoScrollStateChange = EventDispatcher()
  let onTranslationStateChange = EventDispatcher()
  let onReaderModeStateChange = EventDispatcher()
  let onAdPickerSelect = EventDispatcher()

  private let webView: WKWebView
  private var displayLink: CADisplayLink?
  private var lastAutoScrollTimestamp: CFTimeInterval?
  private var didDisableIdleTimer = false
  private var appliedBilingualTranslationEnabled: Bool = false
  private var appliedReaderModeEnabled: Bool = false
  private var appliedReaderFontSize: Double = 17.0
  private var appliedReaderLineHeight: Double = 1.75
  private var appliedDarkModeEnabled: Bool = false
  private var appliedAdPickerEnabled: Bool = false
  private var appliedAdPickerExpandTick: Int = 0
  private var appliedAdPickerShrinkTick: Int = 0
  private var appliedCustomHideSelectors: [String] = []
  private var appliedCustomBlockedDomains: [String] = []
  private var adPickerTapRecognizer: UITapGestureRecognizer?
  private var readerRevealFallbackWorkItem: DispatchWorkItem?
  private var readerReadyReportedForCurrentLoad = false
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
    let messageHandler = MusubiWeakScriptMessageHandler(target: self)
    createdWebView.configuration.userContentController.add(
      messageHandler,
      name: "musubiReaderReady"
    )
    createdWebView.configuration.userContentController.add(
      messageHandler,
      name: "musubiAdPicked"
    )
    let pickerTap = UITapGestureRecognizer(target: self, action: #selector(handleAdPickerTap(_:)))
    pickerTap.isEnabled = false
    pickerTap.cancelsTouchesInView = true
    pickerTap.delegate = self
    createdWebView.addGestureRecognizer(pickerTap)
    self.adPickerTapRecognizer = pickerTap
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
    readerRevealFallbackWorkItem?.cancel()
    readerRevealFallbackWorkItem = nil
    let controller = webView.configuration.userContentController
    Task { @MainActor in
      controller.removeScriptMessageHandler(forName: "musubiReaderReady")
      controller.removeScriptMessageHandler(forName: "musubiAdPicked")
    }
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
    let readerModeChanged = readerModeEnabled != appliedReaderModeEnabled
    let readerTypographyChanged =
      readerFontSize != appliedReaderFontSize ||
      readerLineHeight != appliedReaderLineHeight
    let darkModeChanged = darkModeEnabled != appliedDarkModeEnabled
    let adPickerChanged = adPickerEnabled != appliedAdPickerEnabled
    let adPickerExpandChanged = adPickerExpandTick != appliedAdPickerExpandTick
    let adPickerShrinkChanged = adPickerShrinkTick != appliedAdPickerShrinkTick
    let customSelectorsChanged = customHideSelectors != appliedCustomHideSelectors
    let customDomainsChanged = customBlockedDomains != appliedCustomBlockedDomains

    if !urlChanged && !adBlockChanged && !preferCacheChanged {
      if translationChanged {
        appliedBilingualTranslationEnabled = bilingualTranslationEnabled
        updateBilingualTranslationState()
      }
      if darkModeChanged {
        appliedDarkModeEnabled = darkModeEnabled
        updateWebViewDarkBackground()
        applyDarkModeInPage()
      }
      if customSelectorsChanged {
        appliedCustomHideSelectors = customHideSelectors
        applyCustomHideSelectorsInPage()
      }
      if customDomainsChanged {
        appliedCustomBlockedDomains = customBlockedDomains
        applyCustomBlockedDomainsInPage()
      }
      if adPickerChanged {
        appliedAdPickerEnabled = adPickerEnabled
        applyAdPickerStateInPage()
      }
      if adPickerExpandChanged {
        appliedAdPickerExpandTick = adPickerExpandTick
        if adPickerEnabled {
          expandAdPickerSelectionInPage()
        }
      }
      if adPickerShrinkChanged {
        appliedAdPickerShrinkTick = adPickerShrinkTick
        if adPickerEnabled {
          shrinkAdPickerSelectionInPage()
        }
      }
      if readerModeChanged {
        appliedReaderModeEnabled = readerModeEnabled
        appliedReaderFontSize = readerFontSize
        appliedReaderLineHeight = readerLineHeight
        if !readerModeEnabled {
          revealWebViewAfterReaderTransition(animated: false)
        }
        updateReaderModeState()
      } else if readerTypographyChanged {
        appliedReaderFontSize = readerFontSize
        appliedReaderLineHeight = readerLineHeight
        if readerModeEnabled {
          updateReaderModeTypography()
        }
      }
      if initialLoadFailed && !isShowingOfflineFallback && !hasAttemptedOfflineFallback {
        _ = loadOfflineHtmlIfAvailable(baseUrlString: normalizedUrl)
      }
      return
    }

    if urlChanged || preferCacheChanged {
      cancelAndClearBilingualTranslation(emitIdle: appliedBilingualTranslationEnabled)
      appliedBilingualTranslationEnabled = bilingualTranslationEnabled
      appliedReaderModeEnabled = readerModeEnabled
      appliedReaderFontSize = readerFontSize
      appliedReaderLineHeight = readerLineHeight
      appliedDarkModeEnabled = darkModeEnabled
      appliedAdPickerEnabled = adPickerEnabled
      appliedAdPickerExpandTick = adPickerExpandTick
      appliedAdPickerShrinkTick = adPickerShrinkTick
      appliedCustomHideSelectors = customHideSelectors
      appliedCustomBlockedDomains = customBlockedDomains
      updateWebViewDarkBackground()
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
      if !customHideSelectors.isEmpty {
        let customScript = WKUserScript(
          source: Self.buildCustomHideSelectorsScript(customHideSelectors),
          injectionTime: .atDocumentEnd,
          forMainFrameOnly: true
        )
        controller.addUserScript(customScript)
      }
      if !customBlockedDomains.isEmpty {
        let domainScript = WKUserScript(
          source: Self.buildCustomBlockedDomainsScript(customBlockedDomains),
          injectionTime: .atDocumentEnd,
          forMainFrameOnly: true
        )
        controller.addUserScript(domainScript)
      }
    }
    if darkModeEnabled {
      let darkStartScript = WKUserScript(
        source: Self.buildDarkModeScript(enabled: true, checkExistingDarkSite: false),
        injectionTime: .atDocumentStart,
        forMainFrameOnly: true
      )
      controller.addUserScript(darkStartScript)
      let darkEndScript = WKUserScript(
        source: Self.buildDarkModeScript(enabled: true, checkExistingDarkSite: true),
        injectionTime: .atDocumentEnd,
        forMainFrameOnly: true
      )
      controller.addUserScript(darkEndScript)
    } else {
      let lightScript = WKUserScript(
        source: Self.buildDarkModeScript(enabled: false, checkExistingDarkSite: false),
        injectionTime: .atDocumentStart,
        forMainFrameOnly: true
      )
      controller.addUserScript(lightScript)
    }
    if readerModeEnabled {
      let fontSize = min(max(readerFontSize, 12.0), 28.0)
      let lineHeight = min(max(readerLineHeight, 1.3), 2.4)
      let readerSource = """
        (function() {
          var res = \(Self.buildEnableReaderModeScript(fontSize: fontSize, lineHeight: lineHeight));
          try {
            if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.musubiReaderReady) {
              window.webkit.messageHandlers.musubiReaderReady.postMessage(res || { active: false, fallbackReason: 'error' });
            }
          } catch (e) {}
        })();
      """
      let readerScript = WKUserScript(
        source: readerSource,
        injectionTime: .atDocumentEnd,
        forMainFrameOnly: true
      )
      controller.addUserScript(readerScript)
    }
  }

  private func hideWebViewForReaderTransitionIfNeeded() {
    readerRevealFallbackWorkItem?.cancel()
    readerRevealFallbackWorkItem = nil
    readerReadyReportedForCurrentLoad = false

    guard readerModeEnabled else {
      revealWebViewAfterReaderTransition(animated: false)
      return
    }

    backgroundColor = darkModeEnabled
      ? UIColor(red: 0x14 / 255.0, green: 0x14 / 255.0, blue: 0x16 / 255.0, alpha: 1.0)
      : UIColor(red: 0xFA / 255.0, green: 0xF9 / 255.0, blue: 0xF6 / 255.0, alpha: 1.0)
    webView.alpha = 0.0

    let fallback = DispatchWorkItem { [weak self] in
      self?.revealWebViewAfterReaderTransition(animated: true)
    }
    readerRevealFallbackWorkItem = fallback
    DispatchQueue.main.asyncAfter(deadline: .now() + 2.5, execute: fallback)
  }

  private func revealWebViewAfterReaderTransition(animated: Bool) {
    readerRevealFallbackWorkItem?.cancel()
    readerRevealFallbackWorkItem = nil
    guard webView.alpha < 0.99 else {
      return
    }
    if animated {
      UIView.animate(withDuration: 0.12) {
        self.webView.alpha = 1.0
      }
    } else {
      webView.alpha = 1.0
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
    hideWebViewForReaderTransitionIfNeeded()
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
          path.contains("/musubi-prefetch/"),
          !path.contains("/../"),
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
    hideWebViewForReaderTransitionIfNeeded()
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
    revealWebViewAfterReaderTransition(animated: false)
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
      self.applyDarkModeInPage()
      if self.adBlockEnabled && !self.customHideSelectors.isEmpty {
        self.applyCustomHideSelectorsInPage()
      }
      if self.adBlockEnabled && !self.customBlockedDomains.isEmpty {
        self.applyCustomBlockedDomainsInPage()
      }
      if self.adPickerEnabled {
        self.applyAdPickerStateInPage()
      }
      if self.readerModeEnabled {
        self.applyReaderModeInPage()
      }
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
        self.applyDarkModeInPage()
        if self.adBlockEnabled && !self.customHideSelectors.isEmpty {
          self.applyCustomHideSelectorsInPage()
        }
        if self.adBlockEnabled && !self.customBlockedDomains.isEmpty {
          self.applyCustomBlockedDomainsInPage()
        }
        if self.adPickerEnabled {
          self.applyAdPickerStateInPage()
        }
        if self.readerModeEnabled {
          self.applyReaderModeInPage()
        }
        if self.bilingualTranslationEnabled {
          self.startBilingualTranslationIfReady()
        }
      }
    }
  }

  // MARK: - Reader Mode

  private func updateReaderModeState() {
    guard hasFinishedInitialLoad else {
      return
    }
    if readerModeEnabled {
      applyReaderModeInPage()
    } else {
      disableReaderModeInPage()
    }
  }

  private func updateReaderModeTypography() {
    guard hasFinishedInitialLoad, readerModeEnabled else {
      return
    }
    let fontSize = min(max(readerFontSize, 12.0), 28.0)
    let lineHeight = min(max(readerLineHeight, 1.3), 2.4)
    let script = """
      (function() {
        var root = document.documentElement;
        if (!root) return;
        root.style.setProperty('--musubi-reader-font-size', '\(fontSize)px');
        root.style.setProperty('--musubi-reader-line-height', '\(lineHeight)');
      })();
    """
    webView.evaluateJavaScript(script, completionHandler: nil)
  }

  private func applyReaderModeInPage() {
    let fontSize = min(max(readerFontSize, 12.0), 28.0)
    let lineHeight = min(max(readerLineHeight, 1.3), 2.4)
    let script = Self.buildEnableReaderModeScript(fontSize: fontSize, lineHeight: lineHeight)
    webView.evaluateJavaScript(script) { [weak self] result, error in
      Task { @MainActor in
        guard let self else { return }
        if error != nil {
          self.readerModeEnabled = false
          self.appliedReaderModeEnabled = false
          self.revealWebViewAfterReaderTransition(animated: true)
          self.onReaderModeStateChange([
            "active": false,
            "fallbackReason": "error"
          ])
          return
        }
        guard let dict = result as? [String: Any],
              let active = dict["active"] as? Bool else {
          self.readerModeEnabled = false
          self.appliedReaderModeEnabled = false
          self.revealWebViewAfterReaderTransition(animated: true)
          self.onReaderModeStateChange([
            "active": false,
            "fallbackReason": "error"
          ])
          return
        }
        if !active {
          self.readerModeEnabled = false
          self.appliedReaderModeEnabled = false
          let reason = (dict["fallbackReason"] as? String) ?? "insufficient_content"
          self.revealWebViewAfterReaderTransition(animated: true)
          self.onReaderModeStateChange([
            "active": false,
            "fallbackReason": reason
          ])
          return
        }
        self.revealWebViewAfterReaderTransition(animated: true)
        self.onReaderModeStateChange([
          "active": true
        ])
      }
    }
  }

  private func disableReaderModeInPage() {
    let script = #"""
      (function() {
        try {
          document.documentElement.classList.remove('musubi-reader-active');
          var overlay = document.getElementById('musubi-reader-overlay');
          if (overlay && overlay.parentNode) {
            overlay.parentNode.removeChild(overlay);
          }
          if (typeof window.__musubiReaderSavedScrollY === 'number') {
            window.scrollTo(0, window.__musubiReaderSavedScrollY);
            delete window.__musubiReaderSavedScrollY;
          }
        } catch (e) {}
      })();
    """#
    webView.evaluateJavaScript(script) { [weak self] _, _ in
      Task { @MainActor in
        guard let self else { return }
        self.revealWebViewAfterReaderTransition(animated: false)
        self.onReaderModeStateChange([
          "active": false
        ])
      }
    }
  }

  fileprivate func handleReaderReadyScriptMessage(_ body: Any) {
    guard readerModeEnabled else {
      revealWebViewAfterReaderTransition(animated: false)
      return
    }
    readerReadyReportedForCurrentLoad = true
    if let dict = body as? [String: Any], let active = dict["active"] as? Bool {
      if active {
        revealWebViewAfterReaderTransition(animated: true)
        onReaderModeStateChange(["active": true])
      } else {
        // Wait for didFinish to retry once in case client-side JS populates the article body
        if hasFinishedInitialLoad {
          readerModeEnabled = false
          appliedReaderModeEnabled = false
          let reason = (dict["fallbackReason"] as? String) ?? "insufficient_content"
          revealWebViewAfterReaderTransition(animated: true)
          onReaderModeStateChange([
            "active": false,
            "fallbackReason": reason
          ])
        }
      }
    } else {
      revealWebViewAfterReaderTransition(animated: true)
    }
  }

  private static func buildEnableReaderModeScript(fontSize: Double, lineHeight: Double) -> String {
    return #"""
      (function() {
        try {
          var fontSizePx = __FONT_SIZE__;
          var lineHeightVal = __LINE_HEIGHT__;
          var root = document.documentElement;
          root.style.setProperty('--musubi-reader-font-size', fontSizePx + 'px');
          root.style.setProperty('--musubi-reader-line-height', String(lineHeightVal));

          var existing = document.getElementById('musubi-reader-overlay');
          if (existing) {
            root.classList.add('musubi-reader-active');
            return { active: true };
          }

          var PRIORITY_SELECTORS = [
            'article',
            '[role="main"]',
            'main',
            '.article-body', '.article_body', '.article-body-more',
            '.entry-content', '.entry-body', '.post-content', '.post-body',
            '.article-content', '.article__body', '.article-text',
            '#article-body', '#entry-body', '#main-content', '#main'
          ];

          var NOISE_SELECTORS = [
            'script', 'style', 'noscript', 'iframe', 'form', 'button', 'input', 'select', 'textarea',
            'nav', 'aside', 'footer', 'header',
            '[data-musubi-hidden="1"]',
            '.adsbygoogle', 'ins.adsbygoogle',
            '[class*="share"]', '[class*="sns"]', '[class*="social"]',
            '[class*="related"]', '[class*="recommend"]', '[class*="ranking"]',
            '[class*="sidebar"]', '[class*="breadcrumb"]', '[class*="pager"]',
            '[class*="pagination"]', '[class*="comment"]', '[class*="ad-"]',
            '[class*="ad_"]', '[class*="banner"]', '[class*="blogroll"]',
            '[class*="antenna"]', '[id*="sidebar"]', '[id*="related"]',
            '[id*="comment"]', '[id*="footer"]', '[id*="header"]'
          ].join(',');

          function cleanTextLen(el) {
            if (!el) return 0;
            return (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().length;
          }

          function scoreElement(el) {
            var textLen = cleanTextLen(el);
            if (textLen < 80) return -1;
            var linkTextLen = 0;
            var links = el.querySelectorAll('a');
            for (var i = 0; i < links.length; i++) {
              linkTextLen += cleanTextLen(links[i]);
            }
            var linkDensity = linkTextLen / Math.max(1, textLen);
            if (linkDensity > 0.65) return textLen * 0.1;
            var pCount = el.querySelectorAll('p, dd, li, pre').length;
            return textLen * (1 - linkDensity * 0.7) + pCount * 40;
          }

          var bestEl = null;
          var bestScore = -1;

          for (var s = 0; s < PRIORITY_SELECTORS.length; s++) {
            var nodes = document.querySelectorAll(PRIORITY_SELECTORS[s]);
            for (var n = 0; n < nodes.length; n++) {
              var candidate = nodes[n];
              if (candidate.id === 'musubi-reader-overlay') continue;
              var sc = scoreElement(candidate);
              if (sc > bestScore) {
                bestScore = sc;
                bestEl = candidate;
              }
            }
          }

          if (!bestEl || bestScore < 160) {
            var blocks = document.querySelectorAll('div, section');
            for (var b = 0; b < blocks.length; b++) {
              var blk = blocks[b];
              if (blk.id === 'musubi-reader-overlay') continue;
              if (blk.querySelectorAll('div').length > 80) continue;
              var bScore = scoreElement(blk);
              if (bScore > bestScore) {
                bestScore = bScore;
                bestEl = blk;
              }
            }
          }

          if (!bestEl) {
            return { active: false, fallbackReason: 'insufficient_content' };
          }

          var clone = bestEl.cloneNode(true);
          var noisy = clone.querySelectorAll(NOISE_SELECTORS);
          for (var k = 0; k < noisy.length; k++) {
            if (noisy[k] && noisy[k].parentNode) {
              noisy[k].parentNode.removeChild(noisy[k]);
            }
          }

          // Strip inline layout/color styles and legacy color attributes that break readability (especially in dark mode)
          var styledNodes = clone.querySelectorAll('[style], [color], [bgcolor]');
          for (var st = 0; st < styledNodes.length; st++) {
            var node = styledNodes[st];
            node.removeAttribute('color');
            node.removeAttribute('bgcolor');
            if (node.tagName === 'IMG' || node.tagName === 'VIDEO') {
              node.removeAttribute('style');
            } else if (node.style) {
              node.style.removeProperty('color');
              node.style.removeProperty('background');
              node.style.removeProperty('background-color');
              node.style.removeProperty('border-color');
              node.style.removeProperty('font-size');
              node.style.removeProperty('line-height');
              node.style.removeProperty('width');
              node.style.removeProperty('max-width');
              node.style.removeProperty('min-width');
              node.style.removeProperty('margin-left');
              node.style.removeProperty('margin-right');
            }
          }

          // Promote lazy-loaded images
          var imgs = clone.querySelectorAll('img');
          for (var im = 0; im < imgs.length; im++) {
            var img = imgs[im];
            var lazySrc = img.getAttribute('data-src') || img.getAttribute('data-original') || img.getAttribute('data-lazy-src');
            if (lazySrc && (!img.getAttribute('src') || img.getAttribute('src').indexOf('data:image') === 0)) {
              img.setAttribute('src', lazySrc);
            }
            img.removeAttribute('width');
            img.removeAttribute('height');
          }

          var extractedLen = (clone.textContent || '').replace(/\s+/g, ' ').trim().length;
          if (extractedLen < 80) {
            return { active: false, fallbackReason: 'insufficient_content' };
          }

          if (!document.getElementById('musubi-reader-style')) {
            var style = document.createElement('style');
            style.id = 'musubi-reader-style';
            style.textContent = [
              'html.musubi-reader-active, html.musubi-reader-active body { margin: 0 !important; padding: 0 !important; background: #FAF9F6 !important; color: #1C1917 !important; overflow-x: hidden !important; }',
              'html.musubi-reader-active > body > *:not(#musubi-reader-overlay):not(#musubi-adpicker-box) { display: none !important; }',
              '#musubi-reader-overlay { box-sizing: border-box; max-width: 720px; margin: 0 auto; padding: 20px 18px 64px; font-family: -apple-system, BlinkMacSystemFont, "Hiragino Sans", "Hiragino Kaku Gothic ProN", sans-serif; font-size: var(--musubi-reader-font-size, 17px); line-height: var(--musubi-reader-line-height, 1.75); color: #1C1917 !important; background: #FAF9F6 !important; word-break: break-word; overflow-wrap: anywhere; }',
              '#musubi-reader-overlay *:not(img):not(video):not(svg):not(canvas) { color: #1C1917 !important; background-color: transparent !important; border-color: rgba(0,0,0,0.14) !important; text-shadow: none !important; }',
              '#musubi-reader-overlay .musubi-reader-title { font-size: 1.38em; line-height: 1.35; font-weight: 700; margin: 0 0 18px; padding-bottom: 12px; border-bottom: 1px solid rgba(0,0,0,0.12) !important; }',
              '#musubi-reader-overlay h1, #musubi-reader-overlay h2, #musubi-reader-overlay h3, #musubi-reader-overlay h4 { line-height: 1.4; margin: 1.4em 0 0.6em; font-weight: 700; }',
              '#musubi-reader-overlay h2 { font-size: 1.22em; }',
              '#musubi-reader-overlay h3 { font-size: 1.1em; }',
              '#musubi-reader-overlay p, #musubi-reader-overlay dd, #musubi-reader-overlay li { font-size: 1em; line-height: inherit; margin: 0 0 1em; }',
              '#musubi-reader-overlay img, #musubi-reader-overlay video, #musubi-reader-overlay figure { max-width: 100% !important; height: auto !important; border-radius: 8px; margin: 12px 0; display: block; }',
              '#musubi-reader-overlay a, #musubi-reader-overlay a * { color: #2563EB !important; text-decoration: underline; text-underline-offset: 2px; }',
              '#musubi-reader-overlay blockquote { margin: 1em 0; padding: 8px 14px; border-left: 3px solid #9CA3AF !important; background-color: rgba(0,0,0,0.04) !important; border-radius: 0 6px 6px 0; }',
              '#musubi-reader-overlay pre { overflow-x: auto; padding: 12px; border-radius: 8px; background-color: rgba(0,0,0,0.06) !important; font-size: 0.86em; line-height: 1.5; }',
              '#musubi-reader-overlay code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; }',
              '#musubi-reader-overlay table { width: 100%; border-collapse: collapse; overflow-x: auto; display: block; margin: 1em 0; }',
              '#musubi-reader-overlay th, #musubi-reader-overlay td { border: 1px solid rgba(0,0,0,0.15) !important; padding: 6px 8px; font-size: 0.9em; }',
              'html.musubi-dark-mode.musubi-reader-active, html.musubi-dark-mode.musubi-reader-active body { background: #141416 !important; color: #E5E7EB !important; }',
              'html.musubi-dark-mode #musubi-reader-overlay { color: #E5E7EB !important; background: #141416 !important; }',
              'html.musubi-dark-mode #musubi-reader-overlay *:not(img):not(video):not(svg):not(canvas) { color: #E5E7EB !important; background-color: transparent !important; border-color: rgba(255,255,255,0.18) !important; }',
              'html.musubi-dark-mode #musubi-reader-overlay .musubi-reader-title { border-bottom-color: rgba(255,255,255,0.14) !important; }',
              'html.musubi-dark-mode #musubi-reader-overlay a, html.musubi-dark-mode #musubi-reader-overlay a * { color: #60A5FA !important; }',
              'html.musubi-dark-mode #musubi-reader-overlay blockquote { background-color: rgba(255,255,255,0.07) !important; border-left-color: #9CA3AF !important; }',
              'html.musubi-dark-mode #musubi-reader-overlay pre { background-color: rgba(255,255,255,0.08) !important; }',
              'html.musubi-dark-mode #musubi-reader-overlay th, html.musubi-dark-mode #musubi-reader-overlay td { border-color: rgba(255,255,255,0.18) !important; }',
              '@media (prefers-color-scheme: dark) {',
              '  html:not(.musubi-dark-mode-off).musubi-reader-active, html:not(.musubi-dark-mode-off).musubi-reader-active body { background: #141416 !important; color: #E5E7EB !important; }',
              '  html:not(.musubi-dark-mode-off) #musubi-reader-overlay { color: #E5E7EB !important; background: #141416 !important; }',
              '  html:not(.musubi-dark-mode-off) #musubi-reader-overlay *:not(img):not(video):not(svg):not(canvas) { color: #E5E7EB !important; background-color: transparent !important; border-color: rgba(255,255,255,0.18) !important; }',
              '  html:not(.musubi-dark-mode-off) #musubi-reader-overlay .musubi-reader-title { border-bottom-color: rgba(255,255,255,0.14) !important; }',
              '  html:not(.musubi-dark-mode-off) #musubi-reader-overlay a, html:not(.musubi-dark-mode-off) #musubi-reader-overlay a * { color: #60A5FA !important; }',
              '  html:not(.musubi-dark-mode-off) #musubi-reader-overlay blockquote { background-color: rgba(255,255,255,0.07) !important; border-left-color: #9CA3AF !important; }',
              '  html:not(.musubi-dark-mode-off) #musubi-reader-overlay pre { background-color: rgba(255,255,255,0.08) !important; }',
              '  html:not(.musubi-dark-mode-off) #musubi-reader-overlay th, html:not(.musubi-dark-mode-off) #musubi-reader-overlay td { border-color: rgba(255,255,255,0.18) !important; }',
              '}'
            ].join('\n');
            (document.head || document.documentElement).appendChild(style);
          }

          window.__musubiReaderSavedScrollY = window.scrollY || 0;

          var overlay = document.createElement('div');
          overlay.id = 'musubi-reader-overlay';

          var pageH1 = document.querySelector('h1');
          var titleText = (pageH1 && cleanTextLen(pageH1) > 0 && cleanTextLen(pageH1) < 200)
            ? (pageH1.innerText || pageH1.textContent || '').trim()
            : (document.title || '').trim();
          var cloneHasTitle = clone.querySelector('h1') !== null;
          if (titleText && !cloneHasTitle) {
            var titleEl = document.createElement('h1');
            titleEl.className = 'musubi-reader-title';
            titleEl.textContent = titleText;
            overlay.appendChild(titleEl);
          }

          overlay.appendChild(clone);
          document.body.appendChild(overlay);
          root.classList.add('musubi-reader-active');
          window.scrollTo(0, 0);
          return { active: true };
        } catch (e) {
          return { active: false, fallbackReason: 'error' };
        }
      })();
    """#
      .replacingOccurrences(of: "__FONT_SIZE__", with: String(format: "%.0f", fontSize))
      .replacingOccurrences(of: "__LINE_HEIGHT__", with: String(format: "%.2f", lineHeight))
  }

  // MARK: - WebView Night Dark Mode

  private func updateWebViewDarkBackground() {
    if darkModeEnabled {
      let darkBg = UIColor(red: 0x14 / 255.0, green: 0x14 / 255.0, blue: 0x16 / 255.0, alpha: 1.0)
      backgroundColor = darkBg
      webView.isOpaque = false
      webView.backgroundColor = darkBg
      webView.scrollView.backgroundColor = darkBg
    } else {
      backgroundColor = .systemBackground
      webView.isOpaque = true
      webView.backgroundColor = .systemBackground
      webView.scrollView.backgroundColor = .systemBackground
    }
  }

  private func applyDarkModeInPage() {
    let script = Self.buildDarkModeScript(
      enabled: darkModeEnabled,
      checkExistingDarkSite: hasFinishedInitialLoad
    )
    webView.evaluateJavaScript(script, completionHandler: nil)
  }

  private static func buildDarkModeScript(enabled: Bool, checkExistingDarkSite: Bool) -> String {
    let enabledLiteral = enabled ? "true" : "false"
    let checkLiteral = checkExistingDarkSite ? "true" : "false"
    return #"""
      (function() {
        try {
          var enabled = __ENABLED__;
          var checkExistingDark = __CHECK_DARK__;
          var root = document.documentElement;
          if (!root) return;

          var STYLE_ID = 'musubi-dark-mode-style';
          if (!document.getElementById(STYLE_ID)) {
            var style = document.createElement('style');
            style.id = STYLE_ID;
            style.textContent = [
              'html.musubi-dark-mode:not(.musubi-reader-active):not(.musubi-dark-mode-site-dark),',
              'html.musubi-dark-mode:not(.musubi-reader-active):not(.musubi-dark-mode-site-dark) body {',
              '  background-color: #141416 !important;',
              '  color: #E5E7EB !important;',
              '  color-scheme: dark !important;',
              '}',
              'html.musubi-dark-mode:not(.musubi-reader-active):not(.musubi-dark-mode-site-dark) body *:not(img):not(video):not(picture):not(canvas):not(svg):not(svg *):not(iframe):not(button):not(input):not(select):not(textarea) {',
              '  background-color: transparent !important;',
              '  color: #E5E7EB !important;',
              '  border-color: rgba(255,255,255,0.16) !important;',
              '  text-shadow: none !important;',
              '}',
              'html.musubi-dark-mode:not(.musubi-reader-active):not(.musubi-dark-mode-site-dark) a,',
              'html.musubi-dark-mode:not(.musubi-reader-active):not(.musubi-dark-mode-site-dark) a * {',
              '  color: #60A5FA !important;',
              '}',
              'html.musubi-dark-mode:not(.musubi-reader-active):not(.musubi-dark-mode-site-dark) pre,',
              'html.musubi-dark-mode:not(.musubi-reader-active):not(.musubi-dark-mode-site-dark) code {',
              '  background-color: #1F2024 !important;',
              '  color: #E5E7EB !important;',
              '}',
              'html.musubi-dark-mode:not(.musubi-reader-active):not(.musubi-dark-mode-site-dark) blockquote {',
              '  background-color: rgba(255,255,255,0.06) !important;',
              '  border-left-color: #6B7280 !important;',
              '}',
              'html.musubi-dark-mode:not(.musubi-reader-active):not(.musubi-dark-mode-site-dark) header,',
              'html.musubi-dark-mode:not(.musubi-reader-active):not(.musubi-dark-mode-site-dark) nav {',
              '  background-color: #1C1C1E !important;',
              '}',
              'html.musubi-dark-mode:not(.musubi-reader-active):not(.musubi-dark-mode-site-dark) img,',
              'html.musubi-dark-mode:not(.musubi-reader-active):not(.musubi-dark-mode-site-dark) video {',
              '  filter: brightness(0.92);',
              '}'
            ].join('\n');
            (document.head || root).appendChild(style);
          }

          if (!enabled) {
            root.classList.remove('musubi-dark-mode');
            root.classList.remove('musubi-dark-mode-site-dark');
            root.classList.add('musubi-dark-mode-off');
            return;
          }

          root.classList.remove('musubi-dark-mode-off');

          if (checkExistingDark && document.body && !root.classList.contains('musubi-reader-active')) {
            var wasActive = root.classList.contains('musubi-dark-mode');
            if (wasActive) root.classList.remove('musubi-dark-mode');
            var bg = window.getComputedStyle(document.body).backgroundColor || '';
            var m = bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/);
            if (m) {
              var alpha = m[4] !== undefined ? parseFloat(m[4]) : 1;
              if (alpha > 0.5) {
                var r = parseInt(m[1], 10);
                var g = parseInt(m[2], 10);
                var b = parseInt(m[3], 10);
                var luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
                if (luminance < 0.22) {
                  root.classList.add('musubi-dark-mode-site-dark');
                } else {
                  root.classList.remove('musubi-dark-mode-site-dark');
                }
              }
            }
          }

          root.classList.add('musubi-dark-mode');
        } catch (e) {}
      })();
    """#
      .replacingOccurrences(of: "__ENABLED__", with: enabledLiteral)
      .replacingOccurrences(of: "__CHECK_DARK__", with: checkLiteral)
  }

  // MARK: - Adaptive AdBlock Picker & Custom Hide Selectors

  private func applyCustomHideSelectorsInPage() {
    guard hasFinishedInitialLoad else {
      return
    }
    let script = Self.buildCustomHideSelectorsScript(customHideSelectors)
    webView.evaluateJavaScript(script, completionHandler: nil)
  }

  private static func buildCustomHideSelectorsScript(_ selectors: [String]) -> String {
    let unsafeSelector = try? NSRegularExpression(
      pattern: #"[{};<\\\r\n\0]|javascript:|expression\("#,
      options: [.caseInsensitive]
    )
    let cleaned = selectors
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { selector in
        guard !selector.isEmpty && selector.count <= 240 else { return false }
        let range = NSRange(selector.startIndex..<selector.endIndex, in: selector)
        return unsafeSelector?.firstMatch(in: selector, options: [], range: range) == nil
      }
    let jsonData = (try? JSONSerialization.data(withJSONObject: cleaned, options: [])) ?? Data("[]".utf8)
    let jsonLiteral = String(data: jsonData, encoding: .utf8) ?? "[]"
    return #"""
      (function() {
        try {
          var selectors = __SELECTORS_JSON__;
          var STYLE_ID = 'musubi-custom-adblock-style';
          var existing = document.getElementById(STYLE_ID);
          if (!Array.isArray(selectors) || selectors.length === 0) {
            if (existing && existing.parentNode) {
              existing.parentNode.removeChild(existing);
            }
            return;
          }
          var style = existing || document.createElement('style');
          style.id = STYLE_ID;
          style.textContent = selectors.join(',') + '{display:none!important;height:0!important;min-height:0!important;margin:0!important;padding:0!important;}';
          if (!existing) {
            (document.head || document.documentElement).appendChild(style);
          }
        } catch (e) {}
      })();
    """#.replacingOccurrences(of: "__SELECTORS_JSON__", with: jsonLiteral)
  }

  private func applyCustomBlockedDomainsInPage() {
    guard hasFinishedInitialLoad else {
      return
    }
    let script = Self.buildCustomBlockedDomainsScript(customBlockedDomains)
    webView.evaluateJavaScript(script, completionHandler: nil)
  }

  private static func buildCustomBlockedDomainsScript(_ domains: [String]) -> String {
    let cleaned = domains
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
      .filter { !$0.isEmpty }
    let jsonData = (try? JSONSerialization.data(withJSONObject: cleaned, options: [])) ?? Data("[]".utf8)
    let jsonLiteral = String(data: jsonData, encoding: .utf8) ?? "[]"
    return #"""
      (function() {
        try {
          var domains = __DOMAINS_JSON__;
          if (!Array.isArray(domains) || domains.length === 0) return;

          function matchesBlockedDomain(rawUrl) {
            if (!rawUrl || rawUrl.indexOf('http') !== 0) return false;
            try {
              var host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
              for (var i = 0; i < domains.length; i++) {
                var d = domains[i];
                if (host === d || host.endsWith('.' + d)) return true;
              }
            } catch (e) {}
            return false;
          }

          function hideTarget(el) {
            if (!el || el.id === 'musubi-reader-overlay') return;
            el.style.setProperty('display', 'none', 'important');
            el.style.setProperty('height', '0', 'important');
            el.style.setProperty('min-height', '0', 'important');
            el.style.setProperty('margin', '0', 'important');
            el.style.setProperty('padding', '0', 'important');
          }

          var iframes = document.querySelectorAll('iframe[src]');
          for (var i = 0; i < iframes.length; i++) {
            if (matchesBlockedDomain(iframes[i].getAttribute('src') || '')) {
              hideTarget(iframes[i]);
            }
          }

          var links = document.querySelectorAll('a[href]');
          for (var j = 0; j < links.length; j++) {
            var a = links[j];
            if (matchesBlockedDomain(a.getAttribute('href') || '')) {
              // Only hide links that look like ad banners (contain img/iframe or have minimal text)
              var hasMedia = a.querySelector('img, iframe') !== null;
              var textLen = (a.innerText || '').trim().length;
              if (hasMedia || textLen < 30) {
                hideTarget(a);
              }
            }
          }
        } catch (e) {}
      })();
    """#.replacingOccurrences(of: "__DOMAINS_JSON__", with: jsonLiteral)
  }

  private func applyAdPickerStateInPage() {
    adPickerTapRecognizer?.isEnabled = adPickerEnabled
    let enabledLiteral = adPickerEnabled ? "true" : "false"
    let script = #"""
      (function() {
        try {
          var enabled = __ENABLED__;
          var BOX_ID = 'musubi-adpicker-box';
          var LABEL_ID = 'musubi-adpicker-box-label';

          function removeOverlayBox() {
            var box = document.getElementById(BOX_ID);
            if (box && box.parentNode) box.parentNode.removeChild(box);
            if (window.__musubiPickerReposition) {
              window.removeEventListener('scroll', window.__musubiPickerReposition, true);
              window.removeEventListener('resize', window.__musubiPickerReposition, true);
              window.__musubiPickerReposition = null;
            }
          }

          function clearHighlight() {
            removeOverlayBox();
            window.__musubiPickedEl = null;
            window.__musubiPickedHistory = [];
          }

          function updateOverlayBox(el, labelText) {
            if (!el || !el.getBoundingClientRect) {
              removeOverlayBox();
              return;
            }
            var rect = el.getBoundingClientRect();
            var box = document.getElementById(BOX_ID);
            if (!box) {
              box = document.createElement('div');
              box.id = BOX_ID;
              box.style.cssText = [
                'position:fixed',
                'z-index:2147483647',
                'pointer-events:none',
                'box-sizing:border-box',
                'border:3px solid #EF4444',
                'background:rgba(239,68,68,0.24)',
                'border-radius:4px',
                'box-shadow:0 0 0 1px rgba(255,255,255,0.6) inset'
              ].join(';');
              var lbl = document.createElement('div');
              lbl.id = LABEL_ID;
              lbl.style.cssText = [
                'position:absolute',
                'top:-22px',
                'left:-3px',
                'background:#EF4444',
                'color:#FFFFFF',
                'font-family:-apple-system,sans-serif',
                'font-size:11px',
                'font-weight:700',
                'line-height:16px',
                'padding:2px 6px',
                'border-radius:4px 4px 0 0',
                'white-space:nowrap',
                'max-width:85vw',
                'overflow:hidden',
                'text-overflow:ellipsis'
              ].join(';');
              box.appendChild(lbl);
              (document.body || document.documentElement).appendChild(box);
            }
            box.style.left = Math.max(0, Math.round(rect.left)) + 'px';
            box.style.top = Math.max(0, Math.round(rect.top)) + 'px';
            box.style.width = Math.max(8, Math.round(rect.width)) + 'px';
            box.style.height = Math.max(8, Math.round(rect.height)) + 'px';
            var labelEl = document.getElementById(LABEL_ID);
            if (labelEl) {
              labelEl.textContent = labelText + ' (' + Math.round(rect.width) + 'x' + Math.round(rect.height) + ')';
              labelEl.style.top = rect.top < 26 ? '2px' : '-22px';
            }
          }

          function isSafeIdent(token) {
            if (!token || token.length < 2 || token.length > 60) return false;
            if (/^musubi-/.test(token)) return false;
            if (/^[0-9]/.test(token)) return false;
            if (/[0-9a-f]{8,}/i.test(token)) return false;
            // Reject disposable randomized IDs (e.g. fykfqavzc9ggc4r829fmggn9oz9h)
            if (token.length >= 12 && !/[-_]/.test(token) && /[a-z]/i.test(token) && /[0-9]/.test(token)) return false;
            return /^[A-Za-z_-][A-Za-z0-9_-]*$/.test(token);
          }

          function collapseRandomSubdomain(host) {
            var parts = host.split('.');
            if (parts.length <= 2) return host;
            var secondLast = parts[parts.length - 2];
            var last = parts[parts.length - 1];
            var isMultiTld = (last === 'jp' || last === 'uk' || last === 'au') &&
              (secondLast === 'co' || secondLast === 'ne' || secondLast === 'or' || secondLast === 'go' || secondLast === 'ac' || secondLast === 'com');
            var rootLen = isMultiTld ? 3 : 2;
            if (parts.length > rootLen && (/^[0-9a-z]{1,4}$/.test(parts[0]) || /^stg$|^cdn$|^ad[0-9]*$/i.test(parts[0]))) {
              return parts.slice(parts.length - rootLen).join('.');
            }
            return host;
          }

          function buildSelector(el) {
            if (!el || el === document.body || el === document.documentElement) return '';
            if (el.id && isSafeIdent(el.id)) {
              return '#' + el.id;
            }
            var tag = (el.tagName || 'div').toLowerCase();
            var clsList = [];
            if (el.classList) {
              for (var i = 0; i < el.classList.length && clsList.length < 2; i++) {
                var c = el.classList[i];
                if (isSafeIdent(c)) clsList.push(c);
              }
            }
            if (clsList.length > 0) {
              return tag + '.' + clsList.join('.');
            }
            var parent = el.parentElement;
            if (parent && parent !== document.body && parent !== document.documentElement) {
              var parentSel = parent.id && isSafeIdent(parent.id)
                ? ('#' + parent.id)
                : (parent.tagName || 'div').toLowerCase();
              var siblings = parent.children;
              var index = 1;
              for (var s = 0; s < siblings.length; s++) {
                if (siblings[s] === el) break;
                if (siblings[s].tagName === el.tagName) index += 1;
              }
              return parentSel + ' > ' + tag + ':nth-of-type(' + index + ')';
            }
            return tag;
          }

          function extractThirdPartyDomain(el, fallbackUrl) {
            var pageHost = (window.location && window.location.hostname || '').toLowerCase().replace(/^www\./, '');
            var candidates = [];
            function collectUrl(raw) {
              if (!raw || raw.indexOf('http') !== 0) return;
              try {
                var h = new URL(raw).hostname.toLowerCase().replace(/^www\./, '');
                if (h && h !== pageHost && !pageHost.endsWith('.' + h) && !h.endsWith('.' + pageHost)) {
                  candidates.push(collapseRandomSubdomain(h));
                }
              } catch (e) {}
            }
            if (fallbackUrl) collectUrl(fallbackUrl);
            if (el && el.getAttribute) {
              collectUrl(el.getAttribute('src'));
              collectUrl(el.getAttribute('href'));
            }
            var nested = el && el.querySelectorAll ? el.querySelectorAll('iframe[src], a[href], img[src]') : [];
            for (var i = 0; i < nested.length && candidates.length === 0; i++) {
              collectUrl(nested[i].getAttribute('src') || nested[i].getAttribute('href'));
            }
            return candidates[0] || '';
          }

          window.__musubiIsArticleBodyGuard = function(el) {
            if (!el || el === document.body || el === document.documentElement) return true;
            var tag = (el.tagName || '').toUpperCase();
            if (tag === 'ARTICLE' || tag === 'MAIN' || el.id === 'musubi-reader-overlay') return true;
            var textLen = (el.innerText || '').replace(/\s+/g, ' ').trim().length;
            var pCount = el.querySelectorAll ? el.querySelectorAll('p, dd').length : 0;
            if (textLen >= 600 && pCount >= 3) return true;
            return false;
          };

          window.__musubiSelectAdElement = function(el, fallbackUrl, historyMode) {
            if (!el || el === document.body || el === document.documentElement) return;
            if (!Array.isArray(window.__musubiPickedHistory)) {
              window.__musubiPickedHistory = [];
            }
            if (historyMode === 'push' && window.__musubiPickedEl && window.__musubiPickedEl !== el) {
              window.__musubiPickedHistory.push(window.__musubiPickedEl);
            } else if (historyMode !== 'keep') {
              window.__musubiPickedHistory = [];
            }

            window.__musubiPickedEl = el;
            var selector = buildSelector(el);
            var domain = extractThirdPartyDomain(el, fallbackUrl || '');
            var siteHost = (window.location && window.location.hostname || '').toLowerCase().replace(/^www\./, '');
            var previewText = (el.innerText || el.getAttribute('alt') || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 80);
            var matchCount = 1;
            if (selector) {
              try {
                matchCount = document.querySelectorAll(selector).length;
              } catch (e) {}
            }

            var labelText = selector || domain || (el.tagName || 'element').toLowerCase();
            updateOverlayBox(el, labelText);

            if (window.__musubiPickerReposition) {
              window.removeEventListener('scroll', window.__musubiPickerReposition, true);
              window.removeEventListener('resize', window.__musubiPickerReposition, true);
            }
            window.__musubiPickerReposition = function() {
              if (window.__musubiPickedEl) {
                updateOverlayBox(window.__musubiPickedEl, labelText);
              }
            };
            window.addEventListener('scroll', window.__musubiPickerReposition, true);
            window.addEventListener('resize', window.__musubiPickerReposition, true);

            try {
              if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.musubiAdPicked) {
                window.webkit.messageHandlers.musubiAdPicked.postMessage({
                  selector: selector,
                  domain: domain,
                  siteHost: siteHost,
                  tagName: (el.tagName || '').toLowerCase(),
                  previewText: previewText,
                  matchCount: matchCount,
                  canGoBack: window.__musubiPickedHistory.length > 0
                });
              }
            } catch (e) {}
          };

          if (!enabled) {
            clearHighlight();
          }
        } catch (e) {}
      })();
    """#.replacingOccurrences(of: "__ENABLED__", with: enabledLiteral)
    webView.evaluateJavaScript(script, completionHandler: nil)
  }

  @objc private func handleAdPickerTap(_ recognizer: UITapGestureRecognizer) {
    guard adPickerEnabled, recognizer.state == .ended else {
      return
    }
    let pt = recognizer.location(in: webView)
    pickAdElementAtPoint(pt)
  }

  private func pickAdElementAtPoint(_ point: CGPoint) {
    let x = String(format: "%.1f", Double(point.x))
    let y = String(format: "%.1f", Double(point.y))
    let script = #"""
      (function() {
        try {
          var list = document.elementsFromPoint(__X__, __Y__);
          if (!list || list.length === 0) return;
          var target = null;
          for (var i = 0; i < list.length; i++) {
            var el = list[i];
            if (!el || el === document.body || el === document.documentElement) continue;
            if (el.id === 'musubi-reader-overlay') continue;
            target = el;
            break;
          }
          if (target && typeof window.__musubiSelectAdElement === 'function') {
            window.__musubiSelectAdElement(target, '');
          }
        } catch (e) {}
      })();
    """#
      .replacingOccurrences(of: "__X__", with: x)
      .replacingOccurrences(of: "__Y__", with: y)
    webView.evaluateJavaScript(script, completionHandler: nil)
  }

  private func pickAdElementByLinkUrl(_ linkUrl: String) {
    // Ensure helper is installed before selecting from long-press context menu
    applyAdPickerStateInPage()
    let jsonData = (try? JSONSerialization.data(withJSONObject: [linkUrl], options: [])) ?? Data("[\"\"]".utf8)
    let jsonLiteral = String(data: jsonData, encoding: .utf8) ?? "[\"\"]"
    let script = #"""
      (function() {
        try {
          var targetUrl = (__URL_JSON__)[0] || '';
          var matched = null;
          if (targetUrl) {
            var links = document.querySelectorAll('a[href]');
            for (var i = 0; i < links.length; i++) {
              if (links[i].href === targetUrl || links[i].getAttribute('href') === targetUrl) {
                matched = links[i];
                break;
              }
            }
          }
          if (matched && typeof window.__musubiSelectAdElement === 'function') {
            window.__musubiSelectAdElement(matched, targetUrl);
            return;
          }
          // Fallback: report normalized root domain if DOM node was inside a cross-origin iframe
          var pageHost = (window.location && window.location.hostname || '').toLowerCase().replace(/^www\./, '');
          var domain = '';
          try {
            var h = new URL(targetUrl).hostname.toLowerCase().replace(/^www\./, '');
            if (h && h !== pageHost) {
              var parts = h.split('.');
              if (parts.length > 2) {
                var secondLast = parts[parts.length - 2];
                var last = parts[parts.length - 1];
                var isMultiTld = (last === 'jp' || last === 'uk' || last === 'au') &&
                  (secondLast === 'co' || secondLast === 'ne' || secondLast === 'or' || secondLast === 'go' || secondLast === 'ac' || secondLast === 'com');
                var rootLen = isMultiTld ? 3 : 2;
                if (parts.length > rootLen && (/^[0-9a-z]{1,4}$/.test(parts[0]) || /^stg$|^cdn$|^ad[0-9]*$/i.test(parts[0]))) {
                  h = parts.slice(parts.length - rootLen).join('.');
                }
              }
              domain = h;
            }
          } catch (e) {}
          if (domain && window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.musubiAdPicked) {
            window.webkit.messageHandlers.musubiAdPicked.postMessage({
              selector: '',
              domain: domain,
              siteHost: pageHost,
              tagName: 'a',
              previewText: targetUrl.slice(0, 80)
            });
          }
        } catch (e) {}
      })();
    """#.replacingOccurrences(of: "__URL_JSON__", with: jsonLiteral)
    webView.evaluateJavaScript(script, completionHandler: nil)
  }

  public func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
  ) -> Bool {
    if gestureRecognizer === adPickerTapRecognizer {
      return true
    }
    return false
  }

  private func expandAdPickerSelectionInPage() {
    let script = #"""
      (function() {
        try {
          var current = window.__musubiPickedEl;
          if (!current || !current.parentElement) return;
          var parent = current.parentElement;
          if (typeof window.__musubiIsArticleBodyGuard === 'function' && window.__musubiIsArticleBodyGuard(parent)) {
            return;
          }
          if (typeof window.__musubiSelectAdElement === 'function') {
            window.__musubiSelectAdElement(parent, '', 'push');
          }
        } catch (e) {}
      })();
    """#
    webView.evaluateJavaScript(script, completionHandler: nil)
  }

  private func shrinkAdPickerSelectionInPage() {
    let script = #"""
      (function() {
        try {
          if (!Array.isArray(window.__musubiPickedHistory) || window.__musubiPickedHistory.length === 0) {
            return;
          }
          var prev = window.__musubiPickedHistory.pop();
          if (prev && typeof window.__musubiSelectAdElement === 'function') {
            window.__musubiSelectAdElement(prev, '', 'keep');
          }
        } catch (e) {}
      })();
    """#
    webView.evaluateJavaScript(script, completionHandler: nil)
  }

  fileprivate func handleAdPickedScriptMessage(_ body: Any) {
    guard let dict = body as? [String: Any] else {
      return
    }
    let selector = (dict["selector"] as? String) ?? ""
    let domain = (dict["domain"] as? String) ?? ""
    let siteHost = (dict["siteHost"] as? String) ?? ""
    let tagName = (dict["tagName"] as? String) ?? ""
    let previewText = (dict["previewText"] as? String) ?? ""
    var payload: [String: Any] = [
      "selector": selector,
      "siteHost": siteHost,
      "tagName": tagName,
      "previewText": previewText,
    ]
    if !domain.isEmpty {
      payload["domain"] = domain
    }
    if let matchCount = dict["matchCount"] as? Int {
      payload["matchCount"] = matchCount
    }
    if let canGoBack = dict["canGoBack"] as? Bool {
      payload["canGoBack"] = canGoBack
    }
    onAdPickerSelect(payload)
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
    if adPickerEnabled && hasFinishedInitialLoad &&
       (navigationAction.navigationType == .linkActivated ||
        navigationAction.navigationType == .formSubmitted ||
        navigationAction.targetFrame?.isMainFrame == true) {
      decisionHandler(.cancel)
      return
    }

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

    if scheme == "http" || scheme == "https" || scheme == "about" {
      if isShowingOfflineFallback && (scheme == "http" || scheme == "https") && (navigationAction.targetFrame?.isMainFrame ?? true) {
        isShowingOfflineFallback = false
      }
      decisionHandler(.allow)
      return
    }

    if scheme == "data" || scheme == "blob" {
      if navigationAction.targetFrame?.isMainFrame == true {
        decisionHandler(.cancel)
        return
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
    if adPickerEnabled {
      return nil
    }
    if navigationAction.targetFrame == nil, let targetUrl = navigationAction.request.url {
      let scheme = targetUrl.scheme?.lowercased()
      if scheme == "http" || scheme == "https" {
        webView.load(navigationAction.request)
      }
    }
    return nil
  }

  public func webView(
    _ webView: WKWebView,
    contextMenuConfigurationForElement elementInfo: WKContextMenuElementInfo,
    completionHandler: @escaping (UIContextMenuConfiguration?) -> Void
  ) {
    guard let linkUrl = elementInfo.linkURL?.absoluteString, !linkUrl.isEmpty else {
      completionHandler(nil)
      return
    }
    let config = UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] suggestedActions in
      let blockAction = UIAction(
        title: "この広告をブロック",
        image: UIImage(systemName: "shield.slash"),
        attributes: .destructive
      ) { [weak self] _ in
        Task { @MainActor in
          self?.pickAdElementByLinkUrl(linkUrl)
        }
      }
      return UIMenu(title: "", children: [blockAction] + suggestedActions)
    }
    completionHandler(config)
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

private final class MusubiWeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
  weak var target: MusubiWebView?

  init(target: MusubiWebView) {
    self.target = target
  }

  func userContentController(
    _ userContentController: WKUserContentController,
    didReceive message: WKScriptMessage
  ) {
    let name = message.name
    let body = message.body
    if name == "musubiReaderReady" {
      Task { @MainActor [weak self] in
        self?.target?.handleReaderReadyScriptMessage(body)
      }
    } else if name == "musubiAdPicked" {
      Task { @MainActor [weak self] in
        self?.target?.handleAdPickedScriptMessage(body)
      }
    }
  }
}
