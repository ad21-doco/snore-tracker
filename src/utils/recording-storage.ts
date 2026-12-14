import { Directory, File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';

const RECORDINGS_DIR_NAME = 'recordings';

export type RecordingFileRef = {
  audioFileName?: string | null;
  audioUri: string | null;
};

/**
 * パストラバーサルを防ぐため、ディレクトリ区切りや親参照を含まない単純なファイル名かを検証します。
 */
export function isSafeFileName(fileName: string): boolean {
  return (
    fileName.length > 0 &&
    !fileName.includes('/') &&
    !fileName.includes('\\') &&
    !fileName.includes('..')
  );
}

/**
 * 録音ファイルの永続保存先ディレクトリ（Documents/recordings）を取得し、未作成なら作成します。
 */
function ensureRecordingsDirectory(): Directory {
  const recordingsDir = new Directory(Paths.document, RECORDINGS_DIR_NAME);
  if (!recordingsDir.exists) {
    recordingsDir.create({ intermediates: true, idempotent: true });
  }
  return recordingsDir;
}

/**
 * URI から拡張子を安全に抽出します。取得できない場合は 'm4a' を返します。
 */
function extractExtension(uri: string): string {
  const clean = uri.split(/[?#]/)[0] ?? '';
  const match = /\.([a-zA-Z0-9]{1,8})$/.exec(clean);
  return match ? match[1].toLowerCase() : 'm4a';
}

/**
 * 一時領域に生成された録音ファイルを Documents/recordings 配下へ永続化し、
 * 相対ファイル名と現行 URI を返します。
 * Web 環境や移動失敗時は録音を失わないよう元の URI をフォールバック返却します。
 */
export async function persistRecordingFile(
  tempUri: string | null,
  sessionId: string
): Promise<{ audioFileName: string | null; audioUri: string | null }> {
  if (!tempUri) {
    return { audioFileName: null, audioUri: null };
  }
  if (Platform.OS === 'web') {
    return { audioFileName: null, audioUri: tempUri };
  }

  try {
    const source = new File(tempUri);
    if (!source.exists) {
      return { audioFileName: null, audioUri: tempUri };
    }

    const recordingsDir = ensureRecordingsDirectory();
    const ext = extractExtension(tempUri);
    const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '') || `${Date.now()}`;
    const fileName = `snore-${safeId}.${ext}`;
    const dest = new File(recordingsDir, fileName);

    try {
      await source.move(dest, { overwrite: true });
    } catch {
      // 異なるボリューム間等で move に失敗した場合は copy + 元ファイル削除へフォールバック
      await source.copy(dest, { overwrite: true });
      try {
        if (source.exists) {
          source.delete();
        }
      } catch {
        // 元一時ファイルの削除失敗は致命的でないため無視
      }
    }

    return { audioFileName: fileName, audioUri: dest.uri };
  } catch {
    return { audioFileName: null, audioUri: tempUri };
  }
}

/**
 * セッションに紐づく録音ファイルの現行 URI を解決します。
 * 相対ファイル名（audioFileName）があれば現在の Documents パスから動的に組み立てるため、
 * iOS のアプリ更新等でコンテナ UUID が変化しても再生不能になりません。
 */
export function resolveRecordingUri(session: RecordingFileRef): string | null {
  if (Platform.OS === 'web') {
    return session.audioUri;
  }
  if (session.audioFileName && isSafeFileName(session.audioFileName)) {
    try {
      return new File(Paths.document, RECORDINGS_DIR_NAME, session.audioFileName).uri;
    } catch {
      return session.audioUri;
    }
  }
  return session.audioUri;
}

/**
 * 指定された録音 URI の実体ファイルが端末上に存在するかを判定します。
 */
export function recordingFileExists(uri: string | null): boolean {
  if (!uri) return false;
  if (Platform.OS === 'web') return true;
  try {
    return new File(uri).exists;
  } catch {
    return false;
  }
}

/**
 * セッション削除時に、紐づく実体の録音ファイルを端末ストレージから削除します。
 */
export function deleteRecordingFile(session: RecordingFileRef): void {
  if (Platform.OS === 'web') return;

  const candidates = new Set<string>();
  const resolved = resolveRecordingUri(session);
  if (resolved) candidates.add(resolved);
  if (session.audioUri) candidates.add(session.audioUri);

  for (const uri of candidates) {
    try {
      const file = new File(uri);
      if (file.exists) {
        file.delete();
      }
    } catch {
      // 既に削除済み・アクセス不可の場合でもセッション削除処理自体は継続する
    }
  }
}
