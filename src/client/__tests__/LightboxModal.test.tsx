// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount } from 'lithent';
import { state } from 'lithent/helper';
import { act, cleanup, render } from 'lithent/test';
import { fireEvent, screen } from '@testing-library/dom';
import type { ImageItem } from '@/shared/types';
import { LightboxModal } from '../components/LightboxModal';

afterEach(() => {
  cleanup();
  document.body.style.overflow = '';
  vi.restoreAllMocks();
});

const ITEMS: ImageItem[] = [
  {
    id: 'img-0',
    mediaType: 'image',
    durationMs: 0,
    albumId: 'alb-1',
    albumName: '제주 여행',
    caption: '협재 해변',
    tags: ['바다', '가족'],
    takenAt: new Date(2026, 4, 10, 14, 30).getTime(),
    hasExifDate: true,
    uploadedAt: new Date(2026, 4, 10, 15, 0).getTime(),
    width: 2048,
    height: 1536,
    thumbUrl: '/api/media/thumb/img-0',
    displayUrl: '/api/media/display/img-0',
  },
  {
    id: 'img-1',
    mediaType: 'image',
    durationMs: 0,
    albumId: null,
    albumName: null,
    caption: '한라산',
    tags: ['등산'],
    takenAt: new Date(2026, 4, 11, 10, 0).getTime(),
    hasExifDate: false,
    uploadedAt: new Date(2026, 4, 11, 10, 0).getTime(),
    width: 1536,
    height: 2048,
    thumbUrl: '/api/media/thumb/img-1',
    displayUrl: '/api/media/display/img-1',
  },
];

describe('LightboxModal component', () => {
  it('renders high-res display WebP, metadata, preloads adjacent image, handles keyboard/swipe & unlocks body scroll', async () => {
    const preloaded: string[] = [];
    vi.stubGlobal(
      'Image',
      class {
        set src(val: string) {
          preloaded.push(val);
        }
      }
    );

    const onClose = vi.fn();
    const onNavigate = vi.fn();

    render(
      <LightboxModal
        open={true}
        currentIndex={0}
        total={2}
        item={ITEMS[0]}
        nextItem={ITEMS[1]}
        onClose={onClose}
        onNavigate={onNavigate}
      />
    );

    const img = screen.getByTestId('lightbox-image') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('/api/media/display/img-0');
    expect(screen.getByTestId('lightbox-counter').textContent).toBe('1 / 2');
    expect(screen.getByTestId('lightbox-caption').textContent).toBe('협재 해변');
    expect(screen.getByTestId('lightbox-meta').textContent).toContain('제주 여행');
    expect(screen.getByTestId('lightbox-meta').textContent).toContain('#바다');

    // Adjacent image preloaded
    expect(preloaded).toContain('/api/media/display/img-1');

    // Body scroll locked while open
    expect(document.body.style.overflow).toBe('hidden');

    // Boundary check at index 0: prev disabled, ArrowLeft ignored
    expect((screen.getByTestId('lightbox-prev') as HTMLButtonElement).disabled).toBe(true);
    await act(() => {
      fireEvent.keyDown(window, { key: 'ArrowLeft' });
    });
    expect(onNavigate).not.toHaveBeenCalled();

    // ArrowRight navigates to next
    await act(() => {
      fireEvent.keyDown(window, { key: 'ArrowRight' });
    });
    expect(onNavigate).toHaveBeenCalledWith(1);

    // Touch swipe left navigates to next
    const dialog = screen.getByTestId('lightbox-modal');
    await act(() => {
      fireEvent.touchStart(dialog, { touches: [{ clientX: 250, clientY: 100 }] });
      fireEvent.touchEnd(dialog, { changedTouches: [{ clientX: 120, clientY: 105 }] });
    });
    expect(onNavigate).toHaveBeenCalledTimes(2);

    // Escape closes modal
    await act(() => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Unmount restores body scroll
    cleanup();
    expect(document.body.style.overflow).toBe('');
    vi.unstubAllGlobals();
  });

  it('renders 3-slot track, supports live drag/wheel navigation, shows video poster in neighbor slot, and protects video controls from drag', async () => {
    const videoItem: ImageItem = {
      id: 'vid-2',
      mediaType: 'video',
      durationMs: 95_000,
      albumId: null,
      albumName: null,
      caption: '파도 영상',
      tags: ['바다'],
      takenAt: new Date(2026, 4, 12, 9, 0).getTime(),
      hasExifDate: true,
      uploadedAt: new Date(2026, 4, 12, 9, 5).getTime(),
      width: 960,
      height: 540,
      sizeBytes: 12_582_912, // 12 MB
      thumbUrl: '/api/media/thumb/vid-2',
      displayUrl: '/api/media/video/vid-2',
    };

    const onNavigate = vi.fn();

    render(
      <LightboxModal
        open={true}
        currentIndex={1}
        total={3}
        prevItem={ITEMS[0]}
        item={ITEMS[1]}
        nextItem={videoItem}
        onClose={vi.fn()}
        onNavigate={onNavigate}
      />
    );

    // 3-slot structure present; neighbor video uses lightweight poster instead of <video>
    expect(screen.getByTestId('lightbox-swiper-track')).toBeTruthy();
    expect(screen.getByTestId('lightbox-slide-prev').getAttribute('src')).toBe(
      '/api/media/display/img-0'
    );
    expect(screen.getByTestId('lightbox-slide-next-video-poster').getAttribute('src')).toBe(
      '/api/media/thumb/vid-2'
    );
    expect(screen.queryByTestId('lightbox-video')).toBeNull();

    // Live drag moves track transform directly by pure delta px (no stacked -100% translate)
    const modal = screen.getByTestId('lightbox-modal');
    const track = screen.getByTestId('lightbox-swiper-track') as HTMLDivElement;
    expect(track.className).toContain('-left-full');
    expect(track.className).not.toContain('-translate-x-full');
    await act(() => {
      fireEvent.touchStart(modal, { touches: [{ clientX: 200, clientY: 100 }] });
      fireEvent.touchMove(modal, { touches: [{ clientX: 160, clientY: 102 }] });
    });
    expect(track.style.transform).toBe('translate3d(-40px, 0, 0)');

    // Short slow release snaps back without navigating
    await act(() => {
      fireEvent.touchEnd(modal, { changedTouches: [{ clientX: 185, clientY: 102 }] });
    });
    expect(onNavigate).not.toHaveBeenCalled();

    // Trackpad horizontal wheel navigates once and ignores inertia tail
    await act(() => {
      fireEvent.wheel(modal, { deltaX: 25, deltaY: 0 });
      fireEvent.wheel(modal, { deltaX: 15, deltaY: 0 });
      fireEvent.wheel(modal, { deltaX: 8, deltaY: 0 });
    });
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith(2);

    // When current slot is video, `<video>` mounts and touchStart on `<video>` does not start swipe
    cleanup();
    const onNavVideo = vi.fn();
    render(
      <LightboxModal
        open={true}
        currentIndex={2}
        total={3}
        prevItem={ITEMS[1]}
        item={videoItem}
        onClose={vi.fn()}
        onNavigate={onNavVideo}
      />
    );

    const videoEl = screen.getByTestId('lightbox-video') as HTMLVideoElement;
    expect(videoEl.getAttribute('src')).toBe('/api/media/video/vid-2');
    expect(videoEl.getAttribute('width')).toBe('960');
    expect(videoEl.getAttribute('height')).toBe('540');
    expect(videoEl.controls).toBe(true);
    expect(screen.getByTestId('lightbox-duration').textContent).toContain('1:35');
    expect(screen.getByTestId('lightbox-size').textContent).toContain('12.0 MB');

    videoEl.getBoundingClientRect = () =>
      ({ top: 100, bottom: 500, left: 0, right: 360, width: 360, height: 400 }) as DOMRect;

    // Drag inside bottom 64px native control bar is ignored
    await act(() => {
      fireEvent.touchStart(videoEl, { touches: [{ clientX: 100, clientY: 480 }] });
      fireEvent.touchEnd(videoEl, { changedTouches: [{ clientX: 260, clientY: 480 }] });
    });
    expect(onNavVideo).not.toHaveBeenCalled();

    // Swipe on upper/middle video frame navigates cleanly
    await act(() => {
      fireEvent.touchStart(videoEl, { touches: [{ clientX: 100, clientY: 250 }] });
      fireEvent.touchEnd(videoEl, { changedTouches: [{ clientX: 260, clientY: 252 }] });
    });
    expect(onNavVideo).toHaveBeenCalledWith(1);
  });

  it('recovers wheel navigation after closing mid-drag and remounts video element on video-to-video navigation', async () => {
    const vid1: ImageItem = {
      id: 'vid-a',
      mediaType: 'video',
      durationMs: 30_000,
      albumId: null,
      albumName: null,
      caption: 'Video A',
      tags: [],
      takenAt: 1_710_000_000_000,
      hasExifDate: true,
      uploadedAt: 1_710_000_000_000,
      width: 960,
      height: 540,
      thumbUrl: '/api/media/thumb/vid-a',
      displayUrl: '/api/media/video/vid-a',
    };
    const vid2: ImageItem = {
      ...vid1,
      id: 'vid-b',
      caption: 'Video B',
      thumbUrl: '/api/media/thumb/vid-b',
      displayUrl: '/api/media/video/vid-b',
    };

    const onNavigate = vi.fn();
    let setModalState!: (next: { open: boolean; index: number }) => void;

    const Harness = mount((renew) => {
      const modalState = state({ open: true, index: 0 }, renew);
      setModalState = (next) => {
        modalState.value = next;
      };
      return () => {
        const idx = modalState.value.index;
        return (
          <LightboxModal
            open={modalState.value.open}
            currentIndex={idx}
            total={2}
            prevItem={idx === 1 ? vid1 : undefined}
            item={idx === 0 ? vid1 : vid2}
            nextItem={idx === 0 ? vid2 : undefined}
            onClose={vi.fn()}
            onNavigate={onNavigate}
          />
        );
      };
    });

    render(<Harness />);

    const firstVideoNode = screen.getByTestId('lightbox-video');
    const modal = screen.getByTestId('lightbox-modal');

    // Start dragging on backdrop, then close without touchEnd
    await act(() => {
      fireEvent.touchStart(modal, { touches: [{ clientX: 200, clientY: 100 }] });
      fireEvent.touchMove(modal, { touches: [{ clientX: 150, clientY: 100 }] });
    });

    await act(() => {
      setModalState({ open: false, index: 0 });
    });

    // Reopen on vid2 -> fresh `<video>` element mounted and wheel works (drag state was reset)
    await act(() => {
      setModalState({ open: true, index: 1 });
    });

    const secondVideoNode = screen.getByTestId('lightbox-video');
    expect(secondVideoNode).not.toBe(firstVideoNode);
    expect(secondVideoNode.getAttribute('src')).toBe('/api/media/video/vid-b');

    await act(() => {
      fireEvent.wheel(screen.getByTestId('lightbox-modal'), { deltaX: -25, deltaY: 0 });
    });
    expect(onNavigate).toHaveBeenCalledWith(0);
  });
});
