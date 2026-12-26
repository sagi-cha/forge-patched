// Gnome imports
import Adw from "gi://Adw";
import GLib from "gi://GLib";
import GObject from "gi://GObject";
import Gtk from "gi://Gtk";

// Extension imports
import { gettext as _ } from "resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js";

// Prefs UI
import { DropDownRow, PreferencesPage, ResetButton, SpinButtonRow } from "./widgets.js";

const DEFAULT_CURVE = [0.25, 1, 0.5, 1];
const CURVE_MIN_Y = -0.5;
const CURVE_MAX_Y = 1.5;

const STYLES = {
  smooth: { scale: 1 },
  snappy: { scale: 0.9 },
  custom: { scale: 1 },
};

function parseCurveParts(text) {
  const parts = String(text ?? "")
    .split(",")
    .map((part) => Number(part.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return [...DEFAULT_CURVE];
  return parts;
}

function curveToString(parts) {
  return parts.map((n) => Number(n).toFixed(2)).join(",");
}

function sampleBezier(parts, t) {
  const [x1, y1, x2, y2] = parts;
  const inv = 1 - t;
  const x = 3 * inv * inv * t * x1 + 3 * inv * t * t * x2 + t * t * t;
  const y = 3 * inv * inv * t * y1 + 3 * inv * t * t * y2 + t * t * t;
  return { x, y };
}

function makeEase(parts) {
  const [x1, y1, x2, y2] = parts;
  const sampleX = (t) => 3 * (1 - t) * (1 - t) * t * x1 + 3 * (1 - t) * t * t * x2 + t * t * t;
  const sampleY = (t) => 3 * (1 - t) * (1 - t) * t * y1 + 3 * (1 - t) * t * t * y2 + t * t * t;
  return (progress) => {
    if (progress <= 0) return 0;
    if (progress >= 1) return 1;
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 24; i++) {
      const mid = (lo + hi) / 2;
      if (sampleX(mid) < progress) lo = mid;
      else hi = mid;
    }
    return sampleY((lo + hi) / 2);
  };
}

function easeFor(style, parts) {
  if (style === "smooth") return (t) => 1 - Math.pow(1 - t, 4);
  if (style === "snappy") return (t) => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t));
  if (style === "custom") return makeEase(parts);
  return null;
}

function effectiveDuration(style, duration) {
  if (style === "default") return 0;
  const scale = STYLES[style]?.scale ?? 1;
  return Math.max(50, Math.round(duration * scale));
}

class TweenPreview extends Gtk.Fixed {
  static {
    GObject.registerClass(this);
  }

  constructor(settings) {
    super({
      width_request: 420,
      height_request: 136,
      css_classes: ["card"],
      halign: Gtk.Align.CENTER,
      margin_top: 8,
      margin_bottom: 8,
    });
    this.settings = settings;
    this.speed = 1;
    this.left = { x: 8, y: 8, w: 198, h: 120 };
    this.right = { x: 214, y: 8, w: 198, h: 120 };

    const makeWindow = (label) => {
      const box = new Gtk.Box({
        css_classes: ["card"],
        halign: Gtk.Align.CENTER,
        valign: Gtk.Align.CENTER,
      });
      box.append(new Gtk.Label({ label, css_classes: ["title-4"] }));
      this.put(box, 0, 0);
      return box;
    };
    this.winA = makeWindow("A");
    this.winB = makeWindow("B");

    this.a = { ...this.left };
    this.b = { ...this.right };
    this.aFrom = { ...this.left };
    this.bFrom = { ...this.right };
    this.aTo = { ...this.left };
    this.bTo = { ...this.right };
    this.start = 0;
    this.duration = 0;
    this.ease = (t) => t;
    this._swapped = false;

    this._apply();
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
      this._tick();
      return GLib.SOURCE_CONTINUE;
    });
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
      this.swap();
      return GLib.SOURCE_CONTINUE;
    });
    settings.connect("changed", () => this._restart());
  }

  setSpeed(speed) {
    this.speed = speed;
  }

  _restart() {
    this._swapped = false;
    this.a = { ...this.left };
    this.b = { ...this.right };
    this._apply();
    this.swap(true);
  }

  swap(instant = false) {
    const style = this.settings.get_string("window-animation-style");
    const duration = this.settings.get_uint("window-animation-duration") || 220;
    const parts = parseCurveParts(this.settings.get_string("window-animation-curve"));
    this._swapped = !this._swapped;
    this.aFrom = { ...this.a };
    this.bFrom = { ...this.b };
    this.aTo = this._swapped ? { ...this.right } : { ...this.left };
    this.bTo = this._swapped ? { ...this.left } : { ...this.right };
    this.start = GLib.get_monotonic_time();
    const base = effectiveDuration(style, duration);
    this.duration = instant || base <= 0 ? 0 : Math.round(base / this.speed);
    this.ease = easeFor(style, parts) ?? ((t) => t);
    if (this.duration <= 0) this._tick();
  }

  _tick() {
    if (this.duration <= 0) {
      this.a = { ...this.aTo };
      this.b = { ...this.bTo };
      this._apply();
      return;
    }
    const elapsed = (GLib.get_monotonic_time() - this.start) / 1000;
    const progress = Math.min(1, elapsed / this.duration);
    const eased = this.ease(progress);
    const mix = (from, to, key) => from[key] + (to[key] - from[key]) * eased;
    for (const key of ["x", "y", "w", "h"]) {
      this.a[key] = mix(this.aFrom, this.aTo, key);
      this.b[key] = mix(this.bFrom, this.bTo, key);
    }
    this._apply();
  }

  _apply() {
    const apply = (widget, rect) => {
      widget.set_size_request(Math.round(rect.w), Math.round(rect.h));
      this.move(widget, Math.round(rect.x), Math.round(rect.y));
    };
    apply(this.winA, this.a);
    apply(this.winB, this.b);
  }
}

/**
 * A draggable cubic-bezier editor in the style of the browser devtools:
 * two handles connected to (0,0) and (1,1), with the curve plotted to scale.
 */
class CurveEditor extends Gtk.DrawingArea {
  static {
    GObject.registerClass(this);
  }

  constructor({ parts, onChange }) {
    super({
      hexpand: true,
      height_request: 260,
      css_classes: ["card"],
      margin_top: 8,
      margin_bottom: 8,
    });
    this.parts = [...parts];
    this.onChange = onChange;
    this.dragHandle = -1;

    this.set_draw_func((area, cr, width, height) => this._draw(cr, width, height));

    const drag = new Gtk.GestureDrag();
    drag.set_button(GdkButton.PRIMARY);
    drag.connect("drag-begin", (_gesture, startX, startY) => {
      this.dragStart = { x: startX, y: startY };
      this.dragHandle = this._pickHandle(startX, startY);
    });
    drag.connect("drag-update", (_gesture, offsetX, offsetY) => {
      if (this.dragHandle < 0 || !this.dragStart) return;
      this._setHandleFromPixel(
        this.dragHandle,
        this.dragStart.x + offsetX,
        this.dragStart.y + offsetY
      );
    });
    drag.connect("drag-end", () => {
      this.dragHandle = -1;
      this.dragStart = null;
    });
    this.add_controller(drag);
  }

  _padding(width, height) {
    const pad = 30;
    return { pad, w: width - pad * 2, h: height - pad * 2 };
  }

  _toPixel(x, y, width, height) {
    const { pad, w, h } = this._padding(width, height);
    return {
      px: pad + x * w,
      py: pad + ((CURVE_MAX_Y - y) / (CURVE_MAX_Y - CURVE_MIN_Y)) * h,
    };
  }

  _toCurve(px, py, width, height) {
    const { pad, w, h } = this._padding(width, height);
    const x = Math.max(0, Math.min(1, (px - pad) / w));
    const y = CURVE_MIN_Y + ((h - (py - pad)) / h) * (CURVE_MAX_Y - CURVE_MIN_Y);
    return { x, y: Math.max(CURVE_MIN_Y, Math.min(CURVE_MAX_Y, y)) };
  }

  _pickHandle(px, py) {
    const width = this.get_width();
    const height = this.get_height();
    const p1 = this._toPixel(this.parts[0], this.parts[1], width, height);
    const p2 = this._toPixel(this.parts[2], this.parts[3], width, height);
    const d1 = (p1.px - px) ** 2 + (p1.py - py) ** 2;
    const d2 = (p2.px - px) ** 2 + (p2.py - py) ** 2;
    const limit = 24 * 24;
    if (d1 > limit && d2 > limit) return -1;
    return d1 <= d2 ? 0 : 1;
  }

  _setHandleFromPixel(handle, px, py) {
    const width = this.get_width();
    const height = this.get_height();
    const { x, y } = this._toCurve(px, py, width, height);
    const index = handle === 0 ? 0 : 2;
    this.parts[index] = Math.round(x * 100) / 100;
    this.parts[index + 1] = Math.round(y * 100) / 100;
    this.queue_draw();
    this.onChange?.([...this.parts]);
  }

  _draw(cr, width, height) {
    const { pad, w, h } = this._padding(width, height);
    const cx = (x) => pad + x * w;
    const cy = (y) => pad + ((CURVE_MAX_Y - y) / (CURVE_MAX_Y - CURVE_MIN_Y)) * h;

    // background plot area
    cr.setSourceRGBA(1, 1, 1, 0.04);
    cr.rectangle(pad, pad, w, h);
    cr.fill();

    // grid: 0 and 1 lines
    cr.setLineWidth(1);
    cr.setSourceRGBA(1, 1, 1, 0.12);
    cr.setDash([4, 4], 0);
    for (const v of [0, 1]) {
      cr.moveTo(pad, cy(v));
      cr.lineTo(pad + w, cy(v));
      cr.stroke();
    }
    cr.setDash([], 0);

    // curve
    cr.setSourceRGBA(0.36, 0.68, 1, 1);
    cr.setLineWidth(2.5);
    cr.moveTo(cx(0), cy(0));
    for (let i = 1; i <= 60; i++) {
      const p = sampleBezier(this.parts, i / 60);
      cr.lineTo(cx(p.x), cy(p.y));
    }
    cr.stroke();

    // handles and their arms
    const p0 = { x: cx(0), y: cy(0) };
    const p3 = { x: cx(1), y: cy(1) };
    const p1 = { x: cx(this.parts[0]), y: cy(this.parts[1]) };
    const p2 = { x: cx(this.parts[2]), y: cy(this.parts[3]) };

    cr.setSourceRGBA(0.36, 0.68, 1, 0.55);
    cr.setLineWidth(1.5);
    cr.moveTo(p0.x, p0.y);
    cr.lineTo(p1.x, p1.y);
    cr.moveTo(p3.x, p3.y);
    cr.lineTo(p2.x, p2.y);
    cr.stroke();

    for (const [handle, pt] of [
      [0, p1],
      [1, p2],
    ]) {
      const active = this.dragHandle === handle;
      cr.setSourceRGBA(0.36, 0.68, 1, 1);
      cr.arc(pt.x, pt.y, active ? 8 : 6.5, 0, Math.PI * 2);
      cr.fill();
      cr.setSourceRGBA(1, 1, 1, 0.95);
      cr.arc(pt.x, pt.y, 2, 0, Math.PI * 2);
      cr.fill();
    }
  }
}

// Kept tiny to avoid pulling Gdk in just for one enum.
const GdkButton = { PRIMARY: 1 };

export class AnimationsPage extends PreferencesPage {
  static {
    GObject.registerClass(this);
  }

  constructor({ settings }) {
    super({ title: _("Animations"), icon_name: "preferences-desktop-screensaver-symbolic" });
    this.settings = settings;

    this.add_group({
      title: _("Tile transitions"),
      description: _(
        "How windows glide to their new tile when Forge rearranges them. Open, close and minimize use GNOME's own animations."
      ),
      children: [
        new DropDownRow({
          title: _("Style"),
          subtitle: _("Easing used for tile moves and resizes"),
          settings,
          type: "s",
          bind: "window-animation-style",
          items: [
            { id: "default", name: _("Off (instant)") },
            { id: "smooth", name: _("Smooth — ease-out quart") },
            { id: "snappy", name: _("Snappy — ease-out expo") },
            { id: "custom", name: _("Custom curve") },
          ],
        }),
        new SpinButtonRow({
          title: _("Duration"),
          subtitle: _("Milliseconds"),
          range: [80, 600, 10],
          settings,
          bind: "window-animation-duration",
        }),
      ],
    });

    this._addCurveEditor(settings);

    const preview = new TweenPreview(settings);
    this.preview = preview;

    const speedRow = new Adw.ActionRow({
      title: _("Preview speed"),
      subtitle: _("Slow the preview down without changing the real animation duration"),
    });
    const speedDropdown = Gtk.DropDown.new_from_strings([
      _("Real time (1×)"),
      _("Half speed (0.5×)"),
      _("Quarter speed (0.25×)"),
      _("One eighth (0.125×)"),
    ]);
    const speeds = [1, 0.5, 0.25, 0.125];
    speedDropdown.set_selected(0);
    speedDropdown.valign = Gtk.Align.CENTER;
    speedDropdown.connect("notify::selected", () => {
      preview.setSpeed(speeds[speedDropdown.get_selected()] ?? 1);
    });
    speedRow.add_suffix(speedDropdown);
    speedRow.set_activatable_widget(speedDropdown);

    const previewBox = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 4 });
    previewBox.append(preview);
    previewBox.append(speedRow);

    this.add_group({
      title: _("Preview"),
      description: _("Two windows swapping between two tiles, looping with the current settings"),
      children: [previewBox],
    });
  }

  _addCurveEditor(settings) {
    const initial = parseCurveParts(settings.get_string("window-animation-curve"));
    let syncing = false;

    const spins = [];
    const spinBox = new Gtk.Box({
      spacing: 6,
      halign: Gtk.Align.CENTER,
      margin_top: 4,
      margin_bottom: 8,
    });
    const labels = ["x₁", "y₁", "x₂", "y₂"];

    const writeSetting = (parts) => {
      if (syncing) return;
      settings.set_string("window-animation-curve", curveToString(parts));
    };

    const setFromParts = (parts, updateSpins = true) => {
      editor.parts = [...parts];
      editor.queue_draw();
      if (updateSpins) {
        syncing = true;
        parts.forEach((v, i) => {
          if (spins[i]) spins[i].set_value(v);
        });
        syncing = false;
      }
    };

    const editor = new CurveEditor({
      parts: initial,
      onChange: (parts) => {
        setFromParts(parts, true);
        writeSetting(parts);
      },
    });

    initial.forEach((value, index) => {
      spinBox.append(new Gtk.Label({ label: labels[index] }));
      const spin = Gtk.SpinButton.new_with_range(
        index % 2 === 0 ? 0 : CURVE_MIN_Y,
        index % 2 === 0 ? 1 : CURVE_MAX_Y,
        0.01
      );
      spin.set_digits(2);
      spin.set_value(value);
      spin.set_width_chars(5);
      spin.connect("value-changed", () => {
        if (syncing) return;
        const parts = spins.map((s) => s.get_value());
        setFromParts(parts, false);
        writeSetting(parts);
      });
      spins.push(spin);
      spinBox.append(spin);
    });

    const reset = new ResetButton({
      settings,
      bind: "window-animation-curve",
      onReset: () => {
        setFromParts(DEFAULT_CURVE, true);
      },
    });
    spinBox.append(reset);

    settings.connect("changed::window-animation-curve", () => {
      if (syncing) return;
      setFromParts(parseCurveParts(settings.get_string("window-animation-curve")), true);
    });

    const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 2 });
    box.append(editor);
    box.append(spinBox);
    this.add_group({
      title: _("Custom curve"),
      description: _("Drag the two handles. x stays within 0–1; y may overshoot."),
      children: [box],
    });
  }
}
