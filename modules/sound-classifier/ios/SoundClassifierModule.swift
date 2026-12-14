import ExpoModulesCore
#if os(iOS)
import AVFoundation
import CoreMedia
import Foundation
import SoundAnalysis
import UIKit
#endif

public final class SoundClassifierModule: Module {
  public func definition() -> ModuleDefinition {
    Name("SoundClassifier")

    AsyncFunction("analyzeFile") { (uri: String, snoreThreshold: Double?, voiceThreshold: Double?, promise: Promise) in
      #if os(iOS)
      let snoreMin = Self.sanitizeThreshold(snoreThreshold, defaultValue: 0.30)
      let voiceMin = Self.sanitizeThreshold(voiceThreshold, defaultValue: 0.40)

      DispatchQueue.global(qos: .userInitiated).async {
        let bgTask = BackgroundTaskGuard()
        bgTask.begin()
        defer { bgTask.end() }

        do {
          let fileURL = Self.parseFileURL(uri)

          guard Self.isAllowedAudioPath(fileURL) else {
            promise.reject("INVALID_PATH", "許可されていない音声ファイルパスです。")
            return
          }

          guard FileManager.default.fileExists(atPath: fileURL.path) else {
            promise.reject("FILE_NOT_FOUND", "音声ファイルが見つかりませんでした。")
            return
          }

          let analyzer = try SNAudioFileAnalyzer(url: fileURL)
          let request = try SNClassifySoundRequest(classifierIdentifier: .version1)
          request.windowDuration = CMTimeMakeWithSeconds(1.0, preferredTimescale: 44100)
          request.overlapFactor = 0.5

          let observer = SnoreSoundResultsObserver(
            snoreThreshold: snoreMin,
            voiceThreshold: voiceMin
          )
          try analyzer.add(request, withObserver: observer)
          analyzer.analyze()

          if let err = observer.analysisError {
            promise.reject("ANALYSIS_FAILED", err.localizedDescription)
            return
          }

          let merged = observer.buildMergedResults()
          promise.resolve(merged as Any)
        } catch {
          promise.reject("ANALYSIS_FAILED", error.localizedDescription)
        }
      }
      #else
      promise.resolve([] as Any)
      #endif
    }
  }

  #if os(iOS)
  /// しきい値を 0.0〜1.0 の有限値に正規化する（不正値時はデフォルト値を使用）
  private static func sanitizeThreshold(_ value: Double?, defaultValue: Double) -> Double {
    guard let v = value, v.isFinite else {
      return defaultValue
    }
    return min(1.0, max(0.0, v))
  }

  /// file:// URI またはローカルパスを安全に URL へ変換する（未エンコード文字にも対応）
  private static func parseFileURL(_ uri: String) -> URL {
    if uri.hasPrefix("file://") {
      if let parsed = URL(string: uri), parsed.isFileURL {
        return parsed
      }
      let stripped = String(uri.dropFirst("file://".count))
      let decoded = stripped.removingPercentEncoding ?? stripped
      return URL(fileURLWithPath: decoded)
    }
    return URL(fileURLWithPath: uri)
  }

  /// アプリ管理下（Documents / Caches / tmp）配下のファイルパスのみ許可する
  private static func isAllowedAudioPath(_ fileURL: URL) -> Bool {
    let resolvedPath = fileURL.standardizedFileURL.resolvingSymlinksInPath().path
    let fm = FileManager.default
    var allowedRoots: [URL] = []
    allowedRoots.append(contentsOf: fm.urls(for: .documentDirectory, in: .userDomainMask))
    allowedRoots.append(contentsOf: fm.urls(for: .cachesDirectory, in: .userDomainMask))
    allowedRoots.append(fm.temporaryDirectory)

    return allowedRoots.contains { root in
      var prefix = root.standardizedFileURL.resolvingSymlinksInPath().path
      if !prefix.hasSuffix("/") {
        prefix += "/"
      }
      return resolvedPath.hasPrefix(prefix)
    }
  }
  #endif
}

#if os(iOS)
/// 長時間の音声解析中にアプリがバックグラウンド遷移しても即座に中断されないよう保護する
private final class BackgroundTaskGuard {
  private var taskId: UIBackgroundTaskIdentifier = .invalid
  private var finished = false
  private let lock = NSLock()

  func begin() {
    DispatchQueue.main.async {
      self.lock.lock()
      defer { self.lock.unlock() }
      if self.finished { return }
      self.taskId = UIApplication.shared.beginBackgroundTask(withName: "SnoreSoundAnalysis") { [weak self] in
        self?.end()
      }
    }
  }

  func end() {
    self.lock.lock()
    self.finished = true
    let idToEnd = self.taskId
    self.taskId = .invalid
    self.lock.unlock()

    guard idToEnd != .invalid else { return }
    DispatchQueue.main.async {
      UIApplication.shared.endBackgroundTask(idToEnd)
    }
  }
}
#endif

#if os(iOS)
private struct RawHit {
  let category: String
  let startSec: Double
  let endSec: Double
  let confidence: Double
  let rawLabel: String
}

private final class SnoreSoundResultsObserver: NSObject, SNResultsObserving {
  private static let voiceIdentifiers: Set<String> = [
    "speech",
    "whispering",
    "cough",
    "throat_clearing",
    "sneeze",
    "groan",
    "grunt",
    "gasp",
    "sigh",
    "yawn",
    "laughter",
    "singing",
    "crying_sobbing",
    "chatter",
  ]

  private let snoreThreshold: Double
  private let voiceThreshold: Double
  private var hits: [RawHit] = []
  private(set) var analysisError: Error?

  init(snoreThreshold: Double, voiceThreshold: Double) {
    self.snoreThreshold = snoreThreshold
    self.voiceThreshold = voiceThreshold
    super.init()
  }

  func request(_ request: SNRequest, didProduce result: SNResult) {
    guard let classificationResult = result as? SNClassificationResult else {
      return
    }

    let startSec = CMTimeGetSeconds(classificationResult.timeRange.start)
    let durationSec = CMTimeGetSeconds(classificationResult.timeRange.duration)
    guard startSec.isFinite, durationSec.isFinite, durationSec > 0 else {
      return
    }
    let endSec = startSec + durationSec

    // 1. いびき（snoring）を最優先で判定
    let snoreConfidence = classificationResult.classification(forIdentifier: "snoring")?.confidence ?? 0.0
    if snoreConfidence >= snoreThreshold {
      hits.append(
        RawHit(
          category: "snore",
          startSec: max(0.0, startSec),
          endSec: max(0.0, endSec),
          confidence: snoreConfidence,
          rawLabel: "snoring"
        )
      )
      return
    }

    // 2. 声・寝言・咳などの有声音を判定（classifications は確信度降順）
    for item in classificationResult.classifications {
      if item.confidence < voiceThreshold {
        break
      }
      if Self.voiceIdentifiers.contains(item.identifier) {
        hits.append(
          RawHit(
            category: "voice",
            startSec: max(0.0, startSec),
            endSec: max(0.0, endSec),
            confidence: item.confidence,
            rawLabel: item.identifier
          )
        )
        break
      }
    }
  }

  func request(_ request: SNRequest, didFailWithError error: Error) {
    analysisError = error
  }

  func requestDidComplete(_ request: SNRequest) {
    // 完了時の追加処理は不要
  }

  /// 近接する同一カテゴリの検出フレームを1つのイベントに統合する
  func buildMergedResults() -> [[String: Any]] {
    guard !hits.isEmpty else { return [] }

    let sorted = hits.sorted { $0.startSec < $1.startSec }
    let mergeGapSec = 1.5

    var merged: [RawHit] = []
    for hit in sorted {
      if let last = merged.last,
         last.category == hit.category,
         hit.startSec - last.endSec <= mergeGapSec {
        let newEnd = max(last.endSec, hit.endSec)
        let useNewLabel = hit.confidence > last.confidence
        merged[merged.count - 1] = RawHit(
          category: last.category,
          startSec: last.startSec,
          endSec: newEnd,
          confidence: max(last.confidence, hit.confidence),
          rawLabel: useNewLabel ? hit.rawLabel : last.rawLabel
        )
      } else {
        merged.append(hit)
      }
    }

    return merged.map { item in
      [
        "category": item.category,
        "offsetSec": item.startSec,
        "durationSec": max(0.5, item.endSec - item.startSec),
        "confidence": item.confidence,
        "rawLabel": item.rawLabel,
      ]
    }
  }
}
#endif
