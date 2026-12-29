import { useEffect, useState } from 'react';

/**
 * How much the interface animates (styles.css, "Motion"): `full`, `light` (short entrances
 * only, for computers with little memory) or `off`. `auto` picks one for this computer.
 */
export type MotionPreference = 'auto' | 'full' | 'light' | 'off';
export type MotionLevel = 'full' | 'light' | 'off';

const reducedQuery = '(prefers-reduced-motion: reduce)';

/** What this computer can take, as far as the browser says. */
export interface DeviceHints {
  /** The system asks for less motion. */
  reduced: boolean;
  /** `navigator.deviceMemory` (GB, rounded down and capped at 8), when the browser tells. */
  memory?: number;
  /** `navigator.hardwareConcurrency`. */
  cores?: number;
}

export function deviceHints(): DeviceHints {
  const nav =
    typeof navigator === 'undefined'
      ? undefined
      : (navigator as Navigator & { deviceMemory?: number });
  return {
    reduced: typeof matchMedia === 'function' && matchMedia(reducedQuery).matches,
    memory: typeof nav?.deviceMemory === 'number' ? nav.deviceMemory : undefined,
    cores: typeof nav?.hardwareConcurrency === 'number' ? nav.hardwareConcurrency : undefined,
  };
}

/**
 * The level for a preference: the system's "reduce motion" always wins (off); `auto` is light
 * with 4 GB of memory or less, or 4 cores or fewer, and full otherwise.
 */
export function motionLevel(preference: MotionPreference, hints: DeviceHints): MotionLevel {
  if (hints.reduced) return 'off';
  if (preference !== 'auto') return preference;
  const lowMemory = hints.memory !== undefined && hints.memory <= 4;
  const fewCores = hints.cores !== undefined && hints.cores <= 4;
  return lowMemory || fewCores ? 'light' : 'full';
}

/** Apply a preference to <html data-motion>, following the system's "reduce motion". */
export function useAppliedMotion(preference: MotionPreference): MotionLevel {
  const [hints, setHints] = useState(deviceHints);
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const media = matchMedia(reducedQuery);
    const onChange = () => setHints(deviceHints());
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);
  const level = motionLevel(preference, hints);
  useEffect(() => {
    document.documentElement.dataset.motion = level;
  }, [level]);
  return level;
}

/** `smooth`, unless motion is off here (then scrolling jumps). */
export function scrollBehavior(): ScrollBehavior {
  const off =
    (typeof document !== 'undefined' && document.documentElement.dataset.motion === 'off') ||
    (typeof matchMedia === 'function' && matchMedia(reducedQuery).matches);
  return off ? 'auto' : 'smooth';
}
