// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import {
  SWIPE_EDGE_RESISTANCE,
  applyEdgeResistance,
  computeEnterOffsetPx,
  createWheelStepController,
  decideSwipeDirection,
  isDragIgnoredTarget,
  isVideoControlBarTarget,
  resolveDragDirection,
} from '../lib/lightboxSwiper';

describe('lightboxSwiper physics & gesture helpers (DC-19)', () => {
  it('locks drag axis only after passing threshold', () => {
    expect(resolveDragDirection(2, 3)).toBeNull();
    expect(resolveDragDirection(10, 4)).toBe('x');
    expect(resolveDragDirection(4, 12)).toBe('y');
  });

  it('applies jaSwiper 1/4 rubber-band resistance only past boundaries', () => {
    expect(applyEdgeResistance(80, true, true)).toBe(80);
    expect(applyEdgeResistance(-80, true, true)).toBe(-80);
    expect(applyEdgeResistance(80, false, true)).toBe(80 * SWIPE_EDGE_RESISTANCE);
    expect(applyEdgeResistance(-80, true, false)).toBe(-80 * SWIPE_EDGE_RESISTANCE);
  });

  it('decides swipe target from distance threshold or flick inertia velocity', () => {
    // Distance exceeded
    expect(
      decideSwipeDirection({
        dx: -120,
        velocityPxPerMs: 0,
        viewportWidth: 400,
        hasPrev: true,
        hasNext: true,
      })
    ).toBe('next');

    // Short slow drag stays
    expect(
      decideSwipeDirection({
        dx: -25,
        velocityPxPerMs: -0.1,
        viewportWidth: 400,
        hasPrev: true,
        hasNext: true,
      })
    ).toBe('stay');

    // Short fast flick advances
    expect(
      decideSwipeDirection({
        dx: -28,
        velocityPxPerMs: -0.6,
        viewportWidth: 400,
        hasPrev: true,
        hasNext: true,
      })
    ).toBe('next');

    // Respects boundary (no prev -> stay)
    expect(
      decideSwipeDirection({
        dx: 160,
        velocityPxPerMs: 0.8,
        viewportWidth: 400,
        hasPrev: false,
        hasNext: true,
      })
    ).toBe('stay');
  });

  it('computes pixel-accurate FLIP enter offsets after 3-slot window shift', () => {
    expect(computeEnterOffsetPx('next', -120, 400)).toBe(280);
    expect(computeEnterOffsetPx('prev', 120, 400)).toBe(-280);
    expect(computeEnterOffsetPx('next', 0, 800)).toBe(800);
    expect(computeEnterOffsetPx('prev', 0, 800)).toBe(-800);
  });

  it('filters macOS trackpad inertia tail and triggers 1 step per swipe gesture', () => {
    const wheel = createWheelStepController();

    // Vertical scroll ignored
    expect(wheel.consume(2, 30, 1000)).toBeNull();

    // First horizontal swipe right -> triggers 'next' once
    expect(wheel.consume(18, 0, 1000)).toBe('next');
    // Ramp-up & inertia tail within same gesture ignored
    expect(wheel.consume(24, 0, 1016)).toBeNull();
    expect(wheel.consume(14, 0, 1032)).toBeNull();
    expect(wheel.consume(8, 0, 1048)).toBeNull();
    expect(wheel.consume(4, 0, 1064)).toBeNull();
    expect(wheel.consume(2, 0, 1250)).toBeNull();

    // Deliberate second swipe after gap -> triggers 'next' again
    expect(wheel.consume(20, 0, 1500)).toBe('next');

    // Opposite direction after ramp guard -> triggers 'prev'
    expect(wheel.consume(-22, 0, 1750)).toBe('prev');
  });

  it('ignores drags on buttons and bottom video control zone, while allowing upper video swipes', () => {
    const container = document.createElement('div');
    const video = document.createElement('video');
    const button = document.createElement('button');
    const img = document.createElement('img');
    container.append(video, button, img);

    expect(isDragIgnoredTarget(button, undefined, container)).toBe(true);
    expect(isDragIgnoredTarget(img, undefined, container)).toBe(false);
    expect(isDragIgnoredTarget(video, undefined, container)).toBe(false);

    video.getBoundingClientRect = () =>
      ({ top: 100, bottom: 500, left: 0, right: 300, width: 300, height: 400 }) as DOMRect;
    // Bottom 64px control zone -> ignored
    expect(isVideoControlBarTarget(video, 470)).toBe(true);
    expect(isVideoControlBarTarget(video, 436)).toBe(true);
    // Upper/middle video surface -> swipeable
    expect(isVideoControlBarTarget(video, 300)).toBe(false);
    expect(isVideoControlBarTarget(img, 470)).toBe(false);
  });
});
