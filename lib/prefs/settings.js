// Gnome imports
import Adw from "gi://Adw";
import Gtk from "gi://Gtk";
import GObject from "gi://GObject";

// Shared state
import { Logger } from "../shared/logger.js";
import { production } from "../shared/settings.js";

// Prefs UI
import { DropDownRow, SwitchRow, PreferencesPage, EntryRow } from "./widgets.js";

// Extension imports
import { gettext as _ } from "resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js";
import { PACKAGE_VERSION } from "resource:///org/gnome/Shell/Extensions/js/misc/config.js";

import { developers } from "./metadata.js";

function showAboutWindow(parent, { version, description: comments }) {
  version = version ?? "development";
  const abt = new Adw.AboutWindow({
    ...(parent && { transient_for: parent }),
    // TODO: fetch these from github at build time
    application_name: _("Forge"),
    application_icon: "forge-logo-symbolic",
    version: `${PACKAGE_VERSION}-${version.toString()}`,
    copyright: `© 2021-${new Date().getFullYear()} jmmaranan`,
    issue_url: "https://github.com/forge-ext/forge/issues/new",
    license_type: Gtk.License.GPL_3_0,
    website: "https://github.com/forge-ext/forge",
    developers,
    comments,
    designers: [],
    translator_credits: _("translator-credits"),
  });
  abt.present();
}

function makeAboutButton(parent, metadata) {
  const button = new Gtk.Button({
    icon_name: "help-about-symbolic",
    tooltip_text: _("About"),
    valign: Gtk.Align.CENTER,
  });
  button.connect("clicked", () => showAboutWindow(parent, metadata));
  return button;
}


function makeSplitZoneRow(settings) {
  const preview = new Gtk.DrawingArea();
  preview.set_content_width(150);
  preview.set_content_height(90);
  preview.set_draw_func((_area, cr, width, height) => {
    const zone = Math.max(0.05, Math.min(0.45, (settings.get_uint("auto-split-zone-size") || 25) / 100));
    cr.setSourceRGBA(0.95, 0.72, 0.71, 0.95);
    cr.rectangle(0, 0, width, height);
    cr.fill();
    const zx = width * zone;
    const zy = height * zone;
    // Corner diagonals like the reference diagram.
    cr.setSourceRGBA(0.95, 0.72, 0.71, 0.95);
    cr.moveTo(0, 0);
    cr.lineTo(zx, zy);
    cr.lineTo(0, height);
    cr.closePath();
    cr.fill();
    cr.moveTo(width, 0);
    cr.lineTo(zx, zy);
    cr.lineTo(width, height);
    cr.closePath();
    cr.fill();
    cr.setSourceRGBA(0.62, 0.85, 0.62, 0.95);
    cr.rectangle(zx, zy, width - 2 * zx, height - 2 * zy);
    cr.fill();
    cr.setSourceRGBA(0.25, 0.25, 0.25, 0.8);
    cr.setLineWidth(1);
    cr.rectangle(0.5, 0.5, width - 1, height - 1);
    cr.stroke();
    cr.rectangle(zx, zy, width - 2 * zx, height - 2 * zy);
    cr.stroke();
  });

  const scale = Gtk.Scale.new_with_range(Gtk.Orientation.HORIZONTAL, 5, 45, 1);
  scale.set_size_request(150, -1);
  scale.set_digits(0);
  scale.set_draw_value(true);
  scale.set_value(settings.get_uint("auto-split-zone-size") || 25);
  scale.connect("value-changed", () => {
    const value = Math.round(scale.get_value());
    if (settings.get_uint("auto-split-zone-size") !== value) {
      settings.set_uint("auto-split-zone-size", value);
    }
    preview.queue_draw();
  });
  settings.connect("changed::auto-split-zone-size", () => {
    const value = settings.get_uint("auto-split-zone-size") || 25;
    if (Math.round(scale.get_value()) !== value) scale.set_value(value);
    preview.queue_draw();
  });

  const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 6 });
  box.append(preview);
  box.append(scale);

  const row = new Adw.ActionRow({
    title: _("Pointer split zones"),
    subtitle: _("How close to an edge the pointer must be, in percent"),
  });
  row.add_suffix(box);
  row.set_activatable(false);
  return row;
}

export class SettingsPage extends PreferencesPage {
  static {
    GObject.registerClass(this);
  }

  constructor({ settings, window, metadata }) {
    super({ title: _("Tiling"), icon_name: "view-grid-symbolic" });
    this.add_group({
      title: _("Behavior"),
      description: _("Change how the tiling behaves"),
      header_suffix: makeAboutButton(window, metadata),
      children: [
        new SwitchRow({
          title: _("Focus on Hover"),
          subtitle: _("Window focus follows the pointer"),
          experimental: true,
          settings,
          bind: "focus-on-hover-enabled",
        }),
        new SwitchRow({
          title: _("Move pointer with focused window"),
          subtitle: _(
            "Moves the pointer when focusing or swapping via keyboard. May be slightly buggy when moving windows across monitors"
          ),
          experimental: true,
          settings,
          bind: "move-pointer-focus-enabled",
        }),
        new SwitchRow({
          title: _("Quarter tiling"),
          subtitle: _("Places new windows in a clock-wise fashion"),
          experimental: true,
          settings,
          bind: "auto-split-enabled",
        }),
        new SwitchRow({
          title: _("Follow pointer when splitting"),
          subtitle: _(
            "New windows split toward the pointer when it is near a window edge; the center keeps the default split"
          ),
          settings,
          bind: "auto-split-follow-cursor",
        }),
        makeSplitZoneRow(settings),
        new DropDownRow({
          title: _("New window placement"),
          subtitle: _("Which window a new window splits when auto-tiling"),
          settings,
          type: "s",
          bind: "new-window-placement",
          items: [
            { id: "focused", name: _("Split focused window") },
            { id: "largest", name: _("Split largest window") },
          ],
        }),
        new DropDownRow({
          title: _("New window monitor"),
          subtitle: _("Which monitor a new window opens on"),
          settings,
          type: "s",
          bind: "new-window-monitor",
          items: [
            { id: "cursor", name: _("Monitor with cursor") },
            { id: "focused-window", name: _("Monitor with focused window") },
            { id: "gnome", name: _("Let GNOME decide") },
          ],
        }),
        new SwitchRow({
          title: _("Focus new windows"),
          subtitle: _("Give keyboard focus to new windows when they open"),
          settings,
          bind: "focus-new-window-enabled",
        }),
        new SwitchRow({
          title: _("Stacked tiling"),
          subtitle: _("Stacks windows on top of each other while still tiling them"),
          experimental: true,
          settings,
          bind: "stacked-tiling-mode-enabled",
        }),
        new SwitchRow({
          title: _("Tabbed tiling"),
          subtitle: _("Groups windows as tabs"),
          experimental: true,
          settings,
          bind: "tabbed-tiling-mode-enabled",
        }),
        new SwitchRow({
          title: _("Auto exit tabbed tiling"),
          subtitle: _("Exit tabbed tiling mode when only a single tab remains"),
          settings,
          bind: "auto-exit-tabbed",
        }),
        new DropDownRow({
          title: _("Drag-and-drop behavior"),
          subtitle: _("What to do when dragging one window on top of another"),
          settings,
          type: "s",
          bind: "dnd-center-layout",
          items: [
            { id: "swap", name: _("Swap") },
            { id: "tabbed", name: _("Tabbed") },
            { id: "stacked", name: _("Stacked") },
          ],
        }),
        new SwitchRow({
          title: _("Always on Top mode for floating windows"),
          subtitle: _("Makes floating windows appear above tiled windows"),
          experimental: true,
          settings,
          bind: "float-always-on-top-enabled",
        }),
      ],
    });
    this.add_group({
      title: _("Non-tiling workspaces"),
      description: _("Disables tiling on specified workspaces. Starts from 0, separated by commas"),
      children: [
        new EntryRow({
          title: _("Example: 0,1,2"),
          settings,
          bind: "workspace-skip-tile",
        }),
      ],
    });
    if (!production) {
      this.add_group({
        title: _("Logger"),
        children: [
          new DropDownRow({
            title: _("Log level"),
            settings,
            bind: "log-level",
            items: Object.entries(Logger.LOG_LEVELS).map(([name, id]) => ({ id, name })),
            type: "u",
          }),
        ],
      });
    }
  }
}
