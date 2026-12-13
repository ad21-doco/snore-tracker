import { requireOptionalNativeModule } from 'expo-modules-core';

export type ClassifiedSoundCategory = 'snore' | 'voice';

export type ClassifiedSoundSegment = {
  category: ClassifiedSoundCategory;
  offsetSec: number;
  durationSec: number;
  confidence: number;
  rawLabel: string;
};

type SoundClassifierNativeModule = {
  analyzeFile(
    uri: string,
    snoreThreshold?: number,
    voiceThreshold?: number
  ): Promise<ClassifiedSoundSegment[]>;
};

const nativeModule =
  requireOptionalNativeModule<SoundClassifierNativeModule>('SoundClassifier');

/**
 * iOS の SoundAnalysis ネイティブモジュールが利用可能かどうかを返します。
 */
export function isSoundClassifierAvailable(): boolean {
  return nativeModule != null;
}

/**
 * 録音済み音声ファイルを解析し、「いびき (snore)」と「声・有声音 (voice)」の区間を抽出します。
 * ネイティブモジュールが存在しない環境（Web / Android / Expo Go 等）では null を返します。
 */
export async function analyzeAudioFile(
  uri: string,
  options?: { snoreThreshold?: number; voiceThreshold?: number }
): Promise<ClassifiedSoundSegment[] | null> {
  if (!nativeModule) return null;
  return await nativeModule.analyzeFile(
    uri,
    options?.snoreThreshold,
    options?.voiceThreshold
  );
}
