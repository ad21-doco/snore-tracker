import { requireOptionalNativeModule } from 'expo-modules-core';

type ProximityScreenNativeModule = {
  setEnabled(enabled: boolean): Promise<boolean>;
};

const nativeModule =
  requireOptionalNativeModule<ProximityScreenNativeModule>('ProximityScreen');

/**
 * iOS の近接センサーによる自動画面消灯を有効・無効化します。
 * ネイティブモジュールが存在しない環境（Web / Android / Expo Go 等）では何もしません。
 */
export async function setProximityScreenEnabled(enabled: boolean): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.setEnabled(enabled);
}
