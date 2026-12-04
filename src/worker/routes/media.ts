import { Hono } from 'hono';
import type { AppEnv } from '../auth/middleware';
import { ApiError } from '../errors';
import { isValidImageId } from '../validation';

const MEDIA_CACHE_CONTROL = 'private, max-age=31536000, immutable';

interface ByteRange {
  start: number;
  end: number;
}

type RangeParseResult =
  | { kind: 'ok'; range: ByteRange }
  | { kind: 'ignore' } // Unsupported unit or multi-range: RFC 9110 §14.2 -> serve 200 OK
  | { kind: 'unsatisfiable' }; // Valid bytes= unit but out-of-bounds / invalid range -> 416

function parseSingleByteRange(rawRange: string, totalSize: number): RangeParseResult {
  const trimmed = rawRange.trim();
  if (!/^bytes=/i.test(trimmed) || trimmed.includes(',')) {
    return { kind: 'ignore' };
  }
  if (totalSize <= 0) return { kind: 'unsatisfiable' };

  const spec = trimmed.slice('bytes='.length).trim();
  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1) return { kind: 'unsatisfiable' };

  const startStr = spec.slice(0, dashIdx).trim();
  const endStr = spec.slice(dashIdx + 1).trim();

  if (startStr === '' && endStr === '') return { kind: 'unsatisfiable' };

  if (startStr === '') {
    // Suffix byte range: bytes=-500
    if (!/^\d+$/.test(endStr)) return { kind: 'unsatisfiable' };
    const suffix = Number.parseInt(endStr, 10);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'unsatisfiable' };
    const start = Math.max(0, totalSize - suffix);
    return { kind: 'ok', range: { start, end: totalSize - 1 } };
  }

  if (!/^\d+$/.test(startStr)) return { kind: 'unsatisfiable' };
  const start = Number.parseInt(startStr, 10);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return { kind: 'unsatisfiable' };
  }

  if (endStr === '') {
    return { kind: 'ok', range: { start, end: totalSize - 1 } };
  }

  if (!/^\d+$/.test(endStr)) return { kind: 'unsatisfiable' };
  const parsedEnd = Number.parseInt(endStr, 10);
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) {
    return { kind: 'unsatisfiable' };
  }

  return { kind: 'ok', range: { start, end: Math.min(parsedEnd, totalSize - 1) } };
}

export function createMediaRoutes() {
  const media = new Hono<AppEnv>();

  media.get('/api/media/:variant/:id', async (c) => {
    const variant = c.req.param('variant');
    const id = c.req.param('id');

    if (variant !== 'thumb' && variant !== 'display' && variant !== 'video') {
      throw new ApiError(
        400,
        'INVALID_VARIANT',
        'Media variant must be "thumb", "display", or "video"'
      );
    }
    if (!isValidImageId(id)) {
      throw new ApiError(400, 'INVALID_IMAGE_ID', 'Invalid image ID');
    }

    const isVideo = variant === 'video';
    const key = isVideo ? `video/${id}.mp4` : `${variant}/${id}.webp`;
    const defaultContentType = isVideo ? 'video/mp4' : 'image/webp';
    const rangeHeader = c.req.header('Range');

    if (isVideo && rangeHeader) {
      const head = await c.env.MEDIA_BUCKET.head(key);
      if (!head) {
        throw new ApiError(404, 'MEDIA_NOT_FOUND', 'Media object not found');
      }

      const totalSize = head.size;
      const rangeResult = parseSingleByteRange(rangeHeader, totalSize);
      if (rangeResult.kind === 'unsatisfiable') {
        return new Response(null, {
          status: 416,
          headers: {
            'Accept-Ranges': 'bytes',
            'Content-Range': `bytes */${totalSize}`,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }

      if (rangeResult.kind === 'ok') {
        const parsed = rangeResult.range;
        const length = parsed.end - parsed.start + 1;
        const object = await c.env.MEDIA_BUCKET.get(key, {
          range: { offset: parsed.start, length },
        });
        if (!object) {
          throw new ApiError(404, 'MEDIA_NOT_FOUND', 'Media object not found');
        }

        const etag = object.httpEtag || `"${object.etag}"`;
        const headers = new Headers();
        headers.set('Content-Type', object.httpMetadata?.contentType || defaultContentType);
        headers.set('Accept-Ranges', 'bytes');
        headers.set('Content-Range', `bytes ${parsed.start}-${parsed.end}/${totalSize}`);
        headers.set('Content-Length', String(length));
        headers.set('Cache-Control', MEDIA_CACHE_CONTROL);
        headers.set('ETag', etag);
        headers.set('X-Content-Type-Options', 'nosniff');

        return new Response(object.body as unknown as BodyInit, {
          status: 206,
          headers,
        });
      }
      // rangeResult.kind === 'ignore': fall through to 200 OK per RFC 9110 §14.2
    }

    const object = await c.env.MEDIA_BUCKET.get(key);
    if (!object) {
      throw new ApiError(404, 'MEDIA_NOT_FOUND', 'Media object not found');
    }

    const etag = object.httpEtag || `"${object.etag}"`;
    const ifNoneMatch = c.req.header('If-None-Match');
    if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === `W/${etag}`)) {
      await (object.body as unknown as ReadableStream | null)?.cancel?.().catch(() => undefined);
      return new Response(null, {
        status: 304,
        headers: {
          ETag: etag,
          'Cache-Control': MEDIA_CACHE_CONTROL,
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    const headers = new Headers();
    headers.set('Content-Type', object.httpMetadata?.contentType || defaultContentType);
    headers.set('Cache-Control', MEDIA_CACHE_CONTROL);
    headers.set('ETag', etag);
    headers.set('X-Content-Type-Options', 'nosniff');
    if (isVideo) {
      headers.set('Accept-Ranges', 'bytes');
    }
    if (typeof object.size === 'number') {
      headers.set('Content-Length', String(object.size));
    }

    return new Response(object.body as unknown as BodyInit, {
      status: 200,
      headers,
    });
  });

  return media;
}
