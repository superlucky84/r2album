import { mount, mountCallback, ref } from 'lithent';
import { state } from 'lithent/helper';
import type { ImageItem } from '@/shared/types';
import { formatBytes, formatDateTime, formatDuration } from '@/client/lib/format';
import {
  type DragAxis,
  SWIPE_TRANSITION_MS,
  applyEdgeResistance,
  computeEnterOffsetPx,
  createWheelStepController,
  decideSwipeDirection,
  isDragIgnoredTarget,
  isVideoControlBarTarget,
  resolveDragDirection,
} from '@/client/lib/lightboxSwiper';

export interface LightboxModalProps {
  open: boolean;
  currentIndex: number;
  total: number;
  item: ImageItem | undefined;
  prevItem?: ImageItem;
  nextItem?: ImageItem;
  onClose: () => void;
  onNavigate: (nextIndex: number) => void;
}

const SLIDE_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';

interface PendingEnterAnimation {
  targetIndex: number;
  startOffsetPx: number;
}

export const LightboxModal = mount<LightboxModalProps>((renew, initialProps) => {
  let latestProps = initialProps;
  let previousBodyOverflow: string | null = null;
  let bodyLocked = false;
  let lastRenderedIndex = initialProps.currentIndex;
  let pendingEnter: PendingEnterAnimation | null = null;
  let transitionClearTimer: ReturnType<typeof setTimeout> | null = null;
  let suppressBackdropClickUntil = 0;
  const videoControlsVisible = state<boolean>(true, renew);

  // Active drag state (mutates track DOM transform directly for 60fps zero-re-render dragging)
  let dragging = false;
  let dragAxis: DragAxis = null;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOffsetPx = 0;
  let lastMoveX = 0;
  let lastMoveTime = 0;
  let velocityPxPerMs = 0;
  let mouseListenersBound = false;

  const viewportRef = ref<HTMLDivElement | null>(null);
  const trackRef = ref<HTMLDivElement | null>(null);
  const currentVideoRef = ref<HTMLVideoElement | null>(null);

  const wheelController = createWheelStepController();
  const preloadedUrls = new Set<string>();

  const preloadUrl = (url: string | undefined) => {
    if (!url || preloadedUrls.has(url) || typeof Image === 'undefined') return;
    preloadedUrls.add(url);
    const img = new Image();
    img.src = url;
  };

  const getViewportWidth = (): number => {
    const rectWidth = viewportRef.value?.getBoundingClientRect().width ?? 0;
    if (rectWidth > 0) return rectWidth;
    return typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 400;
  };

  const clearTransitionTimer = () => {
    if (transitionClearTimer !== null) {
      clearTimeout(transitionClearTimer);
      transitionClearTimer = null;
    }
  };

  const resetDragState = () => {
    dragging = false;
    dragAxis = null;
    dragOffsetPx = 0;
    velocityPxPerMs = 0;
  };

  const setTrackTransform = (offsetPx: number, animate: boolean) => {
    const track = trackRef.value;
    if (!track) return;
    clearTransitionTimer();

    if (animate) {
      track.style.transition = `transform ${SWIPE_TRANSITION_MS}ms ${SLIDE_EASING}`;
      track.style.transform = `translate3d(${Math.round(offsetPx)}px, 0, 0)`;
      transitionClearTimer = setTimeout(() => {
        transitionClearTimer = null;
        if (trackRef.value) {
          trackRef.value.style.transition = 'none';
          if (offsetPx === 0) {
            trackRef.value.style.transform = '';
          }
        }
        if (!videoControlsVisible.value) {
          videoControlsVisible.value = true;
          if (currentVideoRef.value) {
            currentVideoRef.value.controls = true;
          }
        }
      }, SWIPE_TRANSITION_MS + 20);
    } else {
      track.style.transition = 'none';
      track.style.transform = offsetPx === 0 ? '' : `translate3d(${Math.round(offsetPx)}px, 0, 0)`;
    }
  };

  const runEnterSlideAnimation = (startOffsetPx: number) => {
    const track = trackRef.value;
    if (!track) return;
    clearTransitionTimer();
    track.style.transition = 'none';
    track.style.transform = `translate3d(${Math.round(startOffsetPx)}px, 0, 0)`;
    // Force style & layout flush so Safari/Chrome register the start transform before transitioning to 0
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      void window.getComputedStyle(track).transform;
    }
    void track.getBoundingClientRect();
    setTrackTransform(0, true);
  };

  const pauseCurrentVideo = () => {
    const vid = currentVideoRef.value;
    if (vid && typeof vid.pause === 'function') {
      try {
        vid.pause();
      } catch {
        // Ignore in non-media environments
      }
    }
  };

  const lockBodyScroll = () => {
    if (bodyLocked || typeof document === 'undefined') return;
    previousBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    bodyLocked = true;
  };

  const unlockBodyScroll = () => {
    if (!bodyLocked || typeof document === 'undefined') return;
    document.body.style.overflow = previousBodyOverflow ?? '';
    previousBodyOverflow = null;
    bodyLocked = false;
  };

  const navigateWithSlide = (direction: 'prev' | 'next', releaseOffsetPx = 0) => {
    const targetIndex =
      direction === 'next' ? latestProps.currentIndex + 1 : latestProps.currentIndex - 1;
    if (targetIndex < 0 || targetIndex >= latestProps.total) {
      setTrackTransform(0, true);
      return;
    }

    pauseCurrentVideo();
    const targetItem = direction === 'next' ? latestProps.nextItem : latestProps.prevItem;
    videoControlsVisible.value = targetItem?.mediaType !== 'video';
    pendingEnter = {
      targetIndex,
      startOffsetPx: computeEnterOffsetPx(direction, releaseOffsetPx, getViewportWidth()),
    };
    latestProps.onNavigate(targetIndex);

    // If parent didn't update currentIndex synchronously (e.g., mocked callback), reset gracefully
    queueMicrotask(() => {
      if (pendingEnter && pendingEnter.targetIndex !== latestProps.currentIndex) {
        pendingEnter = null;
        videoControlsVisible.value = true;
        setTrackTransform(0, true);
      }
    });
  };

  const goPrev = () => {
    if (latestProps.currentIndex > 0) {
      navigateWithSlide('prev', 0);
    }
  };

  const goNext = () => {
    if (latestProps.currentIndex < latestProps.total - 1) {
      navigateWithSlide('next', 0);
    }
  };

  const startDrag = (clientX: number, clientY: number, isTouch: boolean) => {
    clearTransitionTimer();
    dragging = true;
    dragAxis = isTouch ? null : 'x';
    dragStartX = clientX;
    dragStartY = clientY;
    dragOffsetPx = 0;
    lastMoveX = clientX;
    lastMoveTime = Date.now();
    velocityPxPerMs = 0;
    setTrackTransform(0, false);
  };

  const moveDrag = (clientX: number, clientY: number, event?: Event) => {
    if (!dragging) return;
    const rawDx = clientX - dragStartX;
    const rawDy = clientY - dragStartY;

    if (dragAxis === null) {
      dragAxis = resolveDragDirection(rawDx, rawDy);
      if (dragAxis === null) return;
    }
    if (dragAxis === 'y') return;

    if (event && event.cancelable) {
      event.preventDefault();
    }

    const now = Date.now();
    const dt = now - lastMoveTime;
    if (dt > 0) {
      const instantVelocity = (clientX - lastMoveX) / dt;
      velocityPxPerMs = velocityPxPerMs * 0.4 + instantVelocity * 0.6;
      lastMoveX = clientX;
      lastMoveTime = now;
    }

    const hasPrev = latestProps.currentIndex > 0;
    const hasNext = latestProps.currentIndex < latestProps.total - 1;
    dragOffsetPx = applyEdgeResistance(rawDx, hasPrev, hasNext);
    setTrackTransform(dragOffsetPx, false);
  };

  const finishDrag = (endClientX?: number, endClientY?: number) => {
    if (!dragging) return;
    dragging = false;

    const hasPrev = latestProps.currentIndex > 0;
    const hasNext = latestProps.currentIndex < latestProps.total - 1;

    // Support synthetic touchStart -> touchEnd without intermediate touchMove
    if (dragOffsetPx === 0 && typeof endClientX === 'number' && typeof endClientY === 'number') {
      const rawDx = endClientX - dragStartX;
      const rawDy = endClientY - dragStartY;
      const resolved = dragAxis ?? resolveDragDirection(rawDx, rawDy, 1);
      if (resolved === 'x') {
        dragAxis = 'x';
        dragOffsetPx = applyEdgeResistance(rawDx, hasPrev, hasNext);
      }
    }

    const axis = dragAxis;
    const finalOffset = dragOffsetPx;
    const finalVel = Date.now() - lastMoveTime > 120 ? 0 : velocityPxPerMs;
    dragAxis = null;
    dragOffsetPx = 0;
    velocityPxPerMs = 0;

    if (Math.abs(finalOffset) > 4) {
      suppressBackdropClickUntil = Date.now() + 250;
      if (typeof window !== 'undefined') {
        const suppressClickOnce = (ev: MouseEvent) => {
          ev.preventDefault();
          ev.stopPropagation();
        };
        window.addEventListener('click', suppressClickOnce, { capture: true, once: true });
        setTimeout(() => {
          window.removeEventListener('click', suppressClickOnce, { capture: true });
        }, 250);
      }
    }

    if (axis !== 'x') {
      setTrackTransform(0, true);
      return;
    }

    const action = decideSwipeDirection({
      dx: finalOffset,
      velocityPxPerMs: finalVel,
      viewportWidth: getViewportWidth(),
      hasPrev,
      hasNext,
    });

    if (action === 'next' || action === 'prev') {
      navigateWithSlide(action, finalOffset);
    } else {
      setTrackTransform(0, true);
    }
  };

  const handleTouchStart = (e: TouchEvent) => {
    if (!latestProps.open || e.touches.length !== 1) return;
    const touch = e.touches[0];
    if (!touch) return;
    if (isDragIgnoredTarget(e.target) || isVideoControlBarTarget(e.target, touch.clientY)) return;
    startDrag(touch.clientX, touch.clientY, true);
  };

  const handleTouchMove = (e: TouchEvent) => {
    if (!dragging) return;
    const touch = e.touches[0];
    if (!touch) return;
    moveDrag(touch.clientX, touch.clientY, e);
  };

  const handleTouchEnd = (e: TouchEvent) => {
    if (!dragging) return;
    const touch = e.changedTouches?.[0];
    finishDrag(touch?.clientX, touch?.clientY);
  };

  const handleTouchCancel = () => {
    if (!dragging) return;
    dragging = false;
    dragAxis = null;
    dragOffsetPx = 0;
    setTrackTransform(0, true);
  };

  const handleWindowMouseMove = (e: MouseEvent) => {
    moveDrag(e.clientX, e.clientY, e);
  };

  const detachMouseListeners = () => {
    if (!mouseListenersBound || typeof window === 'undefined') return;
    mouseListenersBound = false;
    window.removeEventListener('mousemove', handleWindowMouseMove);
    window.removeEventListener('mouseup', handleWindowMouseUp);
  };

  const handleWindowMouseUp = (e: MouseEvent) => {
    detachMouseListeners();
    finishDrag(e.clientX, e.clientY);
  };

  const handleMouseDown = (e: MouseEvent) => {
    if (!latestProps.open || e.button !== 0) return;
    if (isDragIgnoredTarget(e.target) || isVideoControlBarTarget(e.target, e.clientY)) return;
    const targetEl = e.target as Partial<Element> | null;
    const startedOnVideo = Boolean(
      targetEl && typeof targetEl.closest === 'function' && targetEl.closest('video')
    );
    if (!startedOnVideo) {
      e.preventDefault();
    }
    startDrag(e.clientX, e.clientY, startedOnVideo);
    if (!mouseListenersBound && typeof window !== 'undefined') {
      mouseListenersBound = true;
      window.addEventListener('mousemove', handleWindowMouseMove);
      window.addEventListener('mouseup', handleWindowMouseUp);
    }
  };

  const handleWheel = (e: WheelEvent) => {
    if (!latestProps.open || dragging) return;
    if (isDragIgnoredTarget(e.target, 'input, select, textarea, [data-swiper-ignore]')) return;
    const step = wheelController.consume(e.deltaX, e.deltaY);
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && e.cancelable) {
      e.preventDefault();
    }
    if (step === 'next') {
      goNext();
    } else if (step === 'prev') {
      goPrev();
    }
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (!latestProps.open) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      latestProps.onClose();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      goPrev();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      goNext();
    }
  };

  mountCallback(() => {
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      detachMouseListeners();
      clearTransitionTimer();
      wheelController.reset();
      unlockBodyScroll();
    };
  });

  const renderSlideContent = (
    slideItem: ImageItem | undefined,
    slot: 'prev' | 'current' | 'next'
  ) => {
    if (!slideItem) {
      if (slot !== 'current') {
        return <div class="h-full w-full" aria-hidden="true" />;
      }
      return (
        <div
          data-testid="lightbox-loading"
          class="flex items-center gap-2 text-sm text-neutral-400"
        >
          <span class="h-2.5 w-2.5 rounded-full bg-neutral-400 animate-pulse" />
          <span>미디어 정보를 불러오는 중...</span>
        </div>
      );
    }

    if (slideItem.mediaType === 'video') {
      const hasDims = slideItem.width > 0 && slideItem.height > 0;
      const mediaDimProps = hasDims
        ? {
            width: slideItem.width,
            height: slideItem.height,
            style: { aspectRatio: `${slideItem.width} / ${slideItem.height}` },
          }
        : {};

      // Traffic optimization (DC-19): neighbor slots render lightweight WebP poster only;
      // only the active current slot mounts `<video>` for Range streaming.
      if (slot !== 'current') {
        return (
          <div class="relative flex max-h-full max-w-full items-center justify-center">
            <img
              key={`${slot}-poster-${slideItem.id}`}
              data-testid={`lightbox-slide-${slot}-video-poster`}
              src={slideItem.thumbUrl}
              alt={slideItem.caption || '동영상 썸네일'}
              draggable={false}
              {...mediaDimProps}
              class="h-auto max-h-full w-auto max-w-full select-none rounded-lg bg-black object-contain opacity-90 shadow-2xl"
            />
            <span class="pointer-events-none absolute flex h-12 w-12 items-center justify-center rounded-full bg-black/70 text-lg text-white backdrop-blur-xs">
              ▶
            </span>
          </div>
        );
      }

      const showControls = videoControlsVisible.value;
      return (
        <div
          key={`current-video-wrap-${slideItem.id}`}
          class="relative flex max-h-full max-w-full items-center justify-center"
        >
          <video
            key={`current-video-${slideItem.id}`}
            ref={currentVideoRef}
            data-testid="lightbox-video"
            src={slideItem.displayUrl}
            poster={slideItem.thumbUrl}
            {...(showControls ? { controls: true } : {})}
            playsInline
            preload="metadata"
            {...mediaDimProps}
            class="h-auto max-h-full w-auto max-w-full rounded-lg bg-black object-contain shadow-2xl"
          />
          <span
            aria-hidden="true"
            class={
              showControls
                ? 'hidden'
                : 'pointer-events-none absolute flex h-12 w-12 items-center justify-center rounded-full bg-black/70 text-lg text-white backdrop-blur-xs'
            }
          >
            ▶
          </span>
        </div>
      );
    }

    return (
      <img
        key={`${slot}-img-${slideItem.id}`}
        data-testid={slot === 'current' ? 'lightbox-image' : `lightbox-slide-${slot}`}
        src={slideItem.displayUrl}
        alt={slideItem.caption || '상세 사진'}
        draggable={false}
        class="max-h-full max-w-full select-none rounded-lg object-contain shadow-2xl"
      />
    );
  };

  return (props) => {
    const indexChanged = props.currentIndex !== lastRenderedIndex;
    latestProps = props;

    if (!props.open) {
      unlockBodyScroll();
      clearTransitionTimer();
      detachMouseListeners();
      resetDragState();
      wheelController.reset();
      preloadedUrls.clear();
      pendingEnter = null;
      if (!videoControlsVisible.value) {
        videoControlsVisible.value = true;
      }
      lastRenderedIndex = props.currentIndex;
      return null;
    }

    lockBodyScroll();
    preloadUrl(
      props.nextItem?.mediaType === 'video' ? props.nextItem.thumbUrl : props.nextItem?.displayUrl
    );
    preloadUrl(
      props.prevItem?.mediaType === 'video' ? props.prevItem.thumbUrl : props.prevItem?.displayUrl
    );

    if (indexChanged) {
      lastRenderedIndex = props.currentIndex;
      if (pendingEnter && pendingEnter.targetIndex === props.currentIndex) {
        const startOffset = pendingEnter.startOffsetPx;
        pendingEnter = null;
        queueMicrotask(() => {
          runEnterSlideAnimation(startOffset);
        });
      } else {
        pendingEnter = null;
        queueMicrotask(() => {
          setTrackTransform(0, false);
        });
      }
    }

    const hasPrev = props.currentIndex > 0;
    const hasNext = props.currentIndex < props.total - 1;
    const item = props.item;

    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-label="사진 상세 보기"
        data-testid="lightbox-modal"
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
        onWheel={handleWheel}
        class="fixed inset-0 z-50 flex flex-col bg-black/95 text-white backdrop-blur-sm"
      >
        {/* Top bar */}
        <div class="flex items-center justify-between border-b border-neutral-800/80 px-4 py-3 sm:px-6">
          <span data-testid="lightbox-counter" class="text-sm font-medium text-neutral-300">
            {props.currentIndex + 1} / {props.total.toLocaleString()}
          </span>
          <button
            type="button"
            data-testid="lightbox-close"
            onClick={() => latestProps.onClose()}
            class="rounded-lg border border-neutral-700 bg-neutral-900 px-3 py-1.5 text-xs font-medium text-neutral-200 transition hover:bg-neutral-800 hover:text-white"
          >
            닫기 (ESC)
          </button>
        </div>

        {/* 3-slot Swiper Viewport (DC-19) */}
        <div
          ref={viewportRef}
          data-testid="lightbox-viewport"
          onMouseDown={handleMouseDown}
          onClick={(e: Event) => {
            if (Date.now() < suppressBackdropClickUntil) return;
            const target = e.target as HTMLElement | null;
            if (target?.dataset?.lightboxBackdrop === 'true') {
              latestProps.onClose();
            }
          }}
          class="relative min-h-0 flex-1 touch-pan-y overflow-hidden select-none"
        >
          <button
            type="button"
            aria-label="이전 사진"
            disabled={!hasPrev}
            data-testid="lightbox-prev"
            onClick={goPrev}
            class="absolute top-1/2 left-3 z-20 -translate-y-1/2 rounded-full border border-neutral-700/80 bg-black/70 px-3.5 py-2.5 text-lg text-white transition hover:bg-neutral-800 disabled:cursor-not-allowed disabled:opacity-25 sm:left-6"
          >
            ‹
          </button>

          <div
            ref={trackRef}
            data-testid="lightbox-swiper-track"
            class="relative -left-full flex h-full w-full will-change-transform"
          >
            <div
              data-testid="lightbox-slot-prev"
              data-lightbox-backdrop="true"
              aria-hidden="true"
              class="flex h-full w-full shrink-0 items-center justify-center p-4 sm:p-8"
            >
              {[renderSlideContent(hasPrev ? props.prevItem : undefined, 'prev')]}
            </div>

            <div
              data-testid="lightbox-slot-current"
              data-lightbox-backdrop="true"
              class="flex h-full w-full shrink-0 items-center justify-center p-4 sm:p-8"
            >
              {[renderSlideContent(item, 'current')]}
            </div>

            <div
              data-testid="lightbox-slot-next"
              data-lightbox-backdrop="true"
              aria-hidden="true"
              class="flex h-full w-full shrink-0 items-center justify-center p-4 sm:p-8"
            >
              {[renderSlideContent(hasNext ? props.nextItem : undefined, 'next')]}
            </div>
          </div>

          <button
            type="button"
            aria-label="다음 사진"
            disabled={!hasNext}
            data-testid="lightbox-next"
            onClick={goNext}
            class="absolute top-1/2 right-3 z-20 -translate-y-1/2 rounded-full border border-neutral-700/80 bg-black/70 px-3.5 py-2.5 text-lg text-white transition hover:bg-neutral-800 disabled:cursor-not-allowed disabled:opacity-25 sm:right-6"
          >
            ›
          </button>
        </div>

        {/* Metadata footer */}
        {item && (
          <div
            data-testid="lightbox-meta"
            class="border-t border-neutral-800/80 bg-neutral-950/90 px-4 py-3.5 sm:px-6"
          >
            <div class="mx-auto flex max-w-5xl flex-wrap items-start justify-between gap-3">
              <div class="min-w-0 flex-1 space-y-1">
                {item.caption && (
                  <p data-testid="lightbox-caption" class="text-sm font-medium text-white">
                    {item.caption}
                  </p>
                )}
                <div class="flex flex-wrap items-center gap-2 text-xs text-neutral-400">
                  <span>
                    {item.hasExifDate ? '촬영일' : '업로드일'}: {formatDateTime(item.takenAt)}
                  </span>
                  {item.hasExifDate && (
                    <span class="text-neutral-500">
                      (업로드: {formatDateTime(item.uploadedAt)})
                    </span>
                  )}
                  <span class="text-neutral-500">
                    {item.width}×{item.height}
                  </span>
                  {item.mediaType === 'video' && item.durationMs > 0 && (
                    <span data-testid="lightbox-duration" class="text-neutral-400">
                      동영상 {formatDuration(item.durationMs)}
                    </span>
                  )}
                  {item.mediaType === 'video' && (item.sizeBytes ?? 0) > 0 && (
                    <span data-testid="lightbox-size" class="text-neutral-400">
                      {formatBytes(item.sizeBytes!)}
                    </span>
                  )}
                </div>
              </div>

              <div class="flex flex-wrap items-center gap-1.5 text-xs">
                <span class="rounded-md bg-neutral-800 px-2.5 py-1 text-neutral-200">
                  {item.albumName ?? '미분류'}
                </span>
                {item.tags.map((tag) => (
                  <span
                    key={tag}
                    class="rounded-md border border-sky-800/50 bg-sky-950/80 px-2.5 py-1 text-sky-300"
                  >
                    #{tag}
                  </span>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    );
  };
});
