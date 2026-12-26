// Gtk imports
import Gtk from "gi://Gtk";
import GObject from "gi://GObject";
import Adw from "gi://Adw";

// Gnome imports
import { gettext as _ } from "resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js";

// Extension imports
import { PreferencesPage, RemoveItemRow, ResetButton } from "./widgets.js";
import { ConfigManager } from "../shared/settings.js";

const DEFAULT_RULES = "[]";

function loadRules(settings) {
  try {
    const parsed = JSON.parse(settings.get_string("float-rules"));
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

function saveRules(settings, rules) {
  settings.set_string("float-rules", JSON.stringify(rules));
}

class FloatRuleRow extends Adw.ActionRow {
  static {
    GObject.registerClass(this);
  }

  constructor({ rule, onRemove, onChange }) {
    super();
    this._fields = {};
    this._updating = false;

    const box = new Gtk.Box({ spacing: 8, valign: Gtk.Align.CENTER });

    const types = ["title", "process"];
    const dropdown = Gtk.DropDown.new_from_strings([_("Window title"), _("Process name")]);
    dropdown.set_selected(
      Math.max(0, types.indexOf(rule.field === "process" ? "process" : "title"))
    );
    dropdown.valign = Gtk.Align.CENTER;
    dropdown.connect("notify::selected", () => {
      if (this._updating) return;
      this._fields.field = types[dropdown.get_selected()];
      onChange?.();
    });

    const entry = new Gtk.Entry({
      text: rule.pattern ?? "",
      placeholder_text: _("regular expression"),
      width_chars: 24,
      valign: Gtk.Align.CENTER,
    });
    entry.connect("changed", () => {
      if (this._updating) return;
      const text = entry.get_text();
      let valid = true;
      try {
        if (text.length) new RegExp(text);
      } catch (e) {
        valid = false;
      }
      if (valid) entry.remove_css_class("error");
      else entry.add_css_class("error");
      this._fields.pattern = text;
      onChange?.();
    });

    const remove = new Gtk.Button({
      icon_name: "user-trash-symbolic",
      tooltip_text: _("Remove rule"),
      css_classes: ["flat", "circular"],
      valign: Gtk.Align.CENTER,
    });
    remove.connect("clicked", () => onRemove?.());

    box.append(dropdown);
    box.append(entry);
    box.append(remove);
    this.add_suffix(box);

    this._fields = {
      field: types[dropdown.get_selected()],
      pattern: rule.pattern ?? "",
    };
  }

  get rule() {
    return { ...this._fields };
  }
}

export class FloatingPage extends PreferencesPage {
  static {
    GObject.registerClass(this);
  }

  constructor({ settings, dir }) {
    super({ title: _("Windows"), icon_name: "window-symbolic" });

    this.settings = settings;
    this.configMgr = new ConfigManager({ dir });

    this._ruleRows = [];

    const addRuleButton = new Gtk.Button({
      icon_name: "list-add-symbolic",
      tooltip_text: _("Add rule"),
      css_classes: ["flat"],
      valign: Gtk.Align.CENTER,
    });
    addRuleButton.connect("clicked", () => this._addRule({ field: "title", pattern: "" }, true));

    this.rulesGroup = this.add_group({
      title: _("Auto-float rules"),
      description: _(
        "Windows whose title or process name matches a regular expression are kept floating instead of being tiled."
      ),
      header_suffix: addRuleButton,
      children: [],
    });
    for (const rule of loadRules(settings)) this._addRule(rule, false);

    let overrides = this.configMgr.windowProps.overrides;
    this.rows = this.loadItemsFromConfig(overrides);

    this.floatingWindowGroup = this.add_group({
      title: _("Pinned floating windows"),
      description: _("Windows that will not be tiled, matched by application"),
      header_suffix: new ResetButton({ onReset: () => this.onResetHandler() }),
      children: this.rows,
    });
  }

  _addRule(rule, focusNew) {
    const row = new FloatRuleRow({
      rule,
      onChange: () => this._saveRules(),
      onRemove: () => {
        this._ruleRows = this._ruleRows.filter((r) => r !== row);
        this.rulesGroup.remove(row);
        this._saveRules();
      },
    });
    this._ruleRows.push(row);
    this.rulesGroup.add(row);
    if (focusNew) this._saveRules();
  }

  _saveRules() {
    const rules = this._ruleRows
      .map((row) => row.rule)
      .filter((rule) => rule.pattern && rule.pattern.length > 0);
    saveRules(this.settings, rules);
  }

  loadItemsFromConfig(overrides) {
    let children = [];
    for (let override of overrides) {
      if (override.mode === "float") {
        let itemrow = new RemoveItemRow({
          title: override.wmTitle ?? override.wmClass,
          subtitle: override.wmClass,
          onRemove: (item, parent) => this.onRemoveHandler(item, parent),
        });
        children.push(itemrow);
      }
    }
    return children;
  }

  onRemoveHandler(item, parent) {
    this.floatingWindowGroup.remove(parent);
    this.rows = this.rows.filter((row) => row != parent);
    const existing = this.configMgr.windowProps.overrides;
    const modified = existing.filter((row) => item != row.wmClass);
    this.saveOverrides(modified);
  }

  saveOverrides(modified) {
    if (modified) {
      this.configMgr.windowProps = {
        overrides: modified,
      };
      // Signal the main extension to reload floating overrides
      const changed = Math.floor(Date.now() / 1000);
      this.settings.set_uint("window-overrides-reload-trigger", changed);
    }
  }

  onResetHandler() {
    const defaultWindowProps = this.configMgr.loadDefaultWindowConfigContents();
    const original = defaultWindowProps.overrides;
    this.saveOverrides(original);

    for (const child of this.rows) {
      this.floatingWindowGroup.remove(child);
    }

    this.rows = this.loadItemsFromConfig(original);
    for (const item of this.rows) {
      this.floatingWindowGroup.add(item);
    }
  }
}
