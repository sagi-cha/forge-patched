// Gnome imports
import Adw from "gi://Adw";
import Gtk from "gi://Gtk";
import GObject from "gi://GObject";
import { gettext as _ } from "resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js";

const SIDEBAR_BREAKPOINT = "max-width: 720sp";

/**
 * Builds the preferences window around an AdwOverlaySplitView: a persistent
 * navigation sidebar with the pages and a stack for their content.
 *
 * @param {Adw.PreferencesWindow} window
 * @param {{pages: any[]}} options
 */
export function buildPrefsShell(window, { pages }) {
  // The preferences service checks visible_page after fillPreferencesWindow;
  // it needs a stub page to see even though set_content replaces the view.
  window.add(new Adw.PreferencesPage());

  const stack = new Gtk.Stack({
    transition_type: Gtk.StackTransitionType.CROSSFADE,
    vexpand: true,
  });
  for (const page of pages) stack.add_named(page, page.title);

  const rootPage = new Adw.NavigationPage({ title: pages[0].title });
  const contentToolbar = new Adw.ToolbarView();
  const contentHeader = new Adw.HeaderBar();
  contentToolbar.add_top_bar(contentHeader);
  contentToolbar.set_content(stack);
  rootPage.set_child(contentToolbar);

  const navigation = new Adw.NavigationView();
  navigation.add(rootPage);

  const list = new Gtk.ListBox({
    css_classes: ["navigation-sidebar"],
    selection_mode: Gtk.SelectionMode.BROWSE,
    tab_behavior: Gtk.ListTabBehavior.ITEM,
  });
  pages.forEach((page) => list.append(createSidebarRow(page)));

  const sidebarBox = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL });
  sidebarBox.append(createSidebarHeader(window.get_title(), pages[0]));
  sidebarBox.append(
    new Gtk.ScrolledWindow({
      child: list,
      hscrollbar_policy: Gtk.PolicyType.NEVER,
      vexpand: true,
    })
  );

  const sidebarToolbar = new Adw.ToolbarView();
  sidebarToolbar.set_content(sidebarBox);

  const splitView = new Adw.OverlaySplitView({
    sidebar: sidebarToolbar,
    content: navigation,
  });

  const breakpoint = new Adw.Breakpoint({
    condition: Adw.BreakpointCondition.parse(SIDEBAR_BREAKPOINT),
  });
  breakpoint.add_setter(splitView, "collapsed", true);
  window.add_breakpoint(breakpoint);

  const toggle = new Gtk.ToggleButton({ css_classes: ["flat"] });
  splitView.bind_property(
    "show-sidebar",
    toggle,
    "active",
    GObject.BindingFlags.BIDIRECTIONAL | GObject.BindingFlags.SYNC_CREATE
  );
  splitView.bind_property("collapsed", toggle, "visible", GObject.BindingFlags.SYNC_CREATE);
  const syncToggle = () => {
    toggle.icon_name = toggle.active ? "sidebar-show-symbolic" : "sidebar-show-symbolic";
    toggle.tooltip_text = toggle.active ? _("Hide Sidebar") : _("Show Sidebar");
  };
  toggle.connect("notify::active", syncToggle);
  syncToggle();
  contentHeader.pack_start(toggle);

  list.connect("row-selected", (_list, row) => {
    if (!row) return;
    const page = pages[row.get_index()];
    if (stack.get_visible_child() === page) return;
    navigation.pop_to_page(rootPage);
    stack.set_visible_child(page);
    rootPage.set_title(page.title);
  });
  list.connect("row-activated", () => {
    navigation.pop_to_page(rootPage);
    if (splitView.collapsed) splitView.show_sidebar = false;
  });
  list.select_row(list.get_row_at_index(0));

  window.set_content(splitView);
}

function createSidebarRow(page) {
  const row = new Gtk.ListBoxRow();
  const box = new Gtk.Box({
    orientation: Gtk.Orientation.HORIZONTAL,
    spacing: 12,
    margin_top: 8,
    margin_bottom: 8,
    margin_start: 12,
    margin_end: 12,
  });
  if (page.icon_name) {
    box.append(new Gtk.Image({ icon_name: page.icon_name, pixel_size: 16 }));
  }
  box.append(new Gtk.Label({ label: page.title, xalign: 0, hexpand: true, ellipsize: 3 }));
  row.set_child(box);
  return row;
}

function createSidebarHeader(title, firstPage) {
  const box = new Gtk.Box({
    orientation: Gtk.Orientation.HORIZONTAL,
    spacing: 12,
    margin_top: 14,
    margin_bottom: 10,
    margin_start: 14,
    margin_end: 14,
  });
  box.append(
    new Gtk.Image({
      icon_name: firstPage.icon_name || "application-x-executable-symbolic",
      pixel_size: 40,
    })
  );
  const labels = new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    valign: Gtk.Align.CENTER,
  });
  labels.append(new Gtk.Label({ label: title || _("Forge"), xalign: 0, css_classes: ["title-4"] }));
  labels.append(
    new Gtk.Label({
      label: _("Tiling window manager"),
      xalign: 0,
      css_classes: ["dim-label", "caption"],
    })
  );
  box.append(labels);
  return box;
}
