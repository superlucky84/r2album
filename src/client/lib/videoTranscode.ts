import {
  THUMB_MAX_BYTES,
  THUMB_MAX_DIMENSION,
  THUMB_WEBP_QUALITY,
  VIDEO_AUDIO_BITRATE_BPS,
  VIDEO_AUDIO_CHANNELS,
  VIDEO_BITRATE_BPS,
  VIDEO_MAX_BYTES,
  VIDEO_MAX_DIMENSION,
  VIDEO_TARGET_FPS,
} from '@/shared/constants';

const VIDEO_FILE_EXTENSIONS = /\.(mp4|mov|m4v|webm|mkv|avi|3gp|3g2)$/i;
const MIN_VALID_TAKEN_AT_MS = Date.UTC(1990, 0, 1);
export const VIDEO_MAX_INPUT_DURATION_SECONDS = 18 * 60; // ~18 min pre-transcode OOM guard

export interface TranscodedVideoResult {
  videoBlob: Blob;
  videoBytes: number;
  thumbBlob: Blob;
  thumbBytes: number;
  width: number;
  height: number;
  durationMs: number;
  takenAt: number | null;
  hasExifDate: boolean;
}

export interface VideoTranscodeOptions {
  onProgress?: (progress: number) => void;
}

export function isVideoFile(file: Pick<File, 'type' | 'name'>): boolean {
  const type = (file.type || '').toLowerCase();
  if (type.startsWith('video/')) return true;
  if (type.startsWith('image/')) return false;
  return VIDEO_FILE_EXTENSIONS.test(file.name || '');
}

function toEvenDimension(value: number): number {
  const rounded = Math.max(2, Math.round(value));
  return rounded % 2 === 0 ? rounded : Math.max(2, rounded - 1);
}

/**
 * Scales dimensions down to fit within `maxDimension` on the long edge (never upscaling)
 * and aligns both width and height to even integers for H.264 (yuv420p) compatibility.
 */
export function computeVideoTargetDimensions(
  sourceWidth: number,
  sourceHeight: number,
  maxDimension: number = VIDEO_MAX_DIMENSION
): { width: number; height: number } {
  const w = Math.max(2, Math.round(sourceWidth));
  const h = Math.max(2, Math.round(sourceHeight));
  const longEdge = Math.max(w, h);
  if (longEdge <= maxDimension) {
    return {
      width: toEvenDimension(w),
      height: toEvenDimension(h),
    };
  }
  const scale = maxDimension / longEdge;
  return {
    width: toEvenDimension(w * scale),
    height: toEvenDimension(h * scale),
  };
}

export function extractVideoCreationTimestamp(
  tags: { creationTime?: Date | null; date?: Date } | null | undefined
): { takenAt: number | null; hasExifDate: boolean } {
  const candidates = [tags?.creationTime, tags?.date];
  for (const candidate of candidates) {
    if (candidate instanceof Date) {
      const ms = candidate.getTime();
      if (Number.isFinite(ms) && ms >= MIN_VALID_TAKEN_AT_MS) {
        return { takenAt: Math.floor(ms), hasExifDate: true };
      }
    }
  }
  return { takenAt: null, hasExifDate: false };
}

async function canvasToBlob(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  mimeType: 'image/webp' | 'image/jpeg',
  quality: number
): Promise<Blob> {
  if ('convertToBlob' in canvas && typeof canvas.convertToBlob === 'function') {
    return canvas.convertToBlob({ type: mimeType, quality });
  }
  const htmlCanvas = canvas as HTMLCanvasElement;
  return new Promise<Blob>((resolve, reject) => {
    htmlCanvas.toBlob(
      (blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error('동영상 썸네일 이미지 생성에 실패했습니다.'));
        }
      },
      mimeType,
      quality
    );
  });
}

/**
 * Encodes a thumbnail canvas to WebP, automatically falling back to JPEG on
 * browsers whose Canvas lacks WebP encoding (e.g. iOS/macOS Safari, which silently returns PNG).
 */
export async function encodeThumbnailCanvas(
  canvas: HTMLCanvasElement | OffscreenCanvas
): Promise<Blob> {
  let quality = THUMB_WEBP_QUALITY;
  let mimeType: 'image/webp' | 'image/jpeg' = 'image/webp';
  let blob = await canvasToBlob(canvas, mimeType, quality);

  if (blob.type !== 'image/webp') {
    mimeType = 'image/jpeg';
    quality = 0.8;
    blob = await canvasToBlob(canvas, mimeType, quality);
  }

  while (blob.size > THUMB_MAX_BYTES && quality > 0.35) {
    quality = Math.max(0.3, quality - 0.15);
    blob = await canvasToBlob(canvas, mimeType, quality);
  }

  if (blob.size > THUMB_MAX_BYTES) {
    throw new Error('동영상 썸네일 용량이 제한(512 KB)을 초과했습니다.');
  }
  if (blob.type !== 'image/webp' && blob.type !== 'image/jpeg') {
    throw new Error('이 브라우저에서 동영상 썸네일(WebP/JPEG)을 생성할 수 없습니다.');
  }
  return blob;
}

function createFallbackBlackThumbCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#111111';
    ctx.fillRect(0, 0, width, height);
  }
  return canvas;
}

/**
 * Browser-side ultra-saving video transcode (DC-16):
 * - Dynamically imports `mediabunny` only when a video is processed
 * - MP4 (H.264 / AVC + AAC, fastStart)
 * - Long edge <= 960px (540p), 24fps, 650 kbps video + 64 kbps mono audio (~5.5 MB/min)
 * - Extracts creation date and 480px WebP thumbnail from first frame
 */
export async function transcodeVideoToMp4(
  file: Blob,
  options: VideoTranscodeOptions = {}
): Promise<TranscodedVideoResult> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined') {
    throw new Error(
      '이 브라우저는 동영상 압축(WebCodecs)을 지원하지 않습니다. 최신 Chrome 또는 Safari를 사용해 주세요.'
    );
  }

  const mb = await import('mediabunny');
  const input = new mb.Input({
    source: new mb.BlobSource(file),
    formats: [mb.MP4, mb.QTFF, mb.WEBM, mb.MATROSKA],
  });

  try {
    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) {
      throw new Error('동영상에서 비디오 트랙을 찾을 수 없습니다.');
    }

    const [tags, durationSec, canEncodeAac] = await Promise.all([
      input.getMetadataTags().catch(() => null),
      input.computeDuration().catch(() => 0),
      mb
        .canEncodeAudio('aac', {
          bitrate: VIDEO_AUDIO_BITRATE_BPS,
          numberOfChannels: VIDEO_AUDIO_CHANNELS,
        })
        .catch(() => false),
    ]);

    if (Number.isFinite(durationSec) && durationSec > VIDEO_MAX_INPUT_DURATION_SECONDS) {
      throw new Error(
        `동영상 길이(${Math.ceil(durationSec / 60)}분)가 브라우저 압축 한도(18분 / 최대 80 MB)를 초과했습니다. 더 짧은 구간으로 나누어 업로드해 주세요.`
      );
    }

    const sourceWidth = videoTrack.displayWidth || videoTrack.codedWidth || VIDEO_MAX_DIMENSION;
    const sourceHeight = videoTrack.displayHeight || videoTrack.codedHeight || 540;
    const targetDims = computeVideoTargetDimensions(sourceWidth, sourceHeight, VIDEO_MAX_DIMENSION);
    const thumbDims = computeVideoTargetDimensions(sourceWidth, sourceHeight, THUMB_MAX_DIMENSION);
    const { takenAt, hasExifDate } = extractVideoCreationTimestamp(tags);

    // 1. Capture thumbnail from first valid frame
    let thumbCanvas: HTMLCanvasElement | OffscreenCanvas | null = null;
    try {
      const sink = new mb.CanvasSink(videoTrack, {
        width: thumbDims.width,
        height: thumbDims.height,
        fit: 'contain',
      });
      const sampleTime = durationSec > 0.3 ? Math.min(0.25, durationSec * 0.1) : 0;
      const wrapped = (await sink.getCanvas(sampleTime)) ?? (await sink.getCanvas(0));
      thumbCanvas = wrapped?.canvas ?? null;
    } catch {
      thumbCanvas = null;
    }

    const thumbBlob = await encodeThumbnailCanvas(
      thumbCanvas ?? createFallbackBlackThumbCanvas(thumbDims.width, thumbDims.height)
    );

    // 2. Transcode to ultra-saving MP4 (540p / 24fps / 650kbps H.264 + 64kbps mono AAC)
    const runConversion = async (audioMode: 'aac' | 'copy' | 'discard') => {
      const target = new mb.BufferTarget();
      const output = new mb.Output({
        format: new mb.Mp4OutputFormat({ fastStart: 'in-memory' }),
        target,
      });

      const audioOptions =
        audioMode === 'aac'
          ? {
              codec: 'aac' as const,
              bitrate: VIDEO_AUDIO_BITRATE_BPS,
              numberOfChannels: VIDEO_AUDIO_CHANNELS,
            }
          : audioMode === 'discard'
            ? { discard: true }
            : {};

      const conversion = await mb.Conversion.init({
        input,
        output,
        tracks: 'primary',
        showWarnings: false,
        video: {
          width: targetDims.width,
          height: targetDims.height,
          fit: 'contain',
          frameRate: VIDEO_TARGET_FPS,
          codec: 'avc',
          bitrate: VIDEO_BITRATE_BPS,
          forceTranscode: true,
          allowTransformationMetadata: false,
        },
        audio: audioOptions,
      });

      if (!conversion.isValid) {
        return null;
      }

      if (options.onProgress) {
        conversion.onProgress = (progress: number) => {
          options.onProgress?.(Math.min(1, Math.max(0, progress)));
        };
      }

      await conversion.execute();
      return target.buffer;
    };

    const tryConversion = async (
      audioMode: 'aac' | 'copy' | 'discard'
    ): Promise<ArrayBuffer | null> => {
      try {
        return await runConversion(audioMode);
      } catch {
        return null;
      }
    };

    const preferredAudioMode = canEncodeAac ? 'aac' : 'copy';
    let mp4Buffer = await tryConversion(preferredAudioMode);
    if (!mp4Buffer && preferredAudioMode === 'aac') {
      mp4Buffer = await tryConversion('copy');
    }
    if (!mp4Buffer) {
      mp4Buffer = await tryConversion('discard');
    }
    if (!mp4Buffer || mp4Buffer.byteLength === 0) {
      throw new Error(
        '동영상 코덱을 이 브라우저에서 변환할 수 없습니다. MP4(H.264) 또는 최신 브라우저로 다시 시도해 주세요.'
      );
    }

    if (mp4Buffer.byteLength > VIDEO_MAX_BYTES) {
      throw new Error(
        `압축 후 동영상 크기(${Math.round(mp4Buffer.byteLength / (1024 * 1024))} MB)가 최대 허용 용량(80 MB)을 초과했습니다. 더 짧은 영상으로 나누어 업로드해 주세요.`
      );
    }

    const videoBlob = new Blob([mp4Buffer], { type: 'video/mp4' });
    const durationMs =
      Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec * 1000) : 0;

    return {
      videoBlob,
      videoBytes: videoBlob.size,
      thumbBlob,
      thumbBytes: thumbBlob.size,
      width: targetDims.width,
      height: targetDims.height,
      durationMs,
      takenAt,
      hasExifDate,
    };
  } finally {
    input.dispose();
  }
}
