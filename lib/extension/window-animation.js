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
const DEFAULT_CURVE = [0.25, 1, 0.5, 1];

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
  }

  get enabled() {
    return this._settings.get_string("window-animation-style") !== "default";
  }

  /**
   * @param {Meta.WindowActor} actor
   * @param {{x: number, y: number, width: number, height: number}} rect
   * @param {Function} commit moves the Meta.Window to rect
   */
  applyMove(actor, rect, commit) {
    if (!this.enabled || !St.Settings.get().enable_animations) {
      this._stopCustom(actor);
      actor.remove_all_transitions();
      commit();
      return;
    }

    // GNOME's own open/close/minimize tween owns the actor's opacity while it runs.
    if (actor.get_transition("opacity")) {
      commit();
      return;
    }

    const from = this._visualRect(actor);
    const resized =
      Math.abs(from.width - rect.width) > 1 || Math.abs(from.height - rect.height) > 1;
    if (resized) {
      // A resize also triggers GNOME's own size-change animation on this
      // actor; suppress it and let our tween own the transition. The tween
      // must not start before the client has drawn the new size, or scaling
      // the old actor down makes the window briefly look smaller.
      this._stopCustom(actor);
      actor.remove_all_transitions();
      actor.set_pivot_point(0, 0);
      actor.set_scale(1, 1);
      actor.translation_x = 0;
      actor.translation_y = 0;
      try {
        global.window_manager?.skipNextEffect?.(actor);
      } catch (e) {
        /* older shell */
      }
      // Keep the old pixels on top as a clone: scaling the resized actor
      // stretches its new content, and the clone hides that until it fades.
      let clone = null;
      try {
        const oldRect = {
          x: Math.round(from.x),
          y: Math.round(from.y),
          width: Math.round(from.width),
          height: Math.round(from.height),
        };
        const content = actor.paint_to_content(oldRect);
        if (content) {
          clone = new St.Widget({ content });
          clone.set_offscreen_redirect(Clutter.OffscreenRedirect.ALWAYS);
          clone.set_position(oldRect.x, oldRect.y);
          clone.set_size(oldRect.width, oldRect.height);
          Main.uiGroup.add_child(clone);
        }
      } catch (e) {
        clone = null;
      }
      commit();
      const metaWindow = actor.get_meta_window?.();
      const seq = (this._resizeSeq = (this._resizeSeq || 0) + 1);
      this._resizeTokens ??= new Map();
      this._resizeTokens.set(actor, seq);
      const started = GLib.get_monotonic_time();
      GLib.timeout_add(GLib.PRIORITY_DEFAULT, 8, () => {
        if (this._resizeTokens.get(actor) !== seq) {
          clone?.destroy();
          return GLib.SOURCE_REMOVE;
        }
        if (!metaWindow || actor.get_meta_window?.() !== metaWindow) {
          this._resizeTokens.delete(actor);
          clone?.destroy();
          return GLib.SOURCE_REMOVE;
        }
        const fr = metaWindow.get_frame_rect();
        const near = (a, b) => Math.abs(a - Math.trunc(b)) <= 2;
        const placed =
          near(fr.x, rect.x) &&
          near(fr.y, rect.y) &&
          near(fr.width, rect.width) &&
          near(fr.height, rect.height);
        if (!placed && GLib.get_monotonic_time() - started < 250000)
          return GLib.SOURCE_CONTINUE;
        this._resizeTokens.delete(actor);
        this._tweenResize(actor, from, rect, clone);
        return GLib.SOURCE_REMOVE;
      });
      return;
    }
    commit();
    this._tween(actor, from, rect);
  }

  /**
   * Replays GNOME's open (map) transition using the configured style,
   * duration and curve, at the window's final tile geometry.
   */
  applyOpen(actor) {
    if (!this.enabled || !St.Settings.get().enable_animations) {
      this._stopCustom(actor);
      actor.remove_all_transitions();
      actor.set_pivot_point(0, 0);
      actor.set_scale(1, 1);
      actor.opacity = 255;
      return;
    }
    const style = this._settings.get_string("window-animation-style");
    const params = STYLE_PARAMS[style] ?? STYLE_PARAMS.smooth;
    const base = this._settings.get_uint("window-animation-duration") || DEFAULT_DURATION;
    const duration = Math.max(50, Math.round(base * params.durationScale));
    actor.set_pivot_point(0.5, 1.0);
    actor.scale_x = 0.01;
    actor.scale_y = 0.05;
    actor.opacity = 0;

    if (params.custom) {
      const ease = parseBezierCurve(this._settings.get_string("window-animation-curve"));
      if (ease) {
        this._stopCustom(actor);
        const startUs = GLib.get_monotonic_time();
        const durationUs = duration * 1000;
        let sourceId = 0;
        sourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10, () => {
          if (this._customTicks.get(actor) !== sourceId) return GLib.SOURCE_REMOVE;
          try {
            const progress = Math.min(1, (GLib.get_monotonic_time() - startUs) / durationUs);
            const eased = ease(progress);
            actor.scale_x = 0.01 + 0.99 * eased;
            actor.scale_y = 0.05 + 0.95 * eased;
            actor.opacity = Math.round(255 * Math.max(0, Math.min(1, eased)));
            if (progress >= 1) {
              this._customTicks.delete(actor);
              actor.scale_x = 1;
              actor.scale_y = 1;
              actor.opacity = 255;
              actor.set_pivot_point(0, 0);
              return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
          } catch (e) {
            this._customTicks.delete(actor);
            return GLib.SOURCE_REMOVE;
          }
        });
        this._customTicks.set(actor, sourceId);
        return;
      }
    }
    actor.ease({
      opacity: 255,
      scale_x: 1,
      scale_y: 1,
      duration,
      mode: params.mode ?? Clutter.AnimationMode.EASE_OUT_QUART,
    });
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
    actor.set_pivot_point(0, 0);
    actor.set_scale(1, 1);
    actor.translation_x = 0;
    actor.translation_y = 0;
    actor.set_position(rect.x, rect.y);
    actor.set_size(rect.width, rect.height);
  }

  stopHint(actor) {
    this._stopCustom(actor);
  }

  _tweenResize(actor, from, to, clone) {
    if (!clone) {
      this._tween(actor, from, to);
      return;
    }
    const style = this._settings.get_string("window-animation-style");
    const params = STYLE_PARAMS[style] ?? STYLE_PARAMS.smooth;
    const base = this._settings.get_uint("window-animation-duration") || DEFAULT_DURATION;
    const duration = Math.max(50, Math.round(base * params.durationScale));

    this._stopCustom(actor);
    if (params.custom) {
      const ease = parseBezierCurve(this._settings.get_string("window-animation-curve"));
      if (ease) {
        actor.set_pivot_point(0, 0);
        actor.scale_x = from.width / to.width;
        actor.scale_y = from.height / to.height;
        actor.translation_x = from.x - to.x;
        actor.translation_y = from.y - to.y;
        const startUs = GLib.get_monotonic_time();
        const durationUs = duration * 1000;
        let sourceId = 0;
        sourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10, () => {
          if (this._customTicks.get(actor) !== sourceId) {
            clone.destroy();
            return GLib.SOURCE_REMOVE;
          }
          try {
            const progress = Math.min(1, (GLib.get_monotonic_time() - startUs) / durationUs);
            const eased = ease(progress);
            const width = from.width + (to.width - from.width) * eased;
            const height = from.height + (to.height - from.height) * eased;
            const x = from.x + (to.x - from.x) * eased;
            const y = from.y + (to.y - from.y) * eased;
            actor.scale_x = width / to.width;
            actor.scale_y = height / to.height;
            actor.translation_x = x - to.x;
            actor.translation_y = y - to.y;
            clone.opacity = Math.round(255 * Math.max(0, Math.min(1, 1 - eased)));
            if (progress >= 1) {
              this._customTicks.delete(actor);
              actor.set_scale(1, 1);
              actor.translation_x = 0;
              actor.translation_y = 0;
              clone.destroy();
              return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
          } catch (e) {
            this._customTicks.delete(actor);
            clone.destroy();
            return GLib.SOURCE_REMOVE;
          }
        });
        this._customTicks.set(actor, sourceId);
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
    clone.ease({
      opacity: 0,
      duration,
      mode: params.mode ?? Clutter.AnimationMode.EASE_OUT_QUART,
      onStopped: () => clone.destroy(),
    });
  }

  _tween(actor, from, to) {
    const style = this._settings.get_string("window-animation-style");
    const params = STYLE_PARAMS[style] ?? STYLE_PARAMS.smooth;
    const base = this._settings.get_uint("window-animation-duration") || DEFAULT_DURATION;
    const duration = Math.max(50, Math.round(base * params.durationScale));

    this._stopCustom(actor);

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
          this._customTicks.delete(actor);
          actor.set_scale(1, 1);
          actor.translation_x = 0;
          actor.translation_y = 0;
          return GLib.SOURCE_REMOVE;
        }
        return GLib.SOURCE_CONTINUE;
      } catch (e) {
        this._customTicks.delete(actor);
        return GLib.SOURCE_REMOVE;
      }
    });
    this._customTicks.set(actor, sourceId);
  }

  _stopCustom(actor) {
    const sourceId = this._customTicks.get(actor);
    if (sourceId === undefined) return;
    GLib.Source.remove(sourceId);
    this._customTicks.delete(actor);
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
