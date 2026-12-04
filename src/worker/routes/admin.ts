import { Hono } from 'hono';
import type { D1Database } from '@cloudflare/workers-types';
import {
  BULK_DELETE_MAX,
  DISPLAY_MAX_BYTES,
  R2_FREE_TIER_BYTES,
  R2_STORAGE_HARD_CAP_BYTES,
  TAG_MAX_COUNT,
  THUMB_MAX_BYTES,
  VIDEO_MAX_BYTES,
  VIDEO_MAX_DURATION_MS,
} from '../../shared/constants';
import type {
  AdminStatsResponse,
  AdminUsersResponse,
  AlbumSummary,
  AllowedUserRecord,
  ImageItem,
  UserApprovalStatus,
  UserRole,
} from '../../shared/types';
import type { AppEnv } from '../auth/middleware';
import { ApiError } from '../errors';
import {
  isValidImageId,
  isValidJpegBytes,
  isValidMp4Bytes,
  isValidWebpBytes,
  normalizeAlbumName,
  normalizeCaption,
  normalizeEmail,
  normalizeTags,
} from '../validation';
import { buildMediaUrls, fetchTagsByImageIds, normalizeMediaType } from './images';

const D1_IN_CHUNK_SIZE = 50; // Safe margin under Cloudflare D1's 100 bound-parameter limit per query
const D1_PAIR_INSERT_CHUNK_SIZE = 40; // 40 * 2 = 80 bound parameters per multi-row INSERT
const R2_DELETE_CHUNK_SIZE = 500; // Well under Cloudflare R2's 1,000-key batch delete limit
const STAGED_VIDEO_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

async function purgeExpiredStagedVideos(
  db: D1Database,
  bucket: AppEnv['Bindings']['MEDIA_BUCKET']
): Promise<void> {
  const cutoff = Date.now() - STAGED_VIDEO_TTL_MS;
  const { results } = await db
    .prepare('SELECT id, r2_key FROM staged_videos WHERE created_at < ? LIMIT 50')
    .bind(cutoff)
    .all<{ id: string; r2_key: string }>();
  const expired = results ?? [];
  if (expired.length === 0) return;

  await bucket.delete(expired.map((r) => r.r2_key)).catch(() => undefined);
  const ids = expired.map((r) => r.id);
  const placeholders = ids.map(() => '?').join(', ');
  await db
    .prepare(`DELETE FROM staged_videos WHERE id IN (${placeholders})`)
    .bind(...ids)
    .run();
}

async function computeTrackedStorageBytes(
  db: D1Database,
  excludeStagedId?: string
): Promise<number> {
  const [imgRow, stagedRow] = await Promise.all([
    db
      .prepare('SELECT COALESCE(SUM(display_bytes + thumb_bytes), 0) AS total_bytes FROM images')
      .first<{ total_bytes: number }>(),
    excludeStagedId
      ? db
          .prepare(
            'SELECT COALESCE(SUM(bytes), 0) AS staged_bytes FROM staged_videos WHERE id != ?'
          )
          .bind(excludeStagedId)
          .first<{ staged_bytes: number }>()
      : db
          .prepare('SELECT COALESCE(SUM(bytes), 0) AS staged_bytes FROM staged_videos')
          .first<{ staged_bytes: number }>(),
  ]);
  return Number(imgRow?.total_bytes ?? 0) + Number(stagedRow?.staged_bytes ?? 0);
}

function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

async function syncImageTags(db: D1Database, imageId: string, tags: string[]): Promise<void> {
  await db.prepare('DELETE FROM image_tags WHERE image_id = ?').bind(imageId).run();

  for (const tagName of tags) {
    await db.prepare('INSERT OR IGNORE INTO tags (name) VALUES (?)').bind(tagName).run();
    const tagRow = await db
      .prepare('SELECT id FROM tags WHERE name = ?')
      .bind(tagName)
      .first<{ id: number }>();
    if (tagRow) {
      await db
        .prepare('INSERT OR IGNORE INTO image_tags (image_id, tag_id) VALUES (?, ?)')
        .bind(imageId, tagRow.id)
        .run();
    }
  }
}

async function loadImageItemById(db: D1Database, id: string): Promise<ImageItem | null> {
  const row = await db
    .prepare(
      `SELECT i.id, i.media_type, i.duration_ms, i.album_id, a.name AS album_name, i.caption,
              i.taken_at, i.has_exif_date, i.uploaded_at, i.width, i.height,
              i.display_bytes, i.thumb_bytes
       FROM images i
       LEFT JOIN albums a ON a.id = i.album_id
       WHERE i.id = ?`
    )
    .bind(id)
    .first<{
      id: string;
      media_type?: string | null;
      duration_ms?: number | null;
      album_id: string | null;
      album_name: string | null;
      caption: string;
      taken_at: number;
      has_exif_date: number;
      uploaded_at: number;
      width: number;
      height: number;
      display_bytes?: number | null;
      thumb_bytes?: number | null;
    }>();

  if (!row) return null;
  const tagsMap = await fetchTagsByImageIds(db, [row.id]);
  const mediaType = normalizeMediaType(row.media_type);
  const urls = buildMediaUrls(row.id, mediaType);

  return {
    id: row.id,
    mediaType,
    durationMs: Number(row.duration_ms ?? 0),
    albumId: row.album_id ?? null,
    albumName: row.album_name ?? null,
    caption: row.caption ?? '',
    tags: tagsMap.get(row.id) ?? [],
    takenAt: Number(row.taken_at),
    hasExifDate: Number(row.has_exif_date) === 1,
    uploadedAt: Number(row.uploaded_at),
    width: Number(row.width),
    height: Number(row.height),
    sizeBytes: Number(row.display_bytes ?? 0) + Number(row.thumb_bytes ?? 0),
    thumbUrl: urls.thumbUrl,
    displayUrl: urls.displayUrl,
  };
}

function isFileLike(val: unknown): val is File {
  return (
    typeof val === 'object' &&
    val !== null &&
    typeof (val as Blob).arrayBuffer === 'function' &&
    typeof (val as Blob).size === 'number'
  );
}

function resolveStorageHardCapBytes(raw: string | undefined): number {
  if (!raw) return R2_STORAGE_HARD_CAP_BYTES;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return R2_STORAGE_HARD_CAP_BYTES;
  return Math.floor(parsed);
}

function formatStorageCapMessage(capBytes: number): string {
  const gib = capBytes / (1024 * 1024 * 1024);
  const label =
    gib >= 1
      ? `${gib.toFixed(gib >= 10 ? 0 : 1)} GB`
      : `${Math.round(capBytes / (1024 * 1024))} MB`;
  return `R2 설정 용량 상한(${label})에 도달해 업로드를 차단했습니다. 기존 미디어를 정리한 뒤 다시 시도해 주세요.`;
}

export function createAdminRoutes() {
  const admin = new Hono<AppEnv>();

  // --- Stats ---
  admin.get('/api/admin/stats', async (c) => {
    const db = c.env.DB;
    const storageCapBytes = resolveStorageHardCapBytes(c.env.MAX_STORAGE_BYTES);
    const [imgStats, pendingRow] = await Promise.all([
      db
        .prepare(
          `SELECT COUNT(*) AS total_images,
                  SUM(CASE WHEN media_type = 'image' THEN 1 ELSE 0 END) AS total_photos,
                  SUM(CASE WHEN media_type = 'video' THEN 1 ELSE 0 END) AS total_videos,
                  COALESCE(SUM(display_bytes), 0) AS total_display_bytes,
                  COALESCE(SUM(thumb_bytes), 0) AS total_thumb_bytes
           FROM images`
        )
        .first<{
          total_images: number;
          total_photos: number | null;
          total_videos: number | null;
          total_display_bytes: number;
          total_thumb_bytes: number;
        }>(),
      db
        .prepare("SELECT COUNT(*) AS count FROM allowed_users WHERE status = 'pending'")
        .first<{ count: number }>(),
    ]);

    const totalDisplayBytes = Number(imgStats?.total_display_bytes ?? 0);
    const totalThumbBytes = Number(imgStats?.total_thumb_bytes ?? 0);
    const totalBytes = totalDisplayBytes + totalThumbBytes;

    const gaugeLimitBytes = Math.max(storageCapBytes, R2_FREE_TIER_BYTES);

    const body: AdminStatsResponse = {
      totalImages: Number(imgStats?.total_images ?? 0),
      totalPhotos: Number(imgStats?.total_photos ?? 0),
      totalVideos: Number(imgStats?.total_videos ?? 0),
      totalDisplayBytes,
      totalThumbBytes,
      totalBytes,
      freeTierBytes: R2_FREE_TIER_BYTES,
      storageCapBytes,
      usageRatio: totalBytes / gaugeLimitBytes,
      pendingUsers: Number(pendingRow?.count ?? 0),
    };
    return c.json(body);
  });

  // --- Image Upload (Worker R2 Native Binding, DC-5) ---
  admin.post('/api/admin/images', async (c) => {
    let formData: FormData;
    try {
      formData = await c.req.formData();
    } catch {
      throw new ApiError(400, 'INVALID_MULTIPART', 'Expected multipart/form-data request');
    }

    const displayEntry = formData.get('display');
    const thumbEntry = formData.get('thumb');
    const rawMetadata = formData.get('metadata');

    if (!isFileLike(displayEntry) || !isFileLike(thumbEntry)) {
      throw new ApiError(400, 'MISSING_MEDIA', 'Both display and thumb WebP files are required');
    }

    if (displayEntry.size === 0 || thumbEntry.size === 0) {
      throw new ApiError(400, 'EMPTY_FILE', 'Uploaded image files cannot be empty');
    }
    if (displayEntry.size > DISPLAY_MAX_BYTES) {
      throw new ApiError(
        413,
        'DISPLAY_TOO_LARGE',
        `Display image exceeds maximum size (${DISPLAY_MAX_BYTES} bytes)`
      );
    }
    if (thumbEntry.size > THUMB_MAX_BYTES) {
      throw new ApiError(
        413,
        'THUMB_TOO_LARGE',
        `Thumbnail image exceeds maximum size (${THUMB_MAX_BYTES} bytes)`
      );
    }

    let meta: Record<string, unknown>;
    try {
      meta =
        typeof rawMetadata === 'string' && rawMetadata.trim()
          ? (JSON.parse(rawMetadata) as Record<string, unknown>)
          : {};
    } catch {
      throw new ApiError(400, 'INVALID_METADATA', 'metadata must be valid JSON');
    }

    const displayBytes = new Uint8Array(await displayEntry.arrayBuffer());
    const thumbBytes = new Uint8Array(await thumbEntry.arrayBuffer());

    if (!isValidWebpBytes(displayBytes) || !isValidWebpBytes(thumbBytes)) {
      throw new ApiError(400, 'INVALID_WEBP', 'Uploaded files must be valid WebP images');
    }

    const originalFilename =
      typeof meta.originalFilename === 'string' && meta.originalFilename.trim()
        ? meta.originalFilename.trim().slice(0, 255)
        : 'photo.webp';

    const width = Number(meta.width);
    const height = Number(meta.height);
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
      throw new ApiError(400, 'INVALID_DIMENSIONS', 'Positive integer width and height required');
    }

    const uploadedAt = Date.now();
    const hasExifDate = meta.hasExifDate === true;
    const rawTakenAt = Number(meta.takenAt);
    const takenAt =
      hasExifDate && Number.isFinite(rawTakenAt) && rawTakenAt > 0
        ? Math.floor(rawTakenAt)
        : uploadedAt;

    const caption = normalizeCaption(meta.caption);
    const tags = normalizeTags(meta.tags);
    const albumId =
      typeof meta.albumId === 'string' && meta.albumId.trim() ? meta.albumId.trim() : null;

    const db = c.env.DB;
    await purgeExpiredStagedVideos(db, c.env.MEDIA_BUCKET);
    const storageCapBytes = resolveStorageHardCapBytes(c.env.MAX_STORAGE_BYTES);
    const currentTotalBytes = await computeTrackedStorageBytes(db);
    const incomingBytes = displayBytes.byteLength + thumbBytes.byteLength;

    if (currentTotalBytes + incomingBytes > storageCapBytes) {
      throw new ApiError(507, 'STORAGE_LIMIT_EXCEEDED', formatStorageCapMessage(storageCapBytes));
    }

    if (albumId) {
      const albumExists = await db
        .prepare('SELECT id FROM albums WHERE id = ?')
        .bind(albumId)
        .first<{ id: string }>();
      if (!albumExists) {
        throw new ApiError(400, 'ALBUM_NOT_FOUND', 'Specified album does not exist');
      }
    }

    const id = crypto.randomUUID();
    const displayKey = `display/${id}.webp`;
    const thumbKey = `thumb/${id}.webp`;
    const uploaderEmail = c.get('user').email;

    // 1. Write both WebP variants to Private R2
    await Promise.all([
      c.env.MEDIA_BUCKET.put(displayKey, displayBytes, {
        httpMetadata: { contentType: 'image/webp' },
      }),
      c.env.MEDIA_BUCKET.put(thumbKey, thumbBytes, {
        httpMetadata: { contentType: 'image/webp' },
      }),
    ]);

    // 2. Write metadata to D1 with R2 rollback if D1 fails
    try {
      await db
        .prepare(
          `INSERT INTO images (
             id, album_id, caption, original_filename, taken_at, has_exif_date,
             uploaded_at, uploaded_by, width, height,
             display_key, thumb_key, display_bytes, thumb_bytes
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          id,
          albumId,
          caption,
          originalFilename,
          takenAt,
          hasExifDate ? 1 : 0,
          uploadedAt,
          uploaderEmail,
          width,
          height,
          displayKey,
          thumbKey,
          displayBytes.byteLength,
          thumbBytes.byteLength
        )
        .run();

      if (tags.length > 0) {
        await syncImageTags(db, id, tags);
      }
    } catch (err) {
      try {
        await db.prepare('DELETE FROM image_tags WHERE image_id = ?').bind(id).run();
        await db.prepare('DELETE FROM images WHERE id = ?').bind(id).run();
      } catch (dbCleanupErr) {
        console.error('[r2album] D1 rollback delete failed:', dbCleanupErr);
      }
      try {
        await c.env.MEDIA_BUCKET.delete([displayKey, thumbKey]);
      } catch (cleanupErr) {
        console.error('[r2album] R2 rollback delete failed:', cleanupErr);
      }
      throw err;
    }

    const created = await loadImageItemById(db, id);
    return c.json(created, 201);
  });

  // --- Video Upload Step 1: Streaming raw MP4 to Private R2 (DC-17) ---
  admin.put('/api/admin/videos/upload/:id', async (c) => {
    const id = c.req.param('id');
    if (!isValidImageId(id)) {
      throw new ApiError(400, 'INVALID_IMAGE_ID', 'Invalid video ID');
    }

    const rawLength = (c.req.header('Content-Length') ?? c.req.header('X-Content-Length'))?.trim();
    if (!rawLength || !/^\d+$/.test(rawLength)) {
      throw new ApiError(
        400,
        'INVALID_CONTENT_LENGTH',
        'Valid positive Content-Length is required'
      );
    }
    const contentLength = Number.parseInt(rawLength, 10);
    if (!Number.isSafeInteger(contentLength) || contentLength <= 0) {
      throw new ApiError(
        400,
        'INVALID_CONTENT_LENGTH',
        'Valid positive Content-Length is required'
      );
    }
    if (contentLength > VIDEO_MAX_BYTES) {
      throw new ApiError(
        413,
        'VIDEO_TOO_LARGE',
        `Video exceeds maximum size (${VIDEO_MAX_BYTES} bytes)`
      );
    }

    const db = c.env.DB;
    await purgeExpiredStagedVideos(db, c.env.MEDIA_BUCKET);

    const existingRow = await db
      .prepare('SELECT id FROM images WHERE id = ?')
      .bind(id)
      .first<{ id: string }>();
    if (existingRow) {
      throw new ApiError(409, 'VIDEO_ID_CONFLICT', 'A media item with this ID already exists');
    }

    const storageCapBytes = resolveStorageHardCapBytes(c.env.MAX_STORAGE_BYTES);
    const currentTotalBytes = await computeTrackedStorageBytes(db, id);
    if (currentTotalBytes + contentLength > storageCapBytes) {
      throw new ApiError(507, 'STORAGE_LIMIT_EXCEEDED', formatStorageCapMessage(storageCapBytes));
    }

    const bodyStream = c.req.raw.body;
    if (!bodyStream) {
      throw new ApiError(400, 'EMPTY_FILE', 'Video request body cannot be empty');
    }

    // Peek the first >= 12 bytes without buffering the entire video in Worker memory
    const reader = bodyStream.getReader();
    const initialChunks: Uint8Array[] = [];
    let initialLength = 0;

    try {
      while (initialLength < 12) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          initialChunks.push(value);
          initialLength += value.byteLength;
        }
      }
    } catch (err) {
      await reader.cancel().catch(() => undefined);
      throw err;
    }

    if (initialLength < 12) {
      await reader.cancel().catch(() => undefined);
      throw new ApiError(400, 'INVALID_MP4', 'Uploaded video must be a valid MP4 file');
    }

    const headerProbe = new Uint8Array(Math.min(initialLength, 32));
    let probeOffset = 0;
    for (const chunk of initialChunks) {
      const take = Math.min(chunk.byteLength, headerProbe.byteLength - probeOffset);
      headerProbe.set(chunk.subarray(0, take), probeOffset);
      probeOffset += take;
      if (probeOffset >= headerProbe.byteLength) break;
    }

    if (!isValidMp4Bytes(headerProbe)) {
      await reader.cancel().catch(() => undefined);
      throw new ApiError(400, 'INVALID_MP4', 'Uploaded video must be a valid MP4 file');
    }

    const videoKey = `video/${id}.mp4`;
    const FixedLengthStreamCtor = (
      globalThis as unknown as {
        FixedLengthStream?: new (expectedLength: number) => {
          readable: ReadableStream<Uint8Array>;
          writable: WritableStream<Uint8Array>;
        };
      }
    ).FixedLengthStream;

    let actualBytes = 0;
    if (typeof FixedLengthStreamCtor === 'function') {
      const fixed = new FixedLengthStreamCtor(contentLength);
      const writer = fixed.writable.getWriter();
      const putPromise = c.env.MEDIA_BUCKET.put(
        videoKey,
        fixed.readable as unknown as Parameters<typeof c.env.MEDIA_BUCKET.put>[1],
        { httpMetadata: { contentType: 'video/mp4' } }
      );
      void putPromise.catch(() => undefined);

      try {
        for (const chunk of initialChunks) {
          actualBytes += chunk.byteLength;
          if (actualBytes > contentLength) {
            throw new ApiError(
              400,
              'CONTENT_LENGTH_MISMATCH',
              'Video stream exceeds Content-Length'
            );
          }
          await writer.write(chunk);
        }

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            actualBytes += value.byteLength;
            if (actualBytes > contentLength) {
              throw new ApiError(
                400,
                'CONTENT_LENGTH_MISMATCH',
                'Video stream exceeds Content-Length'
              );
            }
            await writer.write(value);
          }
        }

        if (actualBytes !== contentLength) {
          throw new ApiError(
            400,
            'CONTENT_LENGTH_MISMATCH',
            'Video stream size does not match Content-Length'
          );
        }

        await writer.close();
        await putPromise;
      } catch (err) {
        await writer.abort(err).catch(() => undefined);
        await putPromise.catch(() => undefined);
        await reader.cancel().catch(() => undefined);
        await c.env.MEDIA_BUCKET.delete(videoKey).catch(() => undefined);
        throw err;
      }
    } else {
      let overflowError: ApiError | null = null;
      const combinedStream = new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            for (const chunk of initialChunks) {
              actualBytes += chunk.byteLength;
              if (actualBytes > VIDEO_MAX_BYTES) {
                overflowError = new ApiError(
                  413,
                  'VIDEO_TOO_LARGE',
                  `Video exceeds maximum size (${VIDEO_MAX_BYTES} bytes)`
                );
                controller.error(overflowError);
                return;
              }
              if (actualBytes > contentLength) {
                overflowError = new ApiError(
                  400,
                  'CONTENT_LENGTH_MISMATCH',
                  'Video stream exceeds Content-Length'
                );
                controller.error(overflowError);
                return;
              }
              controller.enqueue(chunk);
            }
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                actualBytes += value.byteLength;
                if (actualBytes > VIDEO_MAX_BYTES) {
                  overflowError = new ApiError(
                    413,
                    'VIDEO_TOO_LARGE',
                    `Video exceeds maximum size (${VIDEO_MAX_BYTES} bytes)`
                  );
                  controller.error(overflowError);
                  return;
                }
                if (actualBytes > contentLength) {
                  overflowError = new ApiError(
                    400,
                    'CONTENT_LENGTH_MISMATCH',
                    'Video stream exceeds Content-Length'
                  );
                  controller.error(overflowError);
                  return;
                }
                controller.enqueue(value);
              }
            }
            controller.close();
          } catch (err) {
            controller.error(err);
          }
        },
        cancel() {
          return reader.cancel();
        },
      });

      try {
        await c.env.MEDIA_BUCKET.put(
          videoKey,
          combinedStream as unknown as Parameters<typeof c.env.MEDIA_BUCKET.put>[1],
          { httpMetadata: { contentType: 'video/mp4' } }
        );
      } catch (err) {
        await reader.cancel().catch(() => undefined);
        await c.env.MEDIA_BUCKET.delete(videoKey).catch(() => undefined);
        throw overflowError ?? err;
      }

      if (actualBytes !== contentLength) {
        await c.env.MEDIA_BUCKET.delete(videoKey).catch(() => undefined);
        throw new ApiError(
          400,
          'CONTENT_LENGTH_MISMATCH',
          'Video stream size does not match Content-Length'
        );
      }
    }

    try {
      await db
        .prepare(
          'INSERT OR REPLACE INTO staged_videos (id, r2_key, bytes, created_at) VALUES (?, ?, ?, ?)'
        )
        .bind(id, videoKey, actualBytes, Date.now())
        .run();
    } catch (err) {
      await c.env.MEDIA_BUCKET.delete(videoKey).catch(() => undefined);
      throw err;
    }

    return c.json({ ok: true, id, videoKey, bytes: actualBytes });
  });

  // --- Video Upload Step 2: Commit thumbnail + D1 metadata (DC-17) ---
  admin.post('/api/admin/videos/complete', async (c) => {
    let formData: FormData;
    try {
      formData = await c.req.formData();
    } catch {
      throw new ApiError(400, 'INVALID_MULTIPART', 'Expected multipart/form-data request');
    }

    const thumbEntry = formData.get('thumb');
    const rawMetadata = formData.get('metadata');

    if (!isFileLike(thumbEntry)) {
      throw new ApiError(400, 'MISSING_THUMB', 'Thumbnail WebP file is required');
    }
    if (thumbEntry.size === 0) {
      throw new ApiError(400, 'EMPTY_FILE', 'Thumbnail file cannot be empty');
    }
    if (thumbEntry.size > THUMB_MAX_BYTES) {
      throw new ApiError(
        413,
        'THUMB_TOO_LARGE',
        `Thumbnail image exceeds maximum size (${THUMB_MAX_BYTES} bytes)`
      );
    }

    let meta: Record<string, unknown>;
    try {
      meta =
        typeof rawMetadata === 'string' && rawMetadata.trim()
          ? (JSON.parse(rawMetadata) as Record<string, unknown>)
          : {};
    } catch {
      throw new ApiError(400, 'INVALID_METADATA', 'metadata must be valid JSON');
    }

    const id = typeof meta.id === 'string' ? meta.id.trim() : '';
    if (!isValidImageId(id)) {
      throw new ApiError(400, 'INVALID_IMAGE_ID', 'Valid video ID is required');
    }

    const thumbBytes = new Uint8Array(await thumbEntry.arrayBuffer());
    const thumbIsWebp = isValidWebpBytes(thumbBytes);
    const thumbIsJpeg = !thumbIsWebp && isValidJpegBytes(thumbBytes);
    if (!thumbIsWebp && !thumbIsJpeg) {
      throw new ApiError(400, 'INVALID_THUMB', 'Thumbnail must be a valid WebP or JPEG image');
    }
    const thumbContentType = thumbIsWebp ? 'image/webp' : 'image/jpeg';

    const originalFilename =
      typeof meta.originalFilename === 'string' && meta.originalFilename.trim()
        ? meta.originalFilename.trim().slice(0, 255)
        : 'video.mp4';

    const width = Number(meta.width);
    const height = Number(meta.height);
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
      throw new ApiError(400, 'INVALID_DIMENSIONS', 'Positive integer width and height required');
    }

    const rawDurationMs = Number(meta.durationMs ?? 0);
    if (
      !Number.isFinite(rawDurationMs) ||
      rawDurationMs < 0 ||
      rawDurationMs > VIDEO_MAX_DURATION_MS
    ) {
      throw new ApiError(400, 'INVALID_DURATION', 'durationMs must be a valid non-negative number');
    }
    const durationMs = Math.round(rawDurationMs);

    const uploadedAt = Date.now();
    const hasExifDate = meta.hasExifDate === true;
    const rawTakenAt = Number(meta.takenAt);
    const takenAt =
      hasExifDate && Number.isFinite(rawTakenAt) && rawTakenAt > 0
        ? Math.floor(rawTakenAt)
        : uploadedAt;

    const caption = normalizeCaption(meta.caption);
    const tags = normalizeTags(meta.tags);
    const albumId =
      typeof meta.albumId === 'string' && meta.albumId.trim() ? meta.albumId.trim() : null;

    const db = c.env.DB;
    const existingRow = await db
      .prepare('SELECT id FROM images WHERE id = ?')
      .bind(id)
      .first<{ id: string }>();
    if (existingRow) {
      throw new ApiError(409, 'VIDEO_ID_CONFLICT', 'A media item with this ID already exists');
    }

    const videoKey = `video/${id}.mp4`;
    const thumbKey = `thumb/${id}.webp`;
    const cleanupStaged = async () => {
      await c.env.MEDIA_BUCKET.delete(videoKey).catch(() => undefined);
      await db
        .prepare('DELETE FROM staged_videos WHERE id = ?')
        .bind(id)
        .run()
        .catch(() => undefined);
    };

    const stagedVideo = await c.env.MEDIA_BUCKET.head(videoKey);
    if (!stagedVideo) {
      await db
        .prepare('DELETE FROM staged_videos WHERE id = ?')
        .bind(id)
        .run()
        .catch(() => undefined);
      throw new ApiError(404, 'STAGED_VIDEO_NOT_FOUND', 'Staged video object not found in R2');
    }
    if (stagedVideo.size === 0 || stagedVideo.size > VIDEO_MAX_BYTES) {
      await cleanupStaged();
      throw new ApiError(
        stagedVideo.size === 0 ? 400 : 413,
        stagedVideo.size === 0 ? 'EMPTY_FILE' : 'VIDEO_TOO_LARGE',
        'Staged video size is invalid'
      );
    }

    const storageCapBytes = resolveStorageHardCapBytes(c.env.MAX_STORAGE_BYTES);
    const currentTotalBytes = await computeTrackedStorageBytes(db, id);
    const incomingBytes = stagedVideo.size + thumbBytes.byteLength;

    if (currentTotalBytes + incomingBytes > storageCapBytes) {
      await cleanupStaged();
      throw new ApiError(507, 'STORAGE_LIMIT_EXCEEDED', formatStorageCapMessage(storageCapBytes));
    }

    if (albumId) {
      const albumExists = await db
        .prepare('SELECT id FROM albums WHERE id = ?')
        .bind(albumId)
        .first<{ id: string }>();
      if (!albumExists) {
        await cleanupStaged();
        throw new ApiError(400, 'ALBUM_NOT_FOUND', 'Specified album does not exist');
      }
    }

    const uploaderEmail = c.get('user').email;
    try {
      await c.env.MEDIA_BUCKET.put(thumbKey, thumbBytes, {
        httpMetadata: { contentType: thumbContentType },
      });

      await db
        .prepare(
          `INSERT INTO images (
             id, album_id, caption, original_filename, taken_at, has_exif_date,
             uploaded_at, uploaded_by, width, height,
             display_key, thumb_key, display_bytes, thumb_bytes,
             media_type, duration_ms, mime_type
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'video', ?, 'video/mp4')`
        )
        .bind(
          id,
          albumId,
          caption,
          originalFilename,
          takenAt,
          hasExifDate ? 1 : 0,
          uploadedAt,
          uploaderEmail,
          width,
          height,
          videoKey,
          thumbKey,
          stagedVideo.size,
          thumbBytes.byteLength,
          durationMs
        )
        .run();

      if (tags.length > 0) {
        await syncImageTags(db, id, tags);
      }

      await db.prepare('DELETE FROM staged_videos WHERE id = ?').bind(id).run();
    } catch (err) {
      try {
        await db.prepare('DELETE FROM image_tags WHERE image_id = ?').bind(id).run();
        await db.prepare('DELETE FROM images WHERE id = ?').bind(id).run();
        await db.prepare('DELETE FROM staged_videos WHERE id = ?').bind(id).run();
      } catch (dbCleanupErr) {
        console.error('[r2album] D1 video rollback delete failed:', dbCleanupErr);
      }
      try {
        await c.env.MEDIA_BUCKET.delete([videoKey, thumbKey]);
      } catch (cleanupErr) {
        console.error('[r2album] R2 video rollback delete failed:', cleanupErr);
      }
      throw err;
    }

    const created = await loadImageItemById(db, id);
    return c.json(created, 201);
  });

  // --- Video Upload Cleanup: Abort uncommitted staged video ---
  admin.delete('/api/admin/videos/upload/:id', async (c) => {
    const id = c.req.param('id');
    if (!isValidImageId(id)) {
      throw new ApiError(400, 'INVALID_IMAGE_ID', 'Invalid video ID');
    }

    const db = c.env.DB;
    const existing = await db
      .prepare('SELECT id FROM images WHERE id = ?')
      .bind(id)
      .first<{ id: string }>();
    if (existing) {
      throw new ApiError(
        409,
        'VIDEO_ALREADY_COMMITTED',
        'Cannot cancel an already committed video; use DELETE /api/admin/images/:id'
      );
    }

    await c.env.MEDIA_BUCKET.delete(`video/${id}.mp4`);
    await db.prepare('DELETE FROM staged_videos WHERE id = ?').bind(id).run();
    return c.json({ ok: true, id });
  });

  // --- Image Update ---
  admin.patch('/api/admin/images/:id', async (c) => {
    const id = c.req.param('id');
    if (!isValidImageId(id)) {
      throw new ApiError(400, 'INVALID_IMAGE_ID', 'Invalid image ID');
    }

    const db = c.env.DB;
    const existing = await db
      .prepare('SELECT id, album_id, caption, taken_at, has_exif_date FROM images WHERE id = ?')
      .bind(id)
      .first<{
        id: string;
        album_id: string | null;
        caption: string;
        taken_at: number;
        has_exif_date: number;
      }>();

    if (!existing) {
      throw new ApiError(404, 'IMAGE_NOT_FOUND', 'Image not found');
    }

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      throw new ApiError(400, 'INVALID_BODY', 'JSON body is required');
    }

    const nextCaption = 'caption' in body ? normalizeCaption(body.caption) : existing.caption;

    let nextAlbumId: string | null = existing.album_id;
    if ('albumId' in body) {
      if (body.albumId === null || body.albumId === '') {
        nextAlbumId = null;
      } else if (typeof body.albumId === 'string') {
        const found = await db
          .prepare('SELECT id FROM albums WHERE id = ?')
          .bind(body.albumId.trim())
          .first<{ id: string }>();
        if (!found) {
          throw new ApiError(400, 'ALBUM_NOT_FOUND', 'Specified album does not exist');
        }
        nextAlbumId = found.id;
      } else {
        throw new ApiError(400, 'INVALID_ALBUM_ID', 'albumId must be a string or null');
      }
    }

    let nextTakenAt = Number(existing.taken_at);
    let nextHasExifDate = Number(existing.has_exif_date);
    if ('takenAt' in body) {
      const parsed = Number(body.takenAt);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new ApiError(400, 'INVALID_TAKEN_AT', 'takenAt must be a positive timestamp');
      }
      nextTakenAt = Math.floor(parsed);
      nextHasExifDate = 1;
    }

    await db
      .prepare(
        'UPDATE images SET album_id = ?, caption = ?, taken_at = ?, has_exif_date = ? WHERE id = ?'
      )
      .bind(nextAlbumId, nextCaption, nextTakenAt, nextHasExifDate, id)
      .run();

    if ('tags' in body) {
      const tags = normalizeTags(body.tags);
      await syncImageTags(db, id, tags);
    }

    const updated = await loadImageItemById(db, id);
    return c.json(updated);
  });

  // --- Image Single Delete ---
  admin.delete('/api/admin/images/:id', async (c) => {
    const id = c.req.param('id');
    if (!isValidImageId(id)) {
      throw new ApiError(400, 'INVALID_IMAGE_ID', 'Invalid image ID');
    }

    const db = c.env.DB;
    const row = await db
      .prepare('SELECT display_key, thumb_key FROM images WHERE id = ?')
      .bind(id)
      .first<{ display_key: string; thumb_key: string }>();

    if (!row) {
      throw new ApiError(404, 'IMAGE_NOT_FOUND', 'Image not found');
    }

    await db.prepare('DELETE FROM image_tags WHERE image_id = ?').bind(id).run();
    await db.prepare('DELETE FROM images WHERE id = ?').bind(id).run();
    await c.env.MEDIA_BUCKET.delete([row.display_key, row.thumb_key]);

    return c.json({ ok: true, deletedId: id });
  });

  // --- Image Bulk Delete ---
  admin.post('/api/admin/images/bulk-delete', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { ids?: unknown } | null;
    if (!body || !Array.isArray(body.ids) || body.ids.length === 0) {
      throw new ApiError(400, 'INVALID_IDS', 'ids must be a non-empty array');
    }
    if (body.ids.length > BULK_DELETE_MAX) {
      throw new ApiError(
        400,
        'TOO_MANY_IDS',
        `At most ${BULK_DELETE_MAX} images can be deleted per request`
      );
    }

    const uniqueIds = Array.from(
      new Set(
        body.ids.map((raw) => {
          if (typeof raw !== 'string' || !isValidImageId(raw)) {
            throw new ApiError(400, 'INVALID_IMAGE_ID', 'Invalid image ID in list');
          }
          return raw;
        })
      )
    );

    const db = c.env.DB;
    const found: Array<{ id: string; display_key: string; thumb_key: string }> = [];
    for (const idChunk of chunkArray(uniqueIds, D1_IN_CHUNK_SIZE)) {
      const placeholders = idChunk.map(() => '?').join(', ');
      const { results } = await db
        .prepare(`SELECT id, display_key, thumb_key FROM images WHERE id IN (${placeholders})`)
        .bind(...idChunk)
        .all<{ id: string; display_key: string; thumb_key: string }>();
      if (results) {
        found.push(...results);
      }
    }

    if (found.length === 0) {
      return c.json({ ok: true, deletedIds: [] });
    }

    const foundIds = found.map((r) => r.id);
    for (const idChunk of chunkArray(foundIds, D1_IN_CHUNK_SIZE)) {
      const foundPlaceholders = idChunk.map(() => '?').join(', ');
      await db
        .prepare(`DELETE FROM image_tags WHERE image_id IN (${foundPlaceholders})`)
        .bind(...idChunk)
        .run();
      await db
        .prepare(`DELETE FROM images WHERE id IN (${foundPlaceholders})`)
        .bind(...idChunk)
        .run();
    }

    const r2Keys = found.flatMap((r) => [r.display_key, r.thumb_key]);
    for (const keyChunk of chunkArray(r2Keys, R2_DELETE_CHUNK_SIZE)) {
      await c.env.MEDIA_BUCKET.delete(keyChunk);
    }

    return c.json({ ok: true, deletedIds: foundIds });
  });

  // --- Image Bulk Update (Move Album / Add or Remove Tags) ---
  admin.post('/api/admin/images/bulk-update', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || !Array.isArray(body.ids) || body.ids.length === 0) {
      throw new ApiError(400, 'INVALID_IDS', 'ids must be a non-empty array');
    }
    if (body.ids.length > BULK_DELETE_MAX) {
      throw new ApiError(
        400,
        'TOO_MANY_IDS',
        `At most ${BULK_DELETE_MAX} images can be updated per request`
      );
    }

    const uniqueIds = Array.from(
      new Set(
        body.ids.map((raw) => {
          if (typeof raw !== 'string' || !isValidImageId(raw)) {
            throw new ApiError(400, 'INVALID_IMAGE_ID', 'Invalid image ID in list');
          }
          return raw;
        })
      )
    );

    const hasAlbumChange = 'albumId' in body && body.albumId !== undefined;
    const hasTakenAtChange = 'takenAt' in body && body.takenAt !== undefined;
    const addTags = 'addTags' in body ? normalizeTags(body.addTags) : [];
    const removeTags = 'removeTags' in body ? normalizeTags(body.removeTags) : [];

    if (!hasAlbumChange && !hasTakenAtChange && addTags.length === 0 && removeTags.length === 0) {
      throw new ApiError(
        400,
        'NO_BULK_ACTION',
        'At least one of albumId, takenAt, addTags, or removeTags must be provided'
      );
    }

    let nextTakenAt: number | null = null;
    if (hasTakenAtChange) {
      const parsed = Number(body.takenAt);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new ApiError(400, 'INVALID_TAKEN_AT', 'takenAt must be a positive timestamp');
      }
      nextTakenAt = Math.floor(parsed);
    }

    const db = c.env.DB;
    let nextAlbumId: string | null = null;
    if (hasAlbumChange) {
      if (body.albumId === null || body.albumId === '') {
        nextAlbumId = null;
      } else if (typeof body.albumId === 'string') {
        const trimmed = body.albumId.trim();
        const foundAlbum = await db
          .prepare('SELECT id FROM albums WHERE id = ?')
          .bind(trimmed)
          .first<{ id: string }>();
        if (!foundAlbum) {
          throw new ApiError(400, 'ALBUM_NOT_FOUND', 'Specified album does not exist');
        }
        nextAlbumId = foundAlbum.id;
      } else {
        throw new ApiError(400, 'INVALID_ALBUM_ID', 'albumId must be a string or null');
      }
    }

    const foundIds: string[] = [];
    for (const idChunk of chunkArray(uniqueIds, D1_IN_CHUNK_SIZE)) {
      const placeholders = idChunk.map(() => '?').join(', ');
      const { results } = await db
        .prepare(`SELECT id FROM images WHERE id IN (${placeholders})`)
        .bind(...idChunk)
        .all<{ id: string }>();
      if (results) {
        for (const r of results) foundIds.push(r.id);
      }
    }

    if (foundIds.length === 0) {
      return c.json({ ok: true, updatedIds: [], updatedCount: 0 });
    }

    // Validate per-image tag count ceiling before writing when adding tags
    if (addTags.length > 0) {
      const existingTagsMap = await fetchTagsByImageIds(db, foundIds);
      const removeSet = new Set(removeTags);
      for (const imageId of foundIds) {
        const merged = new Set(
          (existingTagsMap.get(imageId) ?? []).filter((t) => !removeSet.has(t))
        );
        for (const t of addTags) {
          merged.add(t);
        }
        if (merged.size > TAG_MAX_COUNT) {
          throw new ApiError(
            400,
            'TOO_MANY_TAGS',
            `Adding tags would exceed the maximum of ${TAG_MAX_COUNT} tags per image`
          );
        }
      }
    }

    if (hasAlbumChange) {
      for (const idChunk of chunkArray(foundIds, D1_IN_CHUNK_SIZE)) {
        const foundPlaceholders = idChunk.map(() => '?').join(', ');
        await db
          .prepare(`UPDATE images SET album_id = ? WHERE id IN (${foundPlaceholders})`)
          .bind(nextAlbumId, ...idChunk)
          .run();
      }
    }

    if (hasTakenAtChange && nextTakenAt !== null) {
      for (const idChunk of chunkArray(foundIds, D1_IN_CHUNK_SIZE)) {
        const foundPlaceholders = idChunk.map(() => '?').join(', ');
        await db
          .prepare(
            `UPDATE images SET taken_at = ?, has_exif_date = 1 WHERE id IN (${foundPlaceholders})`
          )
          .bind(nextTakenAt, ...idChunk)
          .run();
      }
    }

    if (removeTags.length > 0) {
      const tagPlaceholders = removeTags.map(() => '?').join(', ');
      for (const idChunk of chunkArray(foundIds, D1_IN_CHUNK_SIZE)) {
        const foundPlaceholders = idChunk.map(() => '?').join(', ');
        await db
          .prepare(
            `DELETE FROM image_tags
             WHERE image_id IN (${foundPlaceholders})
               AND tag_id IN (SELECT id FROM tags WHERE name IN (${tagPlaceholders}))`
          )
          .bind(...idChunk, ...removeTags)
          .run();
      }
    }

    if (addTags.length > 0) {
      for (const tagName of addTags) {
        await db.prepare('INSERT OR IGNORE INTO tags (name) VALUES (?)').bind(tagName).run();
        const tagRow = await db
          .prepare('SELECT id FROM tags WHERE name = ?')
          .bind(tagName)
          .first<{ id: number }>();
        if (tagRow) {
          for (const idChunk of chunkArray(foundIds, D1_PAIR_INSERT_CHUNK_SIZE)) {
            const valuesSql = idChunk.map(() => '(?, ?)').join(', ');
            const binds: Array<string | number> = [];
            for (const imageId of idChunk) {
              binds.push(imageId, tagRow.id);
            }
            await db
              .prepare(`INSERT OR IGNORE INTO image_tags (image_id, tag_id) VALUES ${valuesSql}`)
              .bind(...binds)
              .run();
          }
        }
      }
    }

    return c.json({ ok: true, updatedIds: foundIds, updatedCount: foundIds.length });
  });

  // --- Albums CRUD ---
  admin.post('/api/admin/albums', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) {
      throw new ApiError(400, 'INVALID_BODY', 'JSON body is required');
    }

    const name = normalizeAlbumName(body.name);
    const description =
      typeof body.description === 'string' ? body.description.trim().slice(0, 300) : '';

    const db = c.env.DB;
    const dup = await db
      .prepare('SELECT id FROM albums WHERE LOWER(name) = LOWER(?)')
      .bind(name)
      .first<{ id: string }>();
    if (dup) {
      throw new ApiError(409, 'ALBUM_EXISTS', 'An album with this name already exists');
    }

    const id = crypto.randomUUID();
    const now = Date.now();
    await db
      .prepare(
        'INSERT INTO albums (id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
      )
      .bind(id, name, description, now, now)
      .run();

    const album: AlbumSummary = {
      id,
      name,
      description,
      imageCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    return c.json(album, 201);
  });

  admin.patch('/api/admin/albums/:id', async (c) => {
    const id = c.req.param('id');
    const db = c.env.DB;
    const existing = await db
      .prepare('SELECT id, name, description, created_at FROM albums WHERE id = ?')
      .bind(id)
      .first<{ id: string; name: string; description: string; created_at: number }>();

    if (!existing) {
      throw new ApiError(404, 'ALBUM_NOT_FOUND', 'Album not found');
    }

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) {
      throw new ApiError(400, 'INVALID_BODY', 'JSON body is required');
    }

    const nextName = 'name' in body ? normalizeAlbumName(body.name) : existing.name;
    const nextDescription =
      'description' in body && typeof body.description === 'string'
        ? body.description.trim().slice(0, 300)
        : existing.description;

    const dup = await db
      .prepare('SELECT id FROM albums WHERE LOWER(name) = LOWER(?) AND id != ?')
      .bind(nextName, id)
      .first<{ id: string }>();
    if (dup) {
      throw new ApiError(409, 'ALBUM_EXISTS', 'An album with this name already exists');
    }

    const now = Date.now();
    await db
      .prepare('UPDATE albums SET name = ?, description = ?, updated_at = ? WHERE id = ?')
      .bind(nextName, nextDescription, now, id)
      .run();

    const countRow = await db
      .prepare('SELECT COUNT(*) AS count FROM images WHERE album_id = ?')
      .bind(id)
      .first<{ count: number }>();

    const album: AlbumSummary = {
      id,
      name: nextName,
      description: nextDescription,
      imageCount: Number(countRow?.count ?? 0),
      createdAt: Number(existing.created_at),
      updatedAt: now,
    };
    return c.json(album);
  });

  admin.delete('/api/admin/albums/:id', async (c) => {
    const id = c.req.param('id');
    const db = c.env.DB;
    const existing = await db
      .prepare('SELECT id FROM albums WHERE id = ?')
      .bind(id)
      .first<{ id: string }>();
    if (!existing) {
      throw new ApiError(404, 'ALBUM_NOT_FOUND', 'Album not found');
    }

    await db.prepare('UPDATE images SET album_id = NULL WHERE album_id = ?').bind(id).run();
    await db.prepare('DELETE FROM albums WHERE id = ?').bind(id).run();
    return c.json({ ok: true, deletedId: id });
  });

  // --- Allowed Users & Signup Approval Management (DC-3, DC-11) ---
  admin.get('/api/admin/users', async (c) => {
    const db = c.env.DB;
    const bootstrapEmail = c.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase() ?? '';

    const { results } = await db
      .prepare(
        `SELECT email, name, role, status, note, created_at, updated_at
         FROM allowed_users
         ORDER BY
           CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END ASC,
           created_at DESC`
      )
      .all<{
        email: string;
        name: string;
        role: UserRole;
        status: UserApprovalStatus;
        note: string;
        created_at: number;
        updated_at: number;
      }>();

    const users: AllowedUserRecord[] = (results ?? []).map((row) => ({
      email: row.email,
      name: row.name ?? '',
      role: row.role,
      status: row.status,
      note: row.note ?? '',
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at || row.created_at),
      isBootstrapAdmin: row.email === bootstrapEmail,
    }));

    if (bootstrapEmail && !users.some((u) => u.email === bootstrapEmail)) {
      users.push({
        email: bootstrapEmail,
        name: 'Bootstrap Admin',
        role: 'admin',
        status: 'approved',
        note: 'Environment bootstrap admin',
        createdAt: 0,
        updatedAt: 0,
        isBootstrapAdmin: true,
      });
    }

    const pendingCount = users.filter((u) => u.status === 'pending').length;
    const body: AdminUsersResponse = {
      pendingCount,
      users,
    };
    return c.json(body);
  });

  admin.post('/api/admin/users', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) {
      throw new ApiError(400, 'INVALID_BODY', 'JSON body is required');
    }

    const email = normalizeEmail(body.email);
    const role: UserRole = body.role === 'admin' ? 'admin' : 'viewer';
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 120) : '';
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 200) : '';
    const bootstrapEmail = c.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase() ?? '';

    if (email === bootstrapEmail && role !== 'admin') {
      throw new ApiError(
        400,
        'CANNOT_MODIFY_BOOTSTRAP_ADMIN',
        'Bootstrap admin role cannot be downgraded'
      );
    }

    const now = Date.now();
    await c.env.DB.prepare(
      `INSERT INTO allowed_users (email, name, role, status, note, created_at, updated_at)
       VALUES (?, ?, ?, 'approved', ?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET
         name = CASE WHEN excluded.name != '' THEN excluded.name ELSE allowed_users.name END,
         role = excluded.role,
         status = 'approved',
         note = excluded.note,
         updated_at = excluded.updated_at`
    )
      .bind(email, name, role, note, now, now)
      .run();

    const record: AllowedUserRecord = {
      email,
      name,
      role,
      status: 'approved',
      note,
      createdAt: now,
      updatedAt: now,
      isBootstrapAdmin: email === bootstrapEmail,
    };
    return c.json(record, 201);
  });

  admin.patch('/api/admin/users/:email', async (c) => {
    const email = normalizeEmail(decodeURIComponent(c.req.param('email')));
    const bootstrapEmail = c.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase() ?? '';
    if (email === bootstrapEmail) {
      throw new ApiError(
        400,
        'CANNOT_MODIFY_BOOTSTRAP_ADMIN',
        'Bootstrap admin cannot be modified'
      );
    }

    const db = c.env.DB;
    const existing = await db
      .prepare(
        'SELECT email, name, role, status, note, created_at FROM allowed_users WHERE email = ?'
      )
      .bind(email)
      .first<{
        email: string;
        name: string;
        role: UserRole;
        status: UserApprovalStatus;
        note: string;
        created_at: number;
      }>();

    if (!existing) {
      throw new ApiError(404, 'USER_NOT_FOUND', 'User record not found');
    }

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) {
      throw new ApiError(400, 'INVALID_BODY', 'JSON body is required');
    }

    let nextRole: UserRole = existing.role;
    if ('role' in body) {
      if (body.role !== 'admin' && body.role !== 'viewer') {
        throw new ApiError(400, 'INVALID_ROLE', 'role must be "admin" or "viewer"');
      }
      nextRole = body.role;
    }

    let nextStatus: UserApprovalStatus = existing.status;
    if ('status' in body) {
      if (body.status !== 'pending' && body.status !== 'approved' && body.status !== 'rejected') {
        throw new ApiError(400, 'INVALID_STATUS', 'status must be pending, approved, or rejected');
      }
      nextStatus = body.status;
    }

    const nextNote =
      'note' in body && typeof body.note === 'string'
        ? body.note.trim().slice(0, 200)
        : existing.note;

    const now = Date.now();
    await db
      .prepare(
        'UPDATE allowed_users SET role = ?, status = ?, note = ?, updated_at = ? WHERE email = ?'
      )
      .bind(nextRole, nextStatus, nextNote, now, email)
      .run();

    const updated: AllowedUserRecord = {
      email,
      name: existing.name ?? '',
      role: nextRole,
      status: nextStatus,
      note: nextNote,
      createdAt: Number(existing.created_at),
      updatedAt: now,
      isBootstrapAdmin: false,
    };
    return c.json(updated);
  });

  admin.delete('/api/admin/users/:email', async (c) => {
    const email = normalizeEmail(decodeURIComponent(c.req.param('email')));
    const bootstrapEmail = c.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase() ?? '';
    if (email === bootstrapEmail) {
      throw new ApiError(400, 'CANNOT_DELETE_BOOTSTRAP_ADMIN', 'Bootstrap admin cannot be deleted');
    }

    const result = await c.env.DB.prepare('DELETE FROM allowed_users WHERE email = ?')
      .bind(email)
      .run();

    if (result.meta?.changes === 0) {
      throw new ApiError(404, 'USER_NOT_FOUND', 'User record not found');
    }

    return c.json({ ok: true, deletedEmail: email });
  });

  return admin;
}
