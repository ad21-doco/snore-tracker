import ExpoModulesCore
#if os(iOS)
import UIKit
#endif

public final class ProximityScreenModule: Module {
  private var shouldEnable = false

  public func definition() -> ModuleDefinition {
    Name("ProximityScreen")

    AsyncFunction("setEnabled") { (enabled: Bool) -> Bool in
      self.shouldEnable = enabled
      self.applyProximityMonitoring(enabled)
      return true
    }

    OnAppEntersForeground {
      if self.shouldEnable {
        self.applyProximityMonitoring(true)
      }
    }

    OnAppEntersBackground {
      if self.shouldEnable {
        self.applyProximityMonitoring(false)
      }
    }

    OnDestroy {
      self.shouldEnable = false
      self.applyProximityMonitoring(false)
    }
  }

  private func applyProximityMonitoring(_ enabled: Bool) {
    #if os(iOS)
    DispatchQueue.main.async {
      UIDevice.current.isProximityMonitoringEnabled = enabled
    }
    #endif
  }
}
