// Gnome imports
import Adw from "gi://Adw";
import GObject from "gi://GObject";

// Extension Imports
import { gettext as _ } from "resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js";

// Prefs UI
import { PreferencesPage, RadioRow, ShortcutRow } from "./widgets.js";

const GROUPS = [
  ["window-", "Windows"],
  ["con-", "Containers"],
  ["workspace-", "Workspaces"],
  ["other", "Miscellaneous"],
];

function humanize(key) {
  const name = key.replace(/^(window|con|workspace)-/, "").replace(/-/g, " ");
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function groupFor(key) {
  const match = GROUPS.find(([prefix]) => prefix !== "other" && key.startsWith(prefix));
  return match ? match[1] : GROUPS[GROUPS.length - 1][1];
}

export class KeyboardPage extends PreferencesPage {
  static {
    GObject.registerClass(this);
  }

  constructor({ kbdSettings }) {
    super({ title: _("Keybindings"), icon_name: "input-keyboard-symbolic" });

    this.add_group({
      title: _("Drag-and-drop modifier key"),
      description: _(
        "Change the modifier key for tiling windows via drag-and-drop. Select 'None' to always tile"
      ),
      children: [
        new RadioRow({
          title: _("Modifier key"),
          settings: kbdSettings,
          bind: "mod-mask-mouse-tile",
          options: {
            Super: _("Super"),
            Ctrl: _("Ctrl"),
            Alt: _("Alt"),
            None: _("None"),
          },
        }),
      ],
    });

    const keys = kbdSettings
      .list_keys()
      .filter((key) => key !== "mod-mask-mouse-tile")
      .sort((a, b) => a.localeCompare(b));

    const grouped = new Map(GROUPS.map(([, label]) => [label, []]));
    for (const key of keys) grouped.get(groupFor(key)).push(key);

    const expanders = [];
    for (const [, title] of GROUPS) {
      const list = grouped.get(title) ?? [];
      if (list.length === 0) continue;
      const expander = new Adw.ExpanderRow({
        title: _(title),
        subtitle: _("%s shortcuts").format(list.length),
      });
      for (const key of list) {
        expander.add_row(
          new ShortcutRow({
            title: humanize(key),
            settings: kbdSettings,
            bind: key,
          })
        );
      }
      expanders.push(expander);
    }
    this.add_group({
      title: _("Shortcuts"),
      description: _("Click Record and press a key combination. Esc cancels."),
      children: expanders,
    });
  }
}
