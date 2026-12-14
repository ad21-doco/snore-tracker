import ExpoModulesCore
#if os(iOS)
import UIKit
#endif

public final class ProximityScreenModule: Module {
  // メインスレッド専用で読み書きし、スレッド間のデータ競合を防ぐ
  private var shouldEnable = false

  public func definition() -> ModuleDefinition {
    Name("ProximityScreen")

    AsyncFunction("setEnabled") { (enabled: Bool, promise: Promise) in
      DispatchQueue.main.async {
        self.shouldEnable = enabled
        self.applyProximityMonitoringOnMain(enabled)
        promise.resolve(true)
      }
    }

    OnAppEntersForeground {
      DispatchQueue.main.async {
        if self.shouldEnable {
          self.applyProximityMonitoringOnMain(true)
        }
      }
    }

    OnAppEntersBackground {
      DispatchQueue.main.async {
        if self.shouldEnable {
          self.applyProximityMonitoringOnMain(false)
        }
      }
    }

    OnDestroy {
      DispatchQueue.main.async {
        self.shouldEnable = false
        self.applyProximityMonitoringOnMain(false)
      }
    }
  }

  private func applyProximityMonitoringOnMain(_ enabled: Bool) {
    #if os(iOS)
    UIDevice.current.isProximityMonitoringEnabled = enabled
    #endif
  }
}
