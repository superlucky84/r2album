// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/dom';
import { act, cleanup, render } from 'lithent/test';
import type { FrameIdsResponse, ImageItem } from '@/shared/types';
import { formatDuration } from '../lib/format';
import {
  computeVideoTargetDimensions,
  encodeThumbnailCanvas,
  extractVideoCreationTimestamp,
  isVideoFile,
} from '../lib/videoTranscode';
import { createUploadStore } from '../stores/uploadStore';
import { createGalleryStore } from '../stores/galleryStore';
import { FilterBar } from '../components/FilterBar';
import { GalleryView } from '../components/GalleryView';
import { PhotoFrameMode } from '../components/PhotoFrameMode';
import { StorageGauge } from '../components/admin/StorageGauge';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.style.overflow = '';
});

function makeVideoItem(id: string): ImageItem {
  return {
    id,
    mediaType: 'video',
    durationMs: 125_000,
    albumId: null,
    albumName: null,
    caption: 'Beach video',
    tags: ['trip'],
    takenAt: 1_710_000_000_000,
    hasExifDate: true,
    uploadedAt: 1_710_000_000_000,
    width: 960,
    height: 540,
    thumbUrl: `/api/media/thumb/${id}`,
    displayUrl: `/api/media/video/${id}`,
  };
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('Phase 10 video utilities & uploadStore video pipeline', () => {
  it('detects video files by MIME type or extension and formats durations', () => {
    expect(isVideoFile({ type: 'video/quicktime', name: 'IMG_1234.MOV' })).toBe(true);
    expect(isVideoFile({ type: '', name: 'clip.mp4' })).toBe(true);
    expect(isVideoFile({ type: 'image/jpeg', name: 'photo.jpg' })).toBe(false);

    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(5_000)).toBe('0:05');
    expect(formatDuration(125_400)).toBe('2:05');
    expect(formatDuration(3_665_000)).toBe('1:01:05');
  });

  it('computes even 540p target dimensions without upscaling and extracts creation timestamps', () => {
    // 4K 16:9 landscape -> 960x540
    expect(computeVideoTargetDimensions(3840, 2160)).toEqual({ width: 960, height: 540 });
    // 4K 9:16 portrait -> 540x960
    expect(computeVideoTargetDimensions(2160, 3840)).toEqual({ width: 540, height: 960 });
    // Odd small dimensions -> no upscale, rounded down to even
    expect(computeVideoTargetDimensions(641, 361)).toEqual({ width: 640, height: 360 });

    const d = new Date('2026-06-01T12:00:00.000Z');
    expect(extractVideoCreationTimestamp({ creationTime: d })).toEqual({
      takenAt: d.getTime(),
      hasExifDate: true,
    });
    expect(extractVideoCreationTimestamp({ creationTime: new Date(0) })).toEqual({
      takenAt: null,
      hasExifDate: false,
    });
  });

  it('transcodes and uploads videos sequentially (concurrency 1) while reporting progress', async () => {
    let activeTranscodes = 0;
    let maxVideoConcurrency = 0;
    const resolvers: Array<() => void> = [];

    const transcodeVideo = vi.fn(
      async (_file: Blob, opts?: { onProgress?: (p: number) => void }) => {
        activeTranscodes += 1;
        maxVideoConcurrency = Math.max(maxVideoConcurrency, activeTranscodes);
        opts?.onProgress?.(0.5);
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
        activeTranscodes -= 1;
        return {
          videoBlob: new Blob([new Uint8Array(4000)], { type: 'video/mp4' }),
          videoBytes: 4000,
          thumbBlob: new Blob([new Uint8Array(500)], { type: 'image/webp' }),
          thumbBytes: 500,
          width: 960,
          height: 540,
          durationMs: 125_000,
          takenAt: 1_710_000_000_000,
          hasExifDate: true,
        };
      }
    );

    const uploadVideo = vi.fn(async (payload) =>
      makeVideoItem(`vid-${payload.metadata.originalFilename}`)
    );

    const store = createUploadStore({ transcodeVideo, uploadVideo });
    const f1 = new File([new Uint8Array(100_000)], 'a.mov', { type: 'video/quicktime' });
    const f2 = new File([new Uint8Array(100_000)], 'b.mp4', { type: 'video/mp4' });
    store.enqueueFiles([f1, f2]);

    await Promise.resolve();
    // Only 1 video transcode active at a time
    expect(transcodeVideo).toHaveBeenCalledTimes(1);
    expect(maxVideoConcurrency).toBe(1);
    expect(store.getSnapshot().tasks.find((t) => t.filename === 'a.mov')?.transcodeProgress).toBe(
      50
    );

    resolvers.shift()?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(transcodeVideo).toHaveBeenCalledTimes(2);
    expect(maxVideoConcurrency).toBe(1);

    resolvers.shift()?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(uploadVideo).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().doneCount).toBe(2);
  });
});

describe('Phase 10 mediaType filter & PhotoFrameMode muted video playback', () => {
  it('propagates mediaType filter through FilterBar and galleryStore', async () => {
    const fetchImages = vi.fn(async () => ({
      total: 1,
      offset: 0,
      limit: 40,
      items: [makeVideoItem('v1')],
      years: [{ year: 2024, count: 1 }],
    }));
    const store = createGalleryStore({ fetchImages });
    await store.setFilter({ mediaType: 'image' });

    expect(fetchImages).toHaveBeenLastCalledWith(
      expect.objectContaining({ mediaType: 'image' }),
      expect.anything()
    );

    const onSelectMediaType = vi.fn();
    render(
      <FilterBar
        albums={[]}
        tags={[]}
        selectedAlbumId={null}
        selectedTag={null}
        selectedMediaType={null}
        filteredTotal={10}
        totalAllImages={10}
        totalPhotos={7}
        totalVideos={3}
        isAdmin={false}
        onSelectAlbum={vi.fn()}
        onSelectTag={vi.fn()}
        onSelectMediaType={onSelectMediaType}
        onClearFilters={vi.fn()}
        onEnterFrameMode={vi.fn()}
      />
    );

    await act(() => {
      fireEvent.click(screen.getByTestId('filter-media-image'));
    });
    expect(onSelectMediaType).toHaveBeenCalledWith('image');

    await act(() => {
      fireEvent.click(screen.getByTestId('filter-media-video'));
    });
    expect(onSelectMediaType).toHaveBeenCalledWith('video');
  });

  it('plays muted videos in PhotoFrameMode, advances on ended (not timer), and passes mediaType filter', async () => {
    vi.useFakeTimers();

    const fetchIds = vi.fn(async (): Promise<FrameIdsResponse> => ({
      total: 2,
      items: [
        {
          id: 'vid-1',
          mediaType: 'video',
          durationMs: 12_000,
          caption: 'Clip 1',
          takenAt: 1_710_000_000_000,
          width: 960,
          height: 540,
          thumbUrl: '/api/media/thumb/vid-1',
          displayUrl: '/api/media/video/vid-1',
        },
        {
          id: 'img-2',
          mediaType: 'image',
          durationMs: 0,
          caption: 'Photo 2',
          takenAt: 1_700_000_000_000,
          width: 2048,
          height: 1536,
          thumbUrl: '/api/media/thumb/img-2',
          displayUrl: '/api/media/display/img-2',
        },
      ],
    }));
    const preloadImage = vi.fn(async () => undefined);

    render(
      <PhotoFrameMode
        filter={{ albumId: null, tag: null, mediaType: null }}
        onClose={vi.fn()}
        fetchIds={fetchIds}
        preloadImage={preloadImage}
      />
    );
    await flushMicrotasks();

    const videoEl = screen.getByTestId('frame-video') as HTMLVideoElement;
    expect(videoEl).toBeTruthy();
    expect(videoEl.getAttribute('src')).toBe('/api/media/video/vid-1');
    expect(videoEl.muted).toBe(true);
    // Multi-item slideshow must NOT set loop attribute (otherwise ended never fires)
    expect(videoEl.loop).toBe(false);
    expect(videoEl.hasAttribute('loop')).toBe(false);
    expect(screen.getByTestId('frame-layer-a').getAttribute('data-active')).toBe('true');

    // Subtle video progress bar renders and updates on timeupdate
    const progressFill = screen.getByTestId('frame-video-progress-fill') as HTMLDivElement;
    Object.defineProperty(videoEl, 'duration', { value: 12, configurable: true });
    Object.defineProperty(videoEl, 'currentTime', { value: 6, configurable: true });
    await act(() => {
      fireEvent.timeUpdate(videoEl);
    });
    expect(progressFill.style.width).toBe('50.00%');

    // Advancing timer past 5s does NOT cut off the video
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(screen.getByTestId('frame-layer-a').getAttribute('data-active')).toBe('true');

    // When video fires ended, transitions to layer B (Photo 2) and hides video progress bar
    await act(async () => {
      fireEvent.ended(videoEl);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(preloadImage).toHaveBeenCalledWith('/api/media/display/img-2');
    expect(screen.getByTestId('frame-layer-b').getAttribute('data-active')).toBe('true');
    expect(screen.queryByTestId('frame-video-progress')).toBeNull();
  });

  it('falls back to JPEG thumbnail when Safari canvas silently returns image/png for image/webp', async () => {
    const fakeCanvas = {
      convertToBlob: vi.fn(async ({ type }: { type: string }) => {
        if (type === 'image/webp') {
          return new Blob([new Uint8Array(100)], { type: 'image/png' });
        }
        return new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], { type: 'image/jpeg' });
      }),
    } as unknown as OffscreenCanvas;

    const thumb = await encodeThumbnailCanvas(fakeCanvas);
    expect(thumb.type).toBe('image/jpeg');
  });

  it('pauses PhotoFrameMode after 3 consecutive video errors (no infinite loop) and respects paused state when stepping onto a video', async () => {
    const makeVideoFrame = (id: string) => ({
      id,
      mediaType: 'video' as const,
      durationMs: 10_000,
      caption: id,
      takenAt: 1_710_000_000_000,
      width: 960,
      height: 540,
      thumbUrl: `/api/media/thumb/${id}`,
      displayUrl: `/api/media/video/${id}`,
    });

    const fetchIds = vi.fn(async (): Promise<FrameIdsResponse> => ({
      total: 4,
      items: [
        makeVideoFrame('v1'),
        makeVideoFrame('v2'),
        makeVideoFrame('v3'),
        makeVideoFrame('v4'),
      ],
    }));
    const preloadImage = vi.fn(async () => undefined);

    render(
      <PhotoFrameMode
        filter={{ albumId: null, tag: null, mediaType: null }}
        onClose={vi.fn()}
        fetchIds={fetchIds}
        preloadImage={preloadImage}
      />
    );
    await flushMicrotasks();

    // 3 consecutive video errors must stop and pause (never infinite-loop)
    for (let i = 0; i < 3; i += 1) {
      const activeLayerEl =
        screen.getByTestId('frame-layer-a').getAttribute('data-active') === 'true'
          ? screen.getByTestId('frame-layer-a')
          : screen.getByTestId('frame-layer-b');
      const vid = activeLayerEl.querySelector('video')!;
      await act(async () => {
        fireEvent.error(vid);
        await Promise.resolve();
        await Promise.resolve();
      });
    }

    expect(screen.getByTestId('frame-play-pause').textContent).toBe('재생');
    expect(screen.getByTestId('frame-error-toast')).toBeTruthy();

    // Stepping to next video while paused must NOT autoPlay
    await act(async () => {
      fireEvent.click(screen.getByTestId('frame-next'));
      await Promise.resolve();
      await Promise.resolve();
    });
    const nextActiveLayer =
      screen.getByTestId('frame-layer-a').getAttribute('data-active') === 'true'
        ? screen.getByTestId('frame-layer-a')
        : screen.getByTestId('frame-layer-b');
    const nextVid = nextActiveLayer.querySelector('video') as HTMLVideoElement;
    expect(nextVid.autoplay).toBe(false);
  });

  it('refreshes filter counts on mediaType change and clears mediaType via empty-state reset button', async () => {
    const fetchFilters = vi.fn(async (params?: { mediaType?: 'image' | 'video' }) => ({
      albums: [],
      tags: [],
      years: params?.mediaType === 'video' ? [] : [{ year: 2026, count: 1 }],
      totalImages: params?.mediaType === 'video' ? 0 : 1,
      totalPhotos: 1,
      totalVideos: 0,
    }));
    const fetchImages = vi.fn(async (params: { mediaType?: 'image' | 'video' }) => ({
      total: params.mediaType === 'video' ? 0 : 1,
      offset: 0,
      limit: 40,
      items: [],
      years: [],
    }));

    const store = createGalleryStore({ fetchFilters, fetchImages });
    render(<GalleryView isAdmin={false} store={store} />);
    await flushMicrotasks();

    // Switch to 동영상만 -> refreshes filters with mediaType='video' and shows empty state
    await act(async () => {
      fireEvent.click(screen.getByTestId('filter-media-video'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchFilters).toHaveBeenLastCalledWith({ mediaType: 'video' });
    expect(screen.getByTestId('gallery-empty')).toBeTruthy();

    // Clicking empty-state "필터 초기화" clears mediaType back to null
    const emptyResetBtn = screen
      .getByTestId('gallery-empty')
      .querySelector('button') as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(emptyResetBtn);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(store.getSnapshot().filter.mediaType).toBeNull();
  });

  it('displays dynamic 50 GB storage cap and estimated monthly R2 cost in StorageGauge', () => {
    const fiftyGiB = 50 * 1024 * 1024 * 1024;
    const twentyGiB = 20 * 1024 * 1024 * 1024;
    render(
      <StorageGauge
        loading={false}
        stats={{
          totalImages: 120,
          totalPhotos: 100,
          totalVideos: 20,
          totalDisplayBytes: twentyGiB - 1024,
          totalThumbBytes: 1024,
          totalBytes: twentyGiB,
          freeTierBytes: 10 * 1024 * 1024 * 1024,
          storageCapBytes: fiftyGiB,
          usageRatio: twentyGiB / fiftyGiB,
          pendingUsers: 0,
        }}
      />
    );

    expect(screen.getByTestId('storage-usage-text').textContent).toBe('20.00 GB / 50.00 GB');
    expect(screen.getByTestId('storage-cap-notice').textContent).toContain('50.00 GB');
    expect(screen.getByTestId('storage-cap-notice').textContent).toContain('월 $');
  });
});
