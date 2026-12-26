/*
 * This file is part of the Forge GNOME extension
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 *
 */

import Clutter from "gi://Clutter";
import GLib from "gi://GLib";
import St from "gi://St";

const STYLE_PARAMS = {
  smooth: { mode: Clutter.AnimationMode.EASE_OUT_QUART, durationScale: 1 },
  snappy: { mode: Clutter.AnimationMode.EASE_OUT_EXPO, durationScale: 0.9 },
  custom: { custom: true, durationScale: 1 },
};

const DEFAULT_DURATION = 220;

/**
 * Parses "x1,y1,x2,y2" into a cubic-bezier easing function. x1/x2 must be
 * within 0..1 (required for a function of progress); y values may overshoot.
 */
export function parseBezierCurve(text) {
  const parts = String(text ?? "")
    .split(",")
    .map((part) => Number(part.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  const [x1, y1, x2, y2] = parts;
  if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1) return null;

  const sampleX = (t) => 3 * (1 - t) * (1 - t) * t * x1 + 3 * (1 - t) * t * t * x2 + t * t * t;
  const sampleY = (t) => 3 * (1 - t) * (1 - t) * t * y1 + 3 * (1 - t) * t * t * y2 + t * t * t;

  return (progress) => {
    if (progress <= 0) return 0;
    if (progress >= 1) return 1;
    let low = 0;
    let high = 1;
    for (let i = 0; i < 24; i++) {
      const mid = (low + high) / 2;
      if (sampleX(mid) < progress) low = mid;
      else high = mid;
    }
    return sampleY((low + high) / 2);
  };
}

/**
 * Animates Forge's own tile transitions by transforming the window actor
 * while the new geometry is committed in one go. GNOME's shellwm (map,
 * close, minimize, maximize) is left untouched.
 */
export class WindowAnimator {
  constructor(settings) {
    this._settings = settings;
    this._customTicks = new Map();
    this._customDone = new Map();
    this._openDone = new Map();
  }

  get enabled() {
    return this._settings.get_string("window-animation-style") !== "default";
  }

  isOpening(actor) {
    return this._openDone.has(actor);
  }

  _animationParams() {
    const style = this._settings.get_string("window-animation-style");
    const params = STYLE_PARAMS[style] ?? STYLE_PARAMS.smooth;
    const base = this._settings.get_uint("window-animation-duration") || DEFAULT_DURATION;
    return {
      params,
      duration: Math.max(50, Math.round(base * params.durationScale)),
    };
  }

  _resetTransform(actor) {
    try {
      actor.set_pivot_point(0, 0);
      actor.set_scale(1, 1);
      actor.translation_x = 0;
      actor.translation_y = 0;
    } catch (e) {
      /* actor may already be destroyed */
    }
  }

  /**
   * @param {Meta.WindowActor} actor
   * @param {{x: number, y: number, width: number, height: number}} rect
   * @param {Function} commit moves the Meta.Window to rect
   */
  applyMove(actor, rect, commit) {
    // An open animation owns scale and opacity until it finishes. Let it run
    // while the new geometry is committed underneath instead of cutting it
    // short: a quick second window must not freeze the first one's open tween.
    if (this.isOpening(actor) || actor.get_transition("opacity")) {
      commit();
      return;
    }

    if (!this.enabled || !St.Settings.get().enable_animations) {
      this._stopCustom(actor);
      try {
        actor.remove_all_transitions();
      } catch (e) {}
      this._resetTransform(actor);
      commit();
      return;
    }

    const from = this._visualRect(actor);
    const metaWindow = actor.get_meta_window?.();
    const oldRect = metaWindow?.get_frame_rect?.() ?? from;
    const resized =
      Math.abs(oldRect.width - rect.width) > 1 || Math.abs(oldRect.height - rect.height) > 1;
    if (resized) {
      // Tweening a resize scales the window content between the old and new
      // aspect ratios, which looks like a squished snapshot until it finishes.
      // Commit resizes directly and tween only pure moves.
      this._stopCustom(actor);
      try {
        actor.remove_all_transitions();
      } catch (e) {}
      this._resetTransform(actor);
      commit();
      return;
    }
    commit();
    this._tween(actor, from, rect);
  }

  /**
   * Apply geometry immediately, finishing Forge tweens but preserving an
   * active open animation (which owns scale/opacity, not geometry).
   */
  applyImmediate(actor, commit) {
    if (this.isOpening(actor) || actor.get_transition("opacity")) {
      commit();
      return;
    }
    this._stopCustom(actor);
    try {
      actor.remove_all_transitions();
    } catch (e) {}
    this._resetTransform(actor);
    commit();
  }

  /**
   * Replays GNOME's open (map) transition using the configured style,
   * duration and curve, at the window's final tile geometry.
   */
  applyOpen(actor) {
    this._stopOpen(actor);
    try {
      actor.remove_all_transitions();
    } catch (e) {}
    this._resetTransform(actor);
    actor.opacity = 255;

    if (!this.enabled || !St.Settings.get().enable_animations) return;

    const { params, duration } = this._animationParams();
    actor.set_pivot_point(0.5, 1.0);
    actor.scale_x = 0.01;
    actor.scale_y = 0.05;
    actor.opacity = 0;

    if (params.custom) {
      const ease = parseBezierCurve(this._settings.get_string("window-animation-curve"));
      if (ease) {
        const startUs = GLib.get_monotonic_time();
        const durationUs = duration * 1000;
        let sourceId = 0;
        const finish = () => {
          if (this._openDone.get(actor) !== finish) return;
          this._openDone.delete(actor);
          this._customTicks.delete(actor);
          this._customDone.delete(actor);
          try {
            actor.scale_x = 1;
            actor.scale_y = 1;
            actor.translation_x = 0;
            actor.translation_y = 0;
            actor.opacity = 255;
            actor.set_pivot_point(0, 0);
          } catch (e) {}
        };
        this._openDone.set(actor, finish);
        this._customDone.set(actor, finish);
        sourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10, () => {
          if (this._customTicks.get(actor) !== sourceId) return GLib.SOURCE_REMOVE;
          try {
            const progress = Math.min(1, (GLib.get_monotonic_time() - startUs) / durationUs);
            const eased = ease(progress);
            actor.scale_x = 0.01 + 0.99 * eased;
            actor.scale_y = 0.05 + 0.95 * eased;
            actor.opacity = Math.round(255 * Math.max(0, Math.min(1, eased)));
            if (progress >= 1) {
              finish();
              return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
          } catch (e) {
            finish();
            return GLib.SOURCE_REMOVE;
          }
        });
        this._customTicks.set(actor, sourceId);
        return;
      }
    }

    const finish = () => {
      if (this._openDone.get(actor) !== finish) return;
      this._openDone.delete(actor);
      try {
        actor.scale_x = 1;
        actor.scale_y = 1;
        actor.translation_x = 0;
        actor.translation_y = 0;
        actor.opacity = 255;
        actor.set_pivot_point(0, 0);
      } catch (e) {}
    };
    this._openDone.set(actor, finish);
    actor.ease({
      opacity: 255,
      scale_x: 1,
      scale_y: 1,
      translation_x: 0,
      translation_y: 0,
      duration,
      mode: params.mode ?? Clutter.AnimationMode.EASE_OUT_QUART,
      onStopped: () => finish(),
    });
  }

  _stopOpen(actor) {
    this._stopCustom(actor);
    const finish = this._openDone.get(actor);
    if (finish) {
      try {
        finish();
      } catch (e) {}
    }
  }

  /**
   * Animates a hint actor (the drag preview outline) to rect. Hints have no
   * window geometry to commit, so the position/size are set directly and the
   * same transform tween as tile moves runs from the previous rect.
   */
  applyHint(actor, rect) {
    const from = this._visualRect(actor);
    this.placeHint(actor, rect);
    if (!this.enabled || !St.Settings.get().enable_animations) return;
    if (from.width <= 0 || from.height <= 0) return;
    this._tween(actor, from, rect);
  }

  placeHint(actor, rect) {
    this._stopCustom(actor);
    actor.remove_all_transitions();
    this._resetTransform(actor);
    actor.set_position(rect.x, rect.y);
    actor.set_size(rect.width, rect.height);
  }

  stopHint(actor) {
    this._stopCustom(actor);
  }

  /** Drop all per-actor animation state when its window is destroyed. */
  forget(actor) {
    this._stopOpen(actor);
    this._customTicks.delete(actor);
    this._customDone.delete(actor);
    this._openDone.delete(actor);
  }

  _tween(actor, from, to) {
    const { params, duration } = this._animationParams();

    this._stopCustom(actor);
    try {
      actor.remove_all_transitions();
    } catch (e) {}

    if (params.custom) {
      const curveText = this._settings.get_string("window-animation-curve");
      const ease = parseBezierCurve(curveText);
      if (ease) {
        this._tweenCustom(actor, from, to, duration, ease);
        return;
      }
    }

    actor.set_pivot_point(0, 0);
    actor.set_scale(from.width / to.width, from.height / to.height);
    actor.translation_x = from.x - to.x;
    actor.translation_y = from.y - to.y;

    actor.ease({
      scale_x: 1,
      scale_y: 1,
      translation_x: 0,
      translation_y: 0,
      duration,
      mode: params.mode ?? Clutter.AnimationMode.EASE_OUT_QUART,
    });
  }

  _tweenCustom(actor, from, to, duration, ease) {
    actor.set_pivot_point(0, 0);
    const startUs = GLib.get_monotonic_time();
    const durationUs = duration * 1000;

    const finish = () => {
      this._customTicks.delete(actor);
      this._customDone.delete(actor);
      try {
        actor.set_scale(1, 1);
        actor.translation_x = 0;
        actor.translation_y = 0;
      } catch (e) {}
    };
    this._customDone.set(actor, finish);

    const sourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10, () => {
      if (this._customTicks.get(actor) !== sourceId) return GLib.SOURCE_REMOVE;
      try {
        const progress = Math.min(1, (GLib.get_monotonic_time() - startUs) / durationUs);
        const eased = ease(progress);
        const width = from.width + (to.width - from.width) * eased;
        const height = from.height + (to.height - from.height) * eased;
        const x = from.x + (to.x - from.x) * eased;
        const y = from.y + (to.y - from.y) * eased;
        actor.set_scale(width / to.width, height / to.height);
        actor.translation_x = x - to.x;
        actor.translation_y = y - to.y;
        if (progress >= 1) {
          finish();
          return GLib.SOURCE_REMOVE;
        }
        return GLib.SOURCE_CONTINUE;
      } catch (e) {
        finish();
        return GLib.SOURCE_REMOVE;
      }
    });
    this._customTicks.set(actor, sourceId);
  }

  _stopCustom(actor) {
    const sourceId = this._customTicks.get(actor);
    if (sourceId !== undefined) {
      this._customTicks.delete(actor);
      try {
        GLib.Source.remove(sourceId);
      } catch (e) {}
    }
    const finish = this._customDone.get(actor);
    if (finish) {
      this._customDone.delete(actor);
      try {
        finish();
      } catch (e) {}
    }
  }

  _visualRect(actor) {
    const scaleX = actor.scale_x || 1;
    const scaleY = actor.scale_y || 1;
    const pivot = actor.pivot_point;
    const pivotX = actor.width * (pivot ? pivot.x : 0);
    const pivotY = actor.height * (pivot ? pivot.y : 0);
    return {
      x: actor.x + actor.translation_x + pivotX * (1 - scaleX),
      y: actor.y + actor.translation_y + pivotY * (1 - scaleY),
      width: actor.width * scaleX,
      height: actor.height * scaleY,
    };
  }
}
