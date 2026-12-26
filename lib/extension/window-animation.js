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
import * as Main from "resource:///org/gnome/shell/ui/main.js";

const STYLE_PARAMS = {
  smooth: { mode: Clutter.AnimationMode.EASE_OUT_QUART, durationScale: 1 },
  snappy: { mode: Clutter.AnimationMode.EASE_OUT_EXPO, durationScale: 0.9 },
  custom: { custom: true, durationScale: 1 },
};

const DEFAULT_DURATION = 220;
const RESIZE_ACK_TIMEOUT_US = 250000;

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
    this._resizeStates = new Map();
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

    const from = this._visualRect(actor);
    const metaWindow = actor.get_meta_window?.();
    const oldRect = metaWindow?.get_frame_rect?.() ?? from;
    const resized =
      Math.abs(oldRect.width - rect.width) > 1 || Math.abs(oldRect.height - rect.height) > 1;

    if (!this.enabled || !St.Settings.get().enable_animations) {
      this._cancelResize(actor);
      this._stopCustom(actor);
      try {
        actor.remove_all_transitions();
      } catch (e) {}
      this._resetTransform(actor);
      commit();
      return;
    }

    if (resized) {
      this._startResize(actor, metaWindow, oldRect, rect, commit);
      return;
    }
    this._cancelResize(actor);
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
    this._cancelResize(actor);
    this._stopCustom(actor);
    try {
      actor.remove_all_transitions();
    } catch (e) {}
    this._resetTransform(actor);
    commit();
  }

  /**
   * Animate a resize like GNOME Shell's native size-change effect: keep a
   * snapshot of the old content on top while the resized actor and the
   * snapshot both tween between the old and new rects, cross-fading out the
   * snapshot. The actor is frozen until the Wayland client has acknowledged
   * the configure so the new buffer is not scaled before it exists.
   */
  _startResize(actor, metaWindow, oldRect, rect, commit) {
    this._cancelResize(actor);
    this._stopCustom(actor);
    try {
      actor.remove_all_transitions();
    } catch (e) {}
    this._resetTransform(actor);

    let clone = null;
    try {
      const content = actor.paint_to_content(oldRect);
      if (content) {
        clone = new St.Widget({ content });
        clone.set_offscreen_redirect(Clutter.OffscreenRedirect.ALWAYS);
        clone.set_position(oldRect.x, oldRect.y);
        clone.set_size(oldRect.width, oldRect.height);
        Main.uiGroup.add_child(clone);
      }
    } catch (e) {
      clone?.destroy();
      clone = null;
    }

    let frozen = false;
    try {
      actor.freeze();
      frozen = true;
    } catch (e) {}

    const state = { clone, metaWindow, frozen, pollId: 0, tickId: 0 };
    this._resizeStates.set(actor, state);
    commit();

    const near = (a, b) => Math.abs(a - Math.trunc(b)) <= 2;
    const isPlaced = (fr) =>
      near(fr.x, rect.x) &&
      near(fr.y, rect.y) &&
      near(fr.width, rect.width) &&
      near(fr.height, rect.height);

    // X11 (and already-acked requests) update the frame synchronously; start
    // in the same turn so no frame at the target geometry is painted first.
    const initial = metaWindow?.get_frame_rect?.();
    if (initial && isPlaced(initial)) {
      this._animateResize(actor, state, oldRect, initial);
      return;
    }

    const startedUs = GLib.get_monotonic_time();
    state.pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 8, () => {
      if (this._resizeStates.get(actor) !== state) return GLib.SOURCE_REMOVE;
      if (!metaWindow || actor.get_meta_window?.() !== metaWindow) {
        state.pollId = 0;
        this._cancelResize(actor);
        return GLib.SOURCE_REMOVE;
      }
      const fr = metaWindow.get_frame_rect();
      const placed = isPlaced(fr);
      if (!placed && GLib.get_monotonic_time() - startedUs < RESIZE_ACK_TIMEOUT_US)
        return GLib.SOURCE_CONTINUE;
      state.pollId = 0;
      if (!placed) {
        this._cancelResize(actor);
        return GLib.SOURCE_REMOVE;
      }
      this._animateResize(actor, state, oldRect, fr);
      return GLib.SOURCE_REMOVE;
    });
  }

  _animateResize(actor, state, from, to) {
    const { clone } = state;
    if (this._resizeStates.get(actor) !== state) return;
    if (!clone) {
      // Without an old-content snapshot, animating the actor would stretch
      // the new buffer; snap to the new size instead.
      this._cancelResize(actor);
      return;
    }

    // The clone must cover the old frame; the actor stays frozen at the old
    // geometry until its initial transform is set so thawing jumps straight
    // to the new buffer at the old visual rect.
    clone.set_position(from.x, from.y);
    clone.set_size(from.width, from.height);
    clone.set_scale(1, 1);
    clone.opacity = 255;

    const { params, duration } = this._animationParams();
    const setTransform = (eased) => {
      const width = from.width + (to.width - from.width) * eased;
      const height = from.height + (to.height - from.height) * eased;
      const x = from.x + (to.x - from.x) * eased;
      const y = from.y + (to.y - from.y) * eased;
      actor.set_pivot_point(0, 0);
      actor.scale_x = width / to.width;
      actor.scale_y = height / to.height;
      actor.translation_x = x - to.x;
      actor.translation_y = y - to.y;
      clone.set_position(x, y);
      clone.scale_x = width / from.width;
      clone.scale_y = height / from.height;
      clone.opacity = Math.round(255 * Math.max(0, Math.min(1, 1 - eased)));
    };

    setTransform(0);
    if (state.frozen) {
      state.frozen = false;
      try {
        actor.thaw();
      } catch (e) {}
    }

    const finish = () => {
      if (this._resizeStates.get(actor) !== state) return;
      this._resizeStates.delete(actor);
      if (state.tickId) {
        try {
          GLib.Source.remove(state.tickId);
        } catch (e) {}
        state.tickId = 0;
      }
      if (state.clone) {
        try {
          state.clone.destroy();
        } catch (e) {}
        state.clone = null;
      }
      this._resetTransform(actor);
    };

    if (params.custom) {
      const ease = parseBezierCurve(this._settings.get_string("window-animation-curve"));
      if (ease) {
        const startUs = GLib.get_monotonic_time();
        const durationUs = duration * 1000;
        state.tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10, () => {
          if (this._resizeStates.get(actor) !== state) return GLib.SOURCE_REMOVE;
          try {
            const progress = Math.min(1, (GLib.get_monotonic_time() - startUs) / durationUs);
            setTransform(ease(progress));
            if (progress >= 1) {
              state.tickId = 0;
              finish();
              return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
          } catch (e) {
            state.tickId = 0;
            finish();
            return GLib.SOURCE_REMOVE;
          }
        });
        return;
      }
    }

    const mode = params.mode ?? Clutter.AnimationMode.EASE_OUT_QUART;
    actor.ease({
      scale_x: 1,
      scale_y: 1,
      translation_x: 0,
      translation_y: 0,
      duration,
      mode,
      onStopped: () => finish(),
    });
    clone.ease({
      x: to.x,
      y: to.y,
      scale_x: to.width / from.width,
      scale_y: to.height / from.height,
      opacity: 0,
      duration,
      mode,
    });
  }

  /** Cancel a pending or running resize effect, restoring actor state. */
  _cancelResize(actor) {
    const state = this._resizeStates.get(actor);
    if (!state) return;
    this._resizeStates.delete(actor);
    if (state.pollId) {
      try {
        GLib.Source.remove(state.pollId);
      } catch (e) {}
      state.pollId = 0;
    }
    if (state.tickId) {
      try {
        GLib.Source.remove(state.tickId);
      } catch (e) {}
      state.tickId = 0;
    }
    if (state.clone) {
      try {
        state.clone.destroy();
      } catch (e) {}
      state.clone = null;
    }
    if (state.frozen) {
      state.frozen = false;
      try {
        actor.thaw();
      } catch (e) {}
    }
    this._resetTransform(actor);
  }

  /**
   * Replays GNOME's open (map) transition using the configured style,
   * duration and curve, at the window's final tile geometry.
   */
  applyOpen(actor) {
    this._cancelResize(actor);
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
    this._cancelResize(actor);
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
