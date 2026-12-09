import ExpoModulesCore

public final class MusubiWebViewModule: Module {
  public func definition() -> ModuleDefinition {
    Name("MusubiWebView")

    AsyncFunction("compileAdBlockRules") { (rulesJson: String, fallbackRulesJson: String?, promise: Promise) in
      Task { @MainActor in
        MusubiAdBlockRuleStore.shared.compileRules(
          primaryJson: rulesJson,
          fallbackJson: fallbackRulesJson
        ) { result in
          promise.resolve(result)
        }
      }
    }

    View(MusubiWebView.self) {
      Events("onLoadStart", "onLoadEnd", "onAutoScrollStateChange", "onTranslationStateChange", "onReaderModeStateChange", "onAdPickerSelect")

      Prop("url") { (view, url: String?) in
        view.url = url ?? ""
      }

      Prop("offlineHtmlPath") { (view, offlineHtmlPath: String?) in
        view.offlineHtmlPath = offlineHtmlPath
      }

      Prop("adBlockEnabled", true) { (view, adBlockEnabled: Bool) in
        view.adBlockEnabled = adBlockEnabled
      }

      Prop("preferOfflineCache", false) { (view, preferOfflineCache: Bool) in
        view.preferOfflineCache = preferOfflineCache
      }

      Prop("ignoreHttpCache", false) { (view, ignoreHttpCache: Bool) in
        view.ignoreHttpCache = ignoreHttpCache
      }

      Prop("autoScrollEnabled", false) { (view, autoScrollEnabled: Bool) in
        view.autoScrollEnabled = autoScrollEnabled
      }

      Prop("autoScrollSpeed", 40.0) { (view, autoScrollSpeed: Double) in
        view.autoScrollSpeed = max(0, autoScrollSpeed)
      }

      Prop("bilingualTranslationEnabled", false) { (view, enabled: Bool) in
        view.bilingualTranslationEnabled = enabled
      }

      Prop("readerModeEnabled", false) { (view, enabled: Bool) in
        view.readerModeEnabled = enabled
      }

      Prop("readerFontSize", 17.0) { (view, size: Double) in
        view.readerFontSize = min(max(size, 12.0), 28.0)
      }

      Prop("readerLineHeight", 1.75) { (view, lineHeight: Double) in
        view.readerLineHeight = min(max(lineHeight, 1.3), 2.4)
      }

      Prop("darkModeEnabled", false) { (view, enabled: Bool) in
        view.darkModeEnabled = enabled
      }

      Prop("adPickerEnabled", false) { (view, enabled: Bool) in
        view.adPickerEnabled = enabled
      }

      Prop("adPickerExpandTick", 0) { (view, tick: Int) in
        view.adPickerExpandTick = tick
      }

      Prop("adPickerShrinkTick", 0) { (view, tick: Int) in
        view.adPickerShrinkTick = tick
      }

      Prop("customHideSelectors", [String]()) { (view, selectors: [String]) in
        view.customHideSelectors = selectors
      }

      Prop("customBlockedDomains", [String]()) { (view, domains: [String]) in
        view.customBlockedDomains = domains
      }

      OnViewDidUpdateProps { view in
        view.applyPendingUpdates()
      }
    }
  }
}
