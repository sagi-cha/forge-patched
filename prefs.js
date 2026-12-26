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

// Gnome imports
import Gdk from "gi://Gdk";
import Gtk from "gi://Gtk";

import { ExtensionPreferences } from "resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js";

import { KeyboardPage } from "./lib/prefs/keyboard.js";
import { AppearancePage } from "./lib/prefs/appearance.js";
import { SettingsPage } from "./lib/prefs/settings.js";
import { FloatingPage } from "./lib/prefs/floating.js";
import { AnimationsPage } from "./lib/prefs/animations.js";
import { buildPrefsShell } from "./lib/prefs/shell.js";

export default class ForgeExtensionPreferences extends ExtensionPreferences {
  settings = this.getSettings();

  kbdSettings = this.getSettings("org.gnome.shell.extensions.forge-patched.keybindings");

  constructor(...args) {
    super(...args);
    const iconPath = this.dir.get_child("resources").get_child("icons").get_path();
    const iconTheme = Gtk.IconTheme.get_for_display(Gdk.Display.get_default());
    iconTheme.add_search_path(iconPath);
  }

  fillPreferencesWindow(window) {
    this.window = window;
    window._settings = this.settings;
    window._kbdSettings = this.kbdSettings;
    window.set_default_size(1000, 700);
    buildPrefsShell(window, {
      pages: [
        new SettingsPage(this),
        new AppearancePage(this),
        new AnimationsPage(this),
        new FloatingPage(this),
        new KeyboardPage(this),
      ],
    });
  }
}
