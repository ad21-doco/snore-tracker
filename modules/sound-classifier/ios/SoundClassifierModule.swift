import ExpoModulesCore
#if os(iOS)
import AVFoundation
import CoreMedia
import Foundation
import SoundAnalysis
#endif

public final class SoundClassifierModule: Module {
  public func definition() -> ModuleDefinition {
    Name("SoundClassifier")

    AsyncFunction("analyzeFile") { (uri: String, snoreThreshold: Double?, voiceThreshold: Double?, promise: Promise) in
      #if os(iOS)
      let snoreMin = snoreThreshold ?? 0.30
      let voiceMin = voiceThreshold ?? 0.40

      DispatchQueue.global(qos: .userInitiated).async {
        do {
          let fileURL: URL
          if uri.hasPrefix("file://"), let parsed = URL(string: uri) {
            fileURL = parsed
          } else {
            fileURL = URL(fileURLWithPath: uri)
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
}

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
