import { describe, expect, it } from 'vitest';
import type {
  AdminStatsResponse,
  FiltersResponse,
  FrameIdsResponse,
  ImageItem,
  ImagesRangeResponse,
} from '../../shared/types';
import { createApp } from '../index';
import { SESSION_COOKIE_NAME, signSessionToken } from '../auth/session';
import {
  TEST_SESSION_SECRET,
  createTestEnv,
  createTestMp4Bytes,
  createTestWebpBytes,
} from './testHarness';

async function makeAuthHeader(
  email: string,
  role: 'admin' | 'viewer',
  name: string
): Promise<Record<string, string>> {
  const token = await signSessionToken({ email, role, name }, TEST_SESSION_SECRET);
  return { Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}` };
}

function buildImageForm(caption: string, takenAt: number): FormData {
  const form = new FormData();
  const display = createTestWebpBytes(`display-${caption}`);
  const thumb = createTestWebpBytes(`thumb-${caption}`);
  form.append('display', new File([display], 'd.webp', { type: 'image/webp' }));
  form.append('thumb', new File([thumb], 't.webp', { type: 'image/webp' }));
  form.append(
    'metadata',
    JSON.stringify({
      originalFilename: `${caption}.jpg`,
      width: 1600,
      height: 1200,
      takenAt,
      hasExifDate: true,
      caption,
      tags: ['family'],
    })
  );
  return form;
}

function buildVideoCompleteForm(opts: {
  id: string;
  caption?: string;
  takenAt?: number;
  durationMs?: number;
  tags?: string[];
  albumId?: string | null;
}): FormData {
  const form = new FormData();
  const thumb = createTestWebpBytes(`vthumb-${opts.id}`);
  form.append('thumb', new File([thumb], 'thumb.webp', { type: 'image/webp' }));
  form.append(
    'metadata',
    JSON.stringify({
      id: opts.id,
      originalFilename: 'clip.mov',
      width: 960,
      height: 540,
      durationMs: opts.durationMs ?? 125_400,
      takenAt: opts.takenAt ?? 1_710_000_000_000,
      hasExifDate: true,
      caption: opts.caption ?? 'Beach clip',
      tags: opts.tags ?? ['trip', 'video'],
      albumId: opts.albumId ?? null,
    })
  );
  return form;
}

describe('Worker Video Upload, Range Streaming & MediaType Filter API', () => {
  it('uploads video in 2 steps, serves HTTP Range 206/416, filters by mediaType, and deletes cleanly', async () => {
    const app = createApp();
    const { env, r2Store } = createTestEnv();
    const adminHeaders = await makeAuthHeader('owner@example.com', 'admin', 'Owner');
    const viewerHeaders = await makeAuthHeader('viewer@example.com', 'viewer', 'Viewer');

    // Approve viewer in allowlist
    await app.request(
      '/api/admin/users',
      {
        method: 'POST',
        headers: { ...adminHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'viewer@example.com', role: 'viewer' }),
      },
      env
    );

    // Seed an image first
    const imgRes = await app.request(
      '/api/admin/images',
      { method: 'POST', headers: adminHeaders, body: buildImageForm('Photo 1', 1_700_000_000_000) },
      env
    );
    expect(imgRes.status).toBe(201);
    const createdImg = (await imgRes.json()) as ImageItem;
    expect(createdImg.mediaType).toBe('image');
    expect(createdImg.durationMs).toBe(0);

    // Step 1: Stream MP4 to R2
    const videoId = 'vid-12345678-abcd';
    const mp4Bytes = createTestMp4Bytes('0123456789ABCDEFGHIJ');
    const putRes = await app.request(
      `/api/admin/videos/upload/${videoId}`,
      {
        method: 'PUT',
        headers: {
          ...adminHeaders,
          'Content-Type': 'video/mp4',
          'Content-Length': String(mp4Bytes.byteLength),
        },
        body: mp4Bytes,
      },
      env
    );
    expect(putRes.status).toBe(200);
    expect(r2Store.has(`video/${videoId}.mp4`)).toBe(true);

    // Step 2: Commit thumbnail + D1 metadata
    const completeRes = await app.request(
      '/api/admin/videos/complete',
      {
        method: 'POST',
        headers: adminHeaders,
        body: buildVideoCompleteForm({ id: videoId }),
      },
      env
    );
    expect(completeRes.status).toBe(201);
    const createdVideo = (await completeRes.json()) as ImageItem;
    expect(createdVideo.id).toBe(videoId);
    expect(createdVideo.mediaType).toBe('video');
    expect(createdVideo.durationMs).toBe(125_400);
    expect(createdVideo.thumbUrl).toBe(`/api/media/thumb/${videoId}`);
    expect(createdVideo.displayUrl).toBe(`/api/media/video/${videoId}`);

    // Unauthenticated video access blocked
    const unauthMedia = await app.request(`/api/media/video/${videoId}`, {}, env);
    expect(unauthMedia.status).toBe(401);

    // Full 200 GET video
    const fullRes = await app.request(
      `/api/media/video/${videoId}`,
      { headers: viewerHeaders },
      env
    );
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get('Content-Type')).toBe('video/mp4');
    expect(fullRes.headers.get('Accept-Ranges')).toBe('bytes');
    expect(fullRes.headers.get('Cache-Control')).toBe('private, max-age=31536000, immutable');
    expect(new Uint8Array(await fullRes.arrayBuffer())).toEqual(mp4Bytes);

    // HTTP Range 206 Partial Content (explicit start-end)
    const rangeRes = await app.request(
      `/api/media/video/${videoId}`,
      { headers: { ...viewerHeaders, Range: 'bytes=0-9' } },
      env
    );
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('Content-Range')).toBe(`bytes 0-9/${mp4Bytes.byteLength}`);
    expect(rangeRes.headers.get('Content-Length')).toBe('10');
    expect(new Uint8Array(await rangeRes.arrayBuffer())).toEqual(mp4Bytes.subarray(0, 10));

    // HTTP Range 206 (open-ended bytes=20-)
    const openRangeRes = await app.request(
      `/api/media/video/${videoId}`,
      { headers: { ...viewerHeaders, Range: 'bytes=20-' } },
      env
    );
    expect(openRangeRes.status).toBe(206);
    expect(openRangeRes.headers.get('Content-Range')).toBe(
      `bytes 20-${mp4Bytes.byteLength - 1}/${mp4Bytes.byteLength}`
    );
    expect(new TextDecoder().decode(await openRangeRes.arrayBuffer())).toBe('0123456789ABCDEFGHIJ');

    // HTTP Range 206 (suffix bytes=-5)
    const suffixRes = await app.request(
      `/api/media/video/${videoId}`,
      { headers: { ...viewerHeaders, Range: 'bytes=-5' } },
      env
    );
    expect(suffixRes.status).toBe(206);
    expect(new TextDecoder().decode(await suffixRes.arrayBuffer())).toBe('FGHIJ');

    // HTTP Range 416 out-of-bounds must NOT be cached
    const badRangeRes = await app.request(
      `/api/media/video/${videoId}`,
      { headers: { ...viewerHeaders, Range: 'bytes=9999-10000' } },
      env
    );
    expect(badRangeRes.status).toBe(416);
    expect(badRangeRes.headers.get('Content-Range')).toBe(`bytes */${mp4Bytes.byteLength}`);
    expect(badRangeRes.headers.get('Cache-Control')).toBe('no-store');

    // Unsupported or multi-range falls back to 200 OK per RFC 9110
    const multiRangeRes = await app.request(
      `/api/media/video/${videoId}`,
      { headers: { ...viewerHeaders, Range: 'bytes=0-1, 2-3' } },
      env
    );
    expect(multiRangeRes.status).toBe(200);

    // MediaType filtering on /api/images, /api/images/ids, /api/filters
    const allRes = (await (
      await app.request('/api/images', { headers: viewerHeaders }, env)
    ).json()) as ImagesRangeResponse;
    expect(allRes.total).toBe(2);

    const photosOnly = (await (
      await app.request('/api/images?mediaType=image', { headers: viewerHeaders }, env)
    ).json()) as ImagesRangeResponse;
    expect(photosOnly.total).toBe(1);
    expect(photosOnly.items[0].id).toBe(createdImg.id);

    const videosOnly = (await (
      await app.request('/api/images?mediaType=video', { headers: viewerHeaders }, env)
    ).json()) as ImagesRangeResponse;
    expect(videosOnly.total).toBe(1);
    expect(videosOnly.items[0].id).toBe(videoId);
    expect(videosOnly.items[0].sizeBytes).toBeGreaterThan(mp4Bytes.byteLength);

    // Sort by size_desc puts the larger item first
    const bySize = (await (
      await app.request('/api/images?sort=size_desc', { headers: viewerHeaders }, env)
    ).json()) as ImagesRangeResponse;
    expect(bySize.items).toHaveLength(2);
    expect((bySize.items[0].sizeBytes ?? 0) >= (bySize.items[1].sizeBytes ?? 0)).toBe(true);

    const frameAll = (await (
      await app.request('/api/images/ids', { headers: viewerHeaders }, env)
    ).json()) as FrameIdsResponse;
    expect(frameAll.total).toBe(2);
    expect(frameAll.items[0]).toMatchObject({
      id: videoId,
      mediaType: 'video',
      durationMs: 125_400,
      displayUrl: `/api/media/video/${videoId}`,
      thumbUrl: `/api/media/thumb/${videoId}`,
    });

    const framePhotosOnly = (await (
      await app.request('/api/images/ids?mediaType=image', { headers: viewerHeaders }, env)
    ).json()) as FrameIdsResponse;
    expect(framePhotosOnly.total).toBe(1);
    expect(framePhotosOnly.items[0].mediaType).toBe('image');

    const filtersRes = (await (
      await app.request('/api/filters', { headers: viewerHeaders }, env)
    ).json()) as FiltersResponse;
    expect(filtersRes.totalImages).toBe(2);
    expect(filtersRes.totalPhotos).toBe(1);
    expect(filtersRes.totalVideos).toBe(1);

    // Admin stats include photo/video breakdown
    const statsRes = (await (
      await app.request('/api/admin/stats', { headers: adminHeaders }, env)
    ).json()) as AdminStatsResponse;
    expect(statsRes.totalImages).toBe(2);
    expect(statsRes.totalPhotos).toBe(1);
    expect(statsRes.totalVideos).toBe(1);

    // Cannot cancel an already committed video via staging cleanup endpoint
    const abortCommitted = await app.request(
      `/api/admin/videos/upload/${videoId}`,
      { method: 'DELETE', headers: adminHeaders },
      env
    );
    expect(abortCommitted.status).toBe(409);

    // Deleting via standard image delete removes BOTH video R2 key and thumb R2 key
    const delRes = await app.request(
      `/api/admin/images/${videoId}`,
      { method: 'DELETE', headers: adminHeaders },
      env
    );
    expect(delRes.status).toBe(200);
    expect(r2Store.has(`video/${videoId}.mp4`)).toBe(false);
    expect(r2Store.has(`thumb/${videoId}.webp`)).toBe(false);
  });

  it('rejects invalid MP4 magic bytes, oversized Content-Length, and storage cap overflow', async () => {
    const app = createApp();
    const { env, r2Store } = createTestEnv();
    const adminHeaders = await makeAuthHeader('owner@example.com', 'admin', 'Owner');

    // Fake MP4 payload
    const fakeBytes = new TextEncoder().encode('NOT_AN_MP4_CONTAINER_DATA');
    const fakeRes = await app.request(
      '/api/admin/videos/upload/fake-vid-1234',
      {
        method: 'PUT',
        headers: {
          ...adminHeaders,
          'Content-Type': 'video/mp4',
          'Content-Length': String(fakeBytes.byteLength),
        },
        body: fakeBytes,
      },
      env
    );
    expect(fakeRes.status).toBe(400);
    expect(r2Store.size).toBe(0);

    // Oversized Content-Length (> 80 MB)
    const hugeRes = await app.request(
      '/api/admin/videos/upload/huge-vid-1234',
      {
        method: 'PUT',
        headers: {
          ...adminHeaders,
          'Content-Type': 'video/mp4',
          'Content-Length': String(81 * 1024 * 1024),
        },
        body: createTestMp4Bytes('small'),
      },
      env
    );
    expect(hugeRes.status).toBe(413);

    // Storage cap exceeded (507)
    const tightEnv = { ...env, MAX_STORAGE_BYTES: '20' };
    const mp4Bytes = createTestMp4Bytes('0123456789');
    const capRes = await app.request(
      '/api/admin/videos/upload/cap-vid-12345',
      {
        method: 'PUT',
        headers: {
          ...adminHeaders,
          'Content-Type': 'video/mp4',
          'Content-Length': String(mp4Bytes.byteLength),
        },
        body: mp4Bytes,
      },
      tightEnv
    );
    expect(capRes.status).toBe(507);
    expect(r2Store.size).toBe(0);
  });

  it('cleans up uncommitted staged video and rolls back R2 objects on D1 failure', async () => {
    const app = createApp();
    const { env, r2Store } = createTestEnv({ failOnInsertImages: true });
    const adminHeaders = await makeAuthHeader('owner@example.com', 'admin', 'Owner');

    // Stage video 1 and cancel via DELETE
    const cancelId = 'cancel-vid-1234';
    const mp4 = createTestMp4Bytes('hello');
    const stage1 = await app.request(
      `/api/admin/videos/upload/${cancelId}`,
      {
        method: 'PUT',
        headers: { ...adminHeaders, 'Content-Length': String(mp4.byteLength) },
        body: mp4,
      },
      env
    );
    expect(stage1.status).toBe(200);
    expect(r2Store.has(`video/${cancelId}.mp4`)).toBe(true);

    const cancelRes = await app.request(
      `/api/admin/videos/upload/${cancelId}`,
      { method: 'DELETE', headers: adminHeaders },
      env
    );
    expect(cancelRes.status).toBe(200);
    expect(r2Store.has(`video/${cancelId}.mp4`)).toBe(false);

    // Stage video 2 and trigger D1 failure during complete -> both video & thumb rolled back
    const failId = 'rollback-vid-1234';
    const stage2 = await app.request(
      `/api/admin/videos/upload/${failId}`,
      {
        method: 'PUT',
        headers: { ...adminHeaders, 'Content-Length': String(mp4.byteLength) },
        body: mp4,
      },
      env
    );
    expect(stage2.status).toBe(200);

    const failComplete = await app.request(
      '/api/admin/videos/complete',
      {
        method: 'POST',
        headers: adminHeaders,
        body: buildVideoCompleteForm({ id: failId }),
      },
      env
    );
    expect(failComplete.status).toBe(500);
    expect(r2Store.has(`video/${failId}.mp4`)).toBe(false);
    expect(r2Store.has(`thumb/${failId}.webp`)).toBe(false);
  });

  it('accepts Safari JPEG thumbnails, blocks viewers with 403, accounts staged videos in 9.5GB cap, and purges expired staged videos', async () => {
    const app = createApp();
    const { env, sqlite, r2Store } = createTestEnv();
    const adminHeaders = await makeAuthHeader('owner@example.com', 'admin', 'Owner');
    const viewerHeaders = await makeAuthHeader('viewer@example.com', 'viewer', 'Viewer');

    await app.request(
      '/api/admin/users',
      {
        method: 'POST',
        headers: { ...adminHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'viewer@example.com', role: 'viewer' }),
      },
      env
    );

    const mp4 = createTestMp4Bytes('safari-test-payload');

    // Viewer blocked with 403 on all admin video endpoints
    expect(
      (
        await app.request(
          '/api/admin/videos/upload/viewer-vid-1234',
          {
            method: 'PUT',
            headers: { ...viewerHeaders, 'Content-Length': String(mp4.byteLength) },
            body: mp4,
          },
          env
        )
      ).status
    ).toBe(403);
    expect(
      (
        await app.request(
          '/api/admin/videos/complete',
          { method: 'POST', headers: viewerHeaders, body: new FormData() },
          env
        )
      ).status
    ).toBe(403);
    expect(
      (
        await app.request(
          '/api/admin/videos/upload/viewer-vid-1234',
          { method: 'DELETE', headers: viewerHeaders },
          env
        )
      ).status
    ).toBe(403);

    // Safari JPEG thumbnail fallback succeeds and serves image/jpeg
    const jpegVidId = 'safari-vid-1234';
    const stageRes = await app.request(
      `/api/admin/videos/upload/${jpegVidId}`,
      {
        method: 'PUT',
        headers: { ...adminHeaders, 'Content-Length': String(mp4.byteLength) },
        body: mp4,
      },
      env
    );
    expect(stageRes.status).toBe(200);

    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    const form = new FormData();
    form.append('thumb', new File([jpegBytes], 'thumb.jpg', { type: 'image/jpeg' }));
    form.append(
      'metadata',
      JSON.stringify({
        id: jpegVidId,
        originalFilename: 'IMG_001.MOV',
        width: 540,
        height: 960,
        durationMs: 10_000,
        takenAt: 1_710_000_000_000,
        hasExifDate: true,
      })
    );
    const completeRes = await app.request(
      '/api/admin/videos/complete',
      { method: 'POST', headers: adminHeaders, body: form },
      env
    );
    expect(completeRes.status).toBe(201);

    const thumbRes = await app.request(
      `/api/media/thumb/${jpegVidId}`,
      { headers: viewerHeaders },
      env
    );
    expect(thumbRes.status).toBe(200);
    expect(thumbRes.headers.get('Content-Type')).toBe('image/jpeg');

    // Staged video counts toward storage cap (507), then expired staged video (>24h) is purged
    const orphanId = 'orphan-vid-1234';
    const tightEnv = {
      ...env,
      MAX_STORAGE_BYTES: String(mp4.byteLength * 2 + jpegBytes.byteLength + 10),
    };
    const stageOrphan = await app.request(
      `/api/admin/videos/upload/${orphanId}`,
      {
        method: 'PUT',
        headers: { ...adminHeaders, 'Content-Length': String(mp4.byteLength) },
        body: mp4,
      },
      tightEnv
    );
    expect(stageOrphan.status).toBe(200);

    // Another upload would exceed cap because orphanId is tracked in staged_videos
    const blockedRes = await app.request(
      '/api/admin/videos/upload/second-vid-1234',
      {
        method: 'PUT',
        headers: { ...adminHeaders, 'Content-Length': String(mp4.byteLength) },
        body: mp4,
      },
      tightEnv
    );
    expect(blockedRes.status).toBe(507);

    // Age orphan past 24h TTL -> next upload purges it and succeeds
    sqlite
      .prepare('UPDATE staged_videos SET created_at = ? WHERE id = ?')
      .run(Date.now() - 25 * 60 * 60 * 1000, orphanId);

    const afterPurgeRes = await app.request(
      '/api/admin/videos/upload/second-vid-1234',
      {
        method: 'PUT',
        headers: { ...adminHeaders, 'Content-Length': String(mp4.byteLength) },
        body: mp4,
      },
      tightEnv
    );
    expect(afterPurgeRes.status).toBe(200);
    expect(r2Store.has(`video/${orphanId}.mp4`)).toBe(false);
  });
});
