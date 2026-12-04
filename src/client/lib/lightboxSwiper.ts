/**
 * Lightweight 3-slot swiper physics & gesture utilities ported from jaSwiper's
 * core drag, edge resistance, inertia flick, dragIgnoreSelector, and macOS trackpad
 * horizontal wheel step-detection mechanics (DC-19).
 */

export const SWIPE_DISTANCE_RATIO = 0.2;
export const SWIPE_MIN_DISTANCE_PX = 40;
export const SWIPE_MAX_DISTANCE_THRESHOLD_PX = 110;
export const SWIPE_FLICK_VELOCITY_PX_PER_MS = 0.35;
export const SWIPE_FLICK_MIN_DISTANCE_PX = 18;
export const SWIPE_EDGE_RESISTANCE = 0.25; // jaSwiper dx / 4 rubber-band factor
export const SWIPE_TRANSITION_MS = 280;
export const SWIPE_DIRECTION_LOCK_PX = 6;

// Trackpad / wheel step detection constants (ported from jaSwiper)
export const WHEEL_SMOOTHING_TIME = 40;
export const WHEEL_MIN_SPEED = 6;
export const WHEEL_INTENT_RATIO = 1.7;
export const WHEEL_GESTURE_GAP = 150;
export const WHEEL_RAMP_GUARD = 200;

export const DEFAULT_DRAG_IGNORE_SELECTOR =
  'button, input, select, textarea, a, [data-swiper-ignore]';
export const VIDEO_CONTROLS_BOTTOM_PX = 64;

export type DragAxis = 'x' | 'y' | null;
export type SwipeAction = 'prev' | 'next' | 'stay';

/**
 * Locks a touch/pointer gesture to horizontal ('x') or vertical ('y') once movement
 * exceeds `lockThresholdPx`.
 */
export function resolveDragDirection(
  dx: number,
  dy: number,
  lockThresholdPx: number = SWIPE_DIRECTION_LOCK_PX
): DragAxis {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (absX < lockThresholdPx && absY < lockThresholdPx) {
    return null;
  }
  return absX >= absY ? 'x' : 'y';
}

/**
 * Applies jaSwiper's 1/4 rubber-band resistance when dragging past the first or last slide.
 */
export function applyEdgeResistance(rawDx: number, hasPrev: boolean, hasNext: boolean): number {
  if (rawDx > 0 && !hasPrev) {
    return rawDx * SWIPE_EDGE_RESISTANCE;
  }
  if (rawDx < 0 && !hasNext) {
    return rawDx * SWIPE_EDGE_RESISTANCE;
  }
  return rawDx;
}

/**
 * Decides whether releasing a horizontal drag should snap to previous, next, or stay.
 * Considers both distance threshold (viewportWidth * 20% clamped to 40px..110px) and
 * instantaneous flick velocity (inertia).
 */
export function decideSwipeDirection(params: {
  dx: number;
  velocityPxPerMs: number;
  viewportWidth: number;
  hasPrev: boolean;
  hasNext: boolean;
}): SwipeAction {
  const { dx, velocityPxPerMs, viewportWidth, hasPrev, hasNext } = params;
  const safeWidth = viewportWidth > 0 ? viewportWidth : 400;
  const distanceThreshold = Math.max(
    SWIPE_MIN_DISTANCE_PX,
    Math.min(SWIPE_MAX_DISTANCE_THRESHOLD_PX, safeWidth * SWIPE_DISTANCE_RATIO)
  );

  const absDx = Math.abs(dx);
  const absVel = Math.abs(velocityPxPerMs);
  const isFlick =
    absVel >= SWIPE_FLICK_VELOCITY_PX_PER_MS &&
    absDx >= SWIPE_FLICK_MIN_DISTANCE_PX &&
    Math.sign(velocityPxPerMs) === Math.sign(dx);

  if (dx < 0 && hasNext && (absDx >= distanceThreshold || isFlick)) {
    return 'next';
  }
  if (dx > 0 && hasPrev && (absDx >= distanceThreshold || isFlick)) {
    return 'prev';
  }
  return 'stay';
}

/**
 * Computes the FLIP starting offset (in px relative to resting -100% track center)
 * right after `onNavigate` shifts the 3-slot window [prev, current, next], so the
 * newly centered slide glides smoothly from its exact pre-release pixel coordinate.
 */
export function computeEnterOffsetPx(
  direction: 'prev' | 'next',
  releaseOffsetPx: number,
  viewportWidth: number
): number {
  const safeWidth = viewportWidth > 0 ? viewportWidth : 400;
  return direction === 'next' ? safeWidth + releaseOffsetPx : -safeWidth + releaseOffsetPx;
}

/**
 * Checks if a gesture started inside an interactive control (such as `<video>` scrub bar
 * or navigation buttons) that should preserve native behavior instead of starting a swipe.
 */
export function isDragIgnoredTarget(
  target: EventTarget | null,
  selector: string = DEFAULT_DRAG_IGNORE_SELECTOR,
  boundary?: Element | null
): boolean {
  if (!selector || !target || typeof target !== 'object') return false;
  const maybeNode = target as Partial<Node> & { parentElement?: Element | null };
  const element =
    maybeNode.nodeType === 1 ? (target as Element) : (maybeNode.parentElement ?? null);
  if (!element || typeof element.closest !== 'function') return false;
  const match = element.closest(selector);
  if (!match) return false;
  if (boundary && typeof boundary.contains === 'function') {
    return boundary.contains(match);
  }
  return true;
}

/**
 * Returns true when a touch/pointer starts inside the bottom native control bar zone
 * of a `<video>` element (~64px), allowing native scrubbing & play/fullscreen controls
 * while keeping the upper/middle video surface swipeable like photos.
 */
export function isVideoControlBarTarget(
  target: EventTarget | null,
  clientY: number,
  bottomZonePx: number = VIDEO_CONTROLS_BOTTOM_PX
): boolean {
  if (!target || typeof target !== 'object') return false;
  const maybeNode = target as Partial<Node> & { parentElement?: Element | null };
  const element =
    maybeNode.nodeType === 1 ? (target as Element) : (maybeNode.parentElement ?? null);
  if (!element || typeof element.closest !== 'function') return false;
  const videoEl = element.closest('video');
  if (!videoEl || typeof videoEl.getBoundingClientRect !== 'function') return false;
  const rect = videoEl.getBoundingClientRect();
  if (rect.height <= 0) return false;
  const effectiveZone = Math.min(bottomZonePx, rect.height * 0.4);
  return rect.bottom - clientY <= effectiveZone;
}

interface WheelFlowState {
  time: number;
  value: number;
  direction: 1 | -1;
  floor: number;
  peak: number;
}

export interface WheelStepController {
  /**
   * Evaluates a wheel event and returns `'next'` (deltaX > 0), `'prev'` (deltaX < 0),
   * or `null` if the event is vertical scroll, inertia decay, or ramp-up guard.
   */
  consume: (deltaX: number, deltaY: number, now?: number) => 'prev' | 'next' | null;
  reset: () => void;
}

/**
 * Creates a horizontal trackpad/wheel step detector ported from jaSwiper's `handleWheelStep`.
 * Uses exponential time smoothing + floor/peak ratio to guarantee 1 swipe gesture = 1 slide,
 * ignoring macOS inertial tail while immediately detecting a deliberate second swipe.
 */
export function createWheelStepController(options?: { rampGuardMs?: number }): WheelStepController {
  const rampGuardMs = options?.rampGuardMs ?? WHEEL_RAMP_GUARD;
  let flow: WheelFlowState | null = null;
  let lastTriggerTime = -Infinity;

  const consume = (
    deltaX: number,
    deltaY: number,
    now: number = Date.now()
  ): 'prev' | 'next' | null => {
    if (Math.abs(deltaX) <= Math.abs(deltaY) || deltaX === 0) {
      return null;
    }

    const isContinued = flow !== null && now - flow.time <= WHEEL_GESTURE_GAP;
    const decayed = isContinued
      ? flow!.value * Math.exp((flow!.time - now) / WHEEL_SMOOTHING_TIME)
      : 0;
    const value = decayed + deltaX;
    const speed = Math.abs(value);
    const direction: 1 | -1 = value > 0 ? 1 : -1;
    const isSameFlow = isContinued && flow !== null && direction === flow.direction;

    let floor = isSameFlow ? flow!.floor : 0;
    let peak = isSameFlow ? flow!.peak : Infinity;
    const isIntent =
      speed >= WHEEL_MIN_SPEED && floor < peak && speed >= floor * WHEEL_INTENT_RATIO;

    if (isIntent || speed > peak) {
      peak = speed;
      floor = speed;
    } else {
      floor = Math.min(floor, speed);
    }

    flow = { time: now, value, direction, floor, peak };

    if (!isIntent) return null;
    if (now - lastTriggerTime < rampGuardMs) return null;

    lastTriggerTime = now;
    return direction > 0 ? 'next' : 'prev';
  };

  const reset = () => {
    flow = null;
    lastTriggerTime = -Infinity;
  };

  return { consume, reset };
}
