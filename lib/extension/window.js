/*
 * This file is part of the Forge extension for GNOME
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
import GLib from "gi://GLib";
import Clutter from "gi://Clutter";
import GObject from "gi://GObject";
import Meta from "gi://Meta";
import St from "gi://St";

// Gnome Shell imports
import { gettext as _ } from "resource:///org/gnome/shell/extensions/extension.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import { PACKAGE_VERSION } from "resource:///org/gnome/shell/misc/config.js";

// Shared state
import { Logger } from "../shared/logger.js";

// App imports
import * as Utils from "./utils.js";
import { Keybindings } from "./keybindings.js";
import { WindowAnimator } from "./window-animation.js";
import {
  Tree,
  Queue,
  Node,
  POSITION,
  LAYOUT_TYPES,
  ORIENTATION_TYPES,
  NODE_TYPES,
} from "./tree.js";
import { production } from "../shared/settings.js";

/** @typedef {import('../../extension.js').default} ForgeExtension */

export const WINDOW_MODES = Utils.createEnum(["FLOAT", "TILE", "GRAB_TILE", "DEFAULT"]);

// Simplify the grab modes
export const GRAB_TYPES = Utils.createEnum(["RESIZING", "MOVING", "UNKNOWN"]);

// The longest a window waits for its new place without progress (see moveAll)
const MOVE_MAX_WAIT_MS = 500;

export class WindowManager extends GObject.Object {
  static {
    GObject.registerClass(this);
  }

  /** @type {ForgeExtension} */
  ext;

  /** @param {ForgeExtension} ext */
  constructor(ext) {
    super();
    this.ext = ext;
    this.prefsTitle = `Forge ${_("Settings")} - ${
      !production ? "DEV" : `${PACKAGE_VERSION}-${ext.metadata.version}`
    }`;
    this.purgeWindowIdOverrides();
    this.reloadWindowOverrides();
    this._kbd = this.ext.keybindings;
    this._tree = new Tree(this);
    this.eventQueue = new Queue();
    this.theme = this.ext.theme;
    this.lastFocusedWindow = null;
    this.shouldFocusOnHover = this.ext.settings.get_boolean("focus-on-hover-enabled");
    this._previewHint = null;
    this._suppressMoveAnimation = false;
    this._settleTimers = new Map();
    this.windowAnim = new WindowAnimator(ext.settings);
    this._floatRulesRaw = null;
    this._floatRules = [];

    Logger.info("forge initialized");

    if (this.shouldFocusOnHover) {
      // Start the pointer loop to observe the pointer position
      // and change the focus window accordingly
      this.pointerLoopInit();
    }
  }

  pointerLoopInit() {
    if (this._pointerFocusTimeoutId) {
      GLib.Source.remove(this._pointerFocusTimeoutId);
    }

    this._pointerFocusTimeoutId = GLib.timeout_add(
      GLib.PRIORITY_DEFAULT,
      16,
      this._focusWindowUnderPointer.bind(this)
    );
  }

  addFloatOverride(metaWindow, withWmId) {
    let currentProps = this.ext.configMgr.windowProps;
    let overrides = currentProps.overrides;
    let wmClass = metaWindow.get_wm_class();
    let wmId = metaWindow.get_id();

    for (let override of overrides) {
      // if the window is already floating (a rule for another window of the
      // same class must not keep this one from floating)
      if (
        override.wmClass === wmClass &&
        override.mode === "float" &&
        !override.wmTitle &&
        (!override.wmId || (withWmId && override.wmId === wmId))
      )
        return;
    }
    overrides.push({
      wmClass: wmClass,
      wmId: withWmId ? wmId : undefined,
      mode: "float",
    });

    // Save the updated overrides back to the ConfigManager
    currentProps.overrides = overrides;
    this.ext.configMgr.windowProps = currentProps;
  }

  removeFloatOverride(metaWindow, withWmId) {
    let currentProps = this.ext.configMgr.windowProps;
    let overrides = currentProps.overrides;
    let wmClass = metaWindow.get_wm_class();
    let wmId = metaWindow.get_id();
    overrides = overrides.filter(
      (override) =>
        !(
          override.wmClass === wmClass &&
          // rules with a Title are written by the user and peristent
          !override.wmTitle &&
          (!withWmId || override.wmId === wmId)
        )
    );

    // Save the updated overrides back to the ConfigManager
    currentProps.overrides = overrides;
    this.ext.configMgr.windowProps = currentProps;
  }

  toggleFloatingMode(action, metaWindow) {
    let nodeWindow = this.findNodeWindow(metaWindow);
    if (!nodeWindow || !(action || action.mode)) return;
    if (nodeWindow.nodeType !== NODE_TYPES.WINDOW) return;

    let withWmId = action.name === "FloatToggle";
    let floatingExempt = this.isFloatingExempt(metaWindow);

    if (floatingExempt) {
      this.removeFloatOverride(metaWindow, withWmId);
      this.windowProps = this.ext.configMgr.windowProps;
      if (!this.isActiveWindowWorkspaceTiled(metaWindow)) {
        nodeWindow.mode = WINDOW_MODES.FLOAT;
      } else {
        nodeWindow.mode = WINDOW_MODES.TILE;
      }
    } else {
      this.addFloatOverride(metaWindow, withWmId);
      this.windowProps = this.ext.configMgr.windowProps;
      nodeWindow.mode = WINDOW_MODES.FLOAT;
    }
  }

  queueEvent(eventObj, interval = 220) {
    // Only one event runs per interval: a burst of focus changes used to
    // queue hundreds of identical events, replayed for minutes afterwards.
    if (eventObj.coalesce && this.eventQueue.has((e) => e.name === eventObj.name)) return;
    this.eventQueue.enqueue(eventObj);

    if (!this._queueSourceId) {
      this._queueSourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, interval, () => {
        const currEventObj = this.eventQueue.dequeue();
        if (currEventObj) {
          currEventObj.callback();
        }
        const result = this.eventQueue.length !== 0;
        if (!result) {
          this._queueSourceId = 0;
        }
        return result;
      });
    }
  }

  /**
   * This is the central place to bind all the non-window signals.
   */
  _bindSignals() {
    if (this._signalsBound) return;

    const display = global.display;
    const shellWm = global.window_manager;

    this._displaySignals = [
      display.connect("window-created", (_display, metaWindow) =>
        this.trackWindowWhenMapped(metaWindow)
      ),
      display.connect("grab-op-begin", this._handleGrabOpBegin.bind(this)),
      display.connect("window-entered-monitor", (_, monitor, metaWindow) => {
        this.updateMetaWorkspaceMonitor("window-entered-monitor", monitor, metaWindow);
        this.trackCurrentMonWs();
      }),
      display.connect("grab-op-end", this._handleGrabOpEnd.bind(this)),
      display.connect("showing-desktop-changed", () => {
        this.hideWindowBorders();
        this.updateDecorationLayout();
      }),
      display.connect("in-fullscreen-changed", () => {
        this.renderTree("full-screen-changed");
      }),
      display.connect("workareas-changed", (_display) => {
        if (global.display.get_n_monitors() == 0) {
          Logger.debug(`workareas-changed: no monitors, ignoring signal`);
          return;
        }
        if (this.tree.getNodeByType("WINDOW").length > 0) {
          let workspaceReload = this.workspaceAdded || this.workspaceRemoved;
          if (workspaceReload) {
            this.trackCurrentWindows();
            this.workspaceRemoved = false;
            this.workspaceAdded = false;
          } else {
            this.renderTree("workareas-changed");
          }
        }
      }),
    ];

    this._windowManagerSignals = [
      shellWm.connect("minimize", () => {
        this.hideWindowBorders();
        let focusNodeWindow = this.tree.findNode(this.focusMetaWindow);
        if (focusNodeWindow) {
          if (this.tree.getTiledChildren(focusNodeWindow.parentNode.childNodes).length === 0) {
            this.tree.resetSiblingPercent(focusNodeWindow.parentNode.parentNode);
          }
          this.tree.resetSiblingPercent(focusNodeWindow.parentNode);
        }

        let prevFrozen = this._freezeRender;
        if (prevFrozen) this.unfreezeRender();
        this.renderTree("minimize");
        if (prevFrozen) this.freezeRender();
      }),
      shellWm.connect("unminimize", () => {
        let focusNodeWindow = this.tree.findNode(this.focusMetaWindow);
        if (focusNodeWindow) {
          this.tree.resetSiblingPercent(focusNodeWindow.parentNode);
        }

        let prevFrozen = this._freezeRender;
        if (prevFrozen) this.unfreezeRender();
        this.renderTree("unminimize");
        if (prevFrozen) this.freezeRender();
      }),
      shellWm.connect("show-tile-preview", (_, _metaWindow, _rect, _num) => {
        // Empty
      }),
    ];

    const globalWsm = global.workspace_manager;

    this._workspaceManagerSignals = [
      globalWsm.connect("showing-desktop-changed", () => {
        this.hideWindowBorders();
        this.updateDecorationLayout();
      }),
      globalWsm.connect("workspace-added", (_, wsIndex) => {
        this.tree.addWorkspace(wsIndex);
        this.trackCurrentMonWs();
        this.workspaceAdded = true;
        this.renderTree("workspace-added");
      }),
      globalWsm.connect("workspace-removed", (_, wsIndex) => {
        this.tree.removeWorkspace(wsIndex);
        this.trackCurrentMonWs();
        this.workspaceRemoved = true;
        this.updateDecorationLayout();
        this.renderTree("workspace-removed");
      }),
      globalWsm.connect("active-workspace-changed", () => {
        this.hideWindowBorders();
        this.trackCurrentMonWs();
        this.updateDecorationLayout();
        this.renderTree("active-workspace-changed");
      }),
    ];

    let numberOfWorkspaces = globalWsm.get_n_workspaces();

    for (let i = 0; i < numberOfWorkspaces; i++) {
      let workspace = globalWsm.get_workspace_by_index(i);
      this.bindWorkspaceSignals(workspace);
    }

    let settings = this.ext.settings;

    settings.connect("changed", (_, settingName) => {
      switch (settingName) {
        case "window-overrides-reload-trigger":
          // Reload window overrides when triggered by preferences
          // This prevents the main extension from overwriting changes made by preferences
          this.reloadWindowOverrides();
          break;
        case "focus-border-toggle":
        case "float-rules":
          this.renderTree(settingName);
          break;
        case "focus-on-hover-enabled":
          this.shouldFocusOnHover = settings.get_boolean(settingName);

          if (this.shouldFocusOnHover) {
            this.pointerLoopInit();
          }

          break;
        case "tiling-mode-enabled":
          this.renderTree(settingName);
          break;
        case "window-gap-size-increment":
        case "window-gap-size":
        case "window-gap-hidden-on-single":
        case "workspace-skip-tile":
          this.renderTree(settingName, true);
          break;
        case "stacked-tiling-mode-enabled":
          if (!settings.get_boolean(settingName)) {
            let stackedNodes = this.tree.getNodeByLayout(LAYOUT_TYPES.STACKED);
            stackedNodes.forEach((node) => {
              node.prevLayout = node.layout;
              node.layout = this.determineSplitLayout();
            });
          } else {
            let hSplitNodes = this.tree.getNodeByLayout(LAYOUT_TYPES.HSPLIT);
            let vSplitNodes = this.tree.getNodeByLayout(LAYOUT_TYPES.VSPLIT);
            Array.prototype.push.apply(hSplitNodes, vSplitNodes);
            hSplitNodes.forEach((node) => {
              if (node.prevLayout && node.prevLayout === LAYOUT_TYPES.STACKED) {
                node.layout = LAYOUT_TYPES.STACKED;
              }
            });
          }
          this.renderTree(settingName);
          break;
        case "tabbed-tiling-mode-enabled":
          if (!settings.get_boolean(settingName)) {
            let tabbedNodes = this.tree.getNodeByLayout(LAYOUT_TYPES.TABBED);
            tabbedNodes.forEach((node) => {
              node.prevLayout = node.layout;
              node.layout = this.determineSplitLayout();
            });
          } else {
            let hSplitNodes = this.tree.getNodeByLayout(LAYOUT_TYPES.HSPLIT);
            let vSplitNodes = this.tree.getNodeByLayout(LAYOUT_TYPES.VSPLIT);
            Array.prototype.push.apply(hSplitNodes, vSplitNodes);
            hSplitNodes.forEach((node) => {
              if (node.prevLayout && node.prevLayout === LAYOUT_TYPES.TABBED) {
                node.layout = LAYOUT_TYPES.TABBED;
              }
            });
          }
          this.renderTree(settingName);
          break;
        case "css-updated":
          this.theme.reloadStylesheet();
          break;
        case "float-always-on-top-enabled":
          if (!settings.get_boolean(settingName)) {
            this.cleanupAlwaysFloat();
          } else {
            this.restoreAlwaysFloat();
          }
          break;
        default:
          break;
      }
    });

    this._overviewSignals = [
      Main.overview.connect("hiding", () => {
        this.fromOverview = true;
        const eventObj = {
          name: "focus-after-overview",
          callback: () => {
            const focusNodeWindow = this.tree.findNode(this.focusMetaWindow);
            this.updateStackedFocus(focusNodeWindow);
            this.updateTabbedFocus(focusNodeWindow);
          },
        };
        this.queueEvent(eventObj);
      }),
      Main.overview.connect("showing", () => {
        this.toOverview = true;
      }),
    ];

    this._signalsBound = true;
  }

  cleanupAlwaysFloat() {
    // remove the setting for each node window
    this.allNodeWindows.forEach((w) => {
      if (w.mode === WINDOW_MODES.FLOAT) {
        w.nodeValue.is_above() && w.nodeValue.unmake_above();
      }
    });
  }

  restoreAlwaysFloat() {
    this.allNodeWindows.forEach((w) => {
      if (w.mode === WINDOW_MODES.FLOAT) {
        !w.nodeValue.is_above() && w.nodeValue.make_above();
      }
    });
  }

  trackCurrentMonWs() {
    let metaWindow = this.focusMetaWindow;
    if (!metaWindow) return;
    const currentMonitor = global.display.get_current_monitor();
    const currentWorkspace = global.display.get_workspace_manager().get_active_workspace_index();

    if (!metaWindow.get_workspace()) return;
    let currentMonWs = this.monWsKey(currentMonitor, currentWorkspace);
    let activeMetaMonWs = this.monWsKey(
      metaWindow.get_monitor(),
      metaWindow.get_workspace().index()
    );
    // Not only ws<current>: the other monitors' layout may live elsewhere
    const monitorNodes = this.monitorNodesShownOn(currentWorkspace);

    if (monitorNodes.length === 0) {
      return;
    }

    // Search for all the valid windows on the workspace
    const monWindows = monitorNodes.flatMap((monitorNode) => {
      return monitorNode
        .getNodeByType(NODE_TYPES.WINDOW)
        .filter(
          (w) =>
            !w.nodeValue.minimized &&
            w.isTile() &&
            w.nodeValue !== metaWindow &&
            // The searched window should be on the same monitor workspace
            // This ensures that Forge already updated the workspace node tree:
            currentMonWs === activeMetaMonWs
        )
        .map((w) => w.nodeValue);
    });

    this.sortedWindows = global.display.sort_windows_by_stacking(monWindows).reverse();
  }

  // TODO move this to workspace.js
  bindWorkspaceSignals(metaWorkspace) {
    if (metaWorkspace) {
      if (!metaWorkspace.workspaceSignals) {
        let workspaceSignals = [
          metaWorkspace.connect("window-added", (_, metaWindow) => {
            if (!this._wsWindowAddSrcId) {
              this._wsWindowAddSrcId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
                this.updateMetaWorkspaceMonitor(
                  "window-added",
                  metaWindow.get_monitor(),
                  metaWindow
                );
                this._wsWindowAddSrcId = 0;
                return false;
              });
            }
          }),
        ];
        metaWorkspace.workspaceSignals = workspaceSignals;
      }
    }
  }

  // TODO move this in command.js
  command(action) {
    let focusWindow = this.focusMetaWindow;
    // Do not check if the node window is null, some of the commands do not need the focus window
    let focusNodeWindow = this.findNodeWindow(focusWindow);
    let currentLayout;

    switch (action.name) {
      case "FloatNonPersistentToggle":
      case "FloatToggle":
      case "FloatClassToggle":
        this.toggleFloatingMode(action, focusWindow);

        const rectRequest = {
          x: action.x,
          y: action.y,
          width: action.width,
          height: action.height,
        };

        let moveRect = {
          x: Utils.resolveX(rectRequest, focusWindow),
          y: Utils.resolveY(rectRequest, focusWindow),
          width: Utils.resolveWidth(rectRequest, focusWindow),
          height: Utils.resolveHeight(rectRequest, focusWindow),
        };

        this.move(focusWindow, moveRect);

        // The focused window may not be tracked by Forge
        if (!focusNodeWindow) break;
        let existParent = focusNodeWindow.parentNode;

        if (this.tree.getTiledChildren(existParent.childNodes).length <= 1) {
          existParent.percent = 0.0;
          this.tree.resetSiblingPercent(existParent.parentNode);
        }

        this.tree.resetSiblingPercent(existParent);
        this.renderTree("float-toggle", true);
        break;
      case "Move":
        this.unfreezeRender();
        let moveDirection = Utils.resolveDirection(action.direction);
        let prev = focusNodeWindow;
        let moved = this.tree.move(focusNodeWindow, moveDirection);
        if (!focusNodeWindow) {
          focusNodeWindow = this.findNodeWindow(this.focusMetaWindow);
        }
        this.queueEvent({
          name: "move",
          callback: () => {
            if (this.eventQueue.length <= 0) {
              this.unfreezeRender();
              if (focusNodeWindow.parentNode.layout === LAYOUT_TYPES.STACKED) {
                focusNodeWindow.parentNode.appendChild(focusNodeWindow);
                focusNodeWindow.nodeValue.raise();
                focusNodeWindow.nodeValue.activate(global.display.get_current_time());
                this.renderTree("move-stacked-queue");
              }
              if (focusNodeWindow.parentNode.layout === LAYOUT_TYPES.TABBED) {
                focusNodeWindow.nodeValue.raise();
                focusNodeWindow.nodeValue.activate(global.display.get_current_time());
                if (prev) prev.parentNode.lastTabFocus = prev.nodeValue;
                this.renderTree("move-tabbed-queue");
              }
            }
            // Not gated on an empty queue: another event queued behind this
            // (e.g. a focus change from the move itself) skipped the warp,
            // leaving the pointer on the window it came from.
            this.movePointerWith(focusNodeWindow);
          },
        });
        if (moved) {
          if (prev) prev.parentNode.lastTabFocus = prev.nodeValue;
          this.renderTree("move-window");
        }

        break;
      case "Focus":
        let focusDirection = Utils.resolveDirection(action.direction);
        focusNodeWindow = this.tree.focus(focusNodeWindow, focusDirection);
        if (!focusNodeWindow) {
          focusNodeWindow = this.findNodeWindow(this.focusMetaWindow);
        }
        break;
      case "Swap":
        if (!focusNodeWindow) return;
        this.unfreezeRender();
        let swapDirection = Utils.resolveDirection(action.direction);
        this.tree.swap(focusNodeWindow, swapDirection);
        focusNodeWindow.nodeValue.raise();
        this.updateTabbedFocus(focusNodeWindow);
        this.updateStackedFocus(focusNodeWindow);
        this.movePointerWith(focusNodeWindow);
        this.renderTree("swap", true);
        break;
      case "Split":
        if (!focusNodeWindow) return;
        currentLayout = focusNodeWindow.parentNode.layout;
        if (currentLayout === LAYOUT_TYPES.STACKED || currentLayout === LAYOUT_TYPES.TABBED) {
          return;
        }
        let orientation = action.orientation
          ? action.orientation.toUpperCase()
          : ORIENTATION_TYPES.NONE;
        this.tree.split(focusNodeWindow, orientation);
        this.renderTree("split");
        break;
      case "LayoutToggle":
        if (!focusNodeWindow) return;
        currentLayout = focusNodeWindow.parentNode.layout;
        if (currentLayout === LAYOUT_TYPES.HSPLIT) {
          focusNodeWindow.parentNode.layout = LAYOUT_TYPES.VSPLIT;
        } else if (currentLayout === LAYOUT_TYPES.VSPLIT) {
          focusNodeWindow.parentNode.layout = LAYOUT_TYPES.HSPLIT;
        }
        this.tree.attachNode = focusNodeWindow.parentNode;
        this.renderTree("layout-split-toggle");
        break;
      case "FocusBorderToggle":
        let focusBorderEnabled = this.ext.settings.get_boolean("focus-border-toggle");
        this.ext.settings.set_boolean("focus-border-toggle", !focusBorderEnabled);
        break;
      case "TilingModeToggle":
        // FIXME, not sure if this toggle is still needed from a use case
        // perspective, since Extension.disable also should do the same thing.
        let tilingModeEnabled = this.ext.settings.get_boolean("tiling-mode-enabled");
        this.ext.settings.set_boolean("tiling-mode-enabled", !tilingModeEnabled);
        if (tilingModeEnabled) {
          this.floatAllWindows();
        } else {
          this.unfloatAllWindows();
        }
        this.renderTree(`tiling-mode-toggle ${!tilingModeEnabled}`);
        break;
      case "GapSize":
        let gapIncrement = this.ext.settings.get_uint("window-gap-size-increment");
        let amount = action.amount;
        gapIncrement = gapIncrement + amount;
        if (gapIncrement < 0) gapIncrement = 0;
        if (gapIncrement > 8) gapIncrement = 8;
        this.ext.settings.set_uint("window-gap-size-increment", gapIncrement);
        break;
      case "WorkspaceActiveTileToggle":
        let activeWorkspace = global.workspace_manager.get_active_workspace_index();
        let skippedWorkspaces = this.ext.settings.get_string("workspace-skip-tile");
        let workspaceSkipped = false;
        let skippedArr = [];
        if (skippedWorkspaces.length === 0) {
          skippedArr.push(`${activeWorkspace}`);
          this.floatWorkspace(activeWorkspace);
        } else {
          skippedArr = skippedWorkspaces.split(",");

          for (let i = 0; i < skippedArr.length; i++) {
            if (`${skippedArr[i]}` === `${activeWorkspace}`) {
              workspaceSkipped = true;
              break;
            }
          }

          if (workspaceSkipped) {
            // tile this workspace
            let indexWs = skippedArr.indexOf(`${activeWorkspace}`);
            skippedArr.splice(indexWs, 1);
            this.unfloatWorkspace(activeWorkspace);
          } else {
            // skip tiling workspace
            skippedArr.push(`${activeWorkspace}`);
            this.floatWorkspace(activeWorkspace);
          }
        }
        this.ext.settings.set_string("workspace-skip-tile", skippedArr.toString());
        this.renderTree("workspace-toggle");
        break;
      case "LayoutStackedToggle":
        if (!focusNodeWindow) return;
        if (!this.ext.settings.get_boolean("stacked-tiling-mode-enabled")) return;

        if (focusNodeWindow.parentNode.isMonitor()) {
          this.tree.split(focusNodeWindow, ORIENTATION_TYPES.HORIZONTAL, true);
        }

        currentLayout = focusNodeWindow.parentNode.layout;

        if (currentLayout === LAYOUT_TYPES.STACKED) {
          focusNodeWindow.parentNode.layout = this.determineSplitLayout();
          this.tree.resetSiblingPercent(focusNodeWindow.parentNode);
        } else {
          if (currentLayout === LAYOUT_TYPES.TABBED) {
            focusNodeWindow.parentNode.lastTabFocus = null;
          }
          focusNodeWindow.parentNode.layout = LAYOUT_TYPES.STACKED;
          let lastChild = focusNodeWindow.parentNode.lastChild;
          if (lastChild.nodeType === NODE_TYPES.WINDOW) {
            lastChild.nodeValue.activate(global.display.get_current_time());
          }
        }
        this.unfreezeRender();
        this.tree.attachNode = focusNodeWindow.parentNode;
        this.renderTree("layout-stacked-toggle");
        break;
      case "LayoutTabbedToggle":
        if (!focusNodeWindow) return;
        if (!this.ext.settings.get_boolean("tabbed-tiling-mode-enabled")) return;

        if (focusNodeWindow.parentNode.isMonitor()) {
          this.tree.split(focusNodeWindow, ORIENTATION_TYPES.HORIZONTAL, true);
        }

        currentLayout = focusNodeWindow.parentNode.layout;

        if (currentLayout === LAYOUT_TYPES.TABBED) {
          focusNodeWindow.parentNode.layout = this.determineSplitLayout();
          this.tree.resetSiblingPercent(focusNodeWindow.parentNode);
          focusNodeWindow.parentNode.lastTabFocus = null;
        } else {
          focusNodeWindow.parentNode.layout = LAYOUT_TYPES.TABBED;
          focusNodeWindow.parentNode.lastTabFocus = focusNodeWindow.nodeValue;
        }
        this.unfreezeRender();
        this.tree.attachNode = focusNodeWindow.parentNode;
        this.renderTree("layout-tabbed-toggle");
        break;
      case "CancelOperation":
        if (focusNodeWindow.mode === WINDOW_MODES.GRAB_TILE) {
          this.cancelGrab = true;
        }
        break;
      case "PrefsOpen":
        let existWindow = Utils.findWindowWith(this.prefsTitle);
        if (existWindow && existWindow.get_workspace()) {
          existWindow
            .get_workspace()
            .activate_with_focus(existWindow, global.display.get_current_time());
          this.moveCenter(existWindow);
        } else {
          this.ext.openPreferences();
        }
        break;
      case "WindowSwapLastActive":
        if (focusNodeWindow) {
          let lastActiveWindow = global.display.get_tab_next(
            Meta.TabList.NORMAL,
            global.display.get_workspace_manager().get_active_workspace(),
            focusNodeWindow.nodeValue,
            false
          );
          let lastActiveNodeWindow = this.tree.findNode(lastActiveWindow);
          this.tree.swapPairs(lastActiveNodeWindow, focusNodeWindow);
          this.movePointerWith(focusNodeWindow);
          this.renderTree("swap-last-active");
        }
        break;
      case "SnapLayoutMove":
        if (focusNodeWindow) {
          let workareaRect = focusNodeWindow.nodeValue.get_work_area_current_monitor();
          let layoutAmount = action.amount;
          let layoutDirection = action.direction.toUpperCase();
          let layout = {};
          let processGap = false;

          switch (layoutDirection) {
            case "LEFT":
              layout.width = layoutAmount * workareaRect.width;
              layout.height = workareaRect.height;
              layout.x = workareaRect.x;
              layout.y = workareaRect.y;
              processGap = true;
              break;
            case "RIGHT":
              layout.width = layoutAmount * workareaRect.width;
              layout.height = workareaRect.height;
              layout.x = workareaRect.x + (workareaRect.width - layout.width);
              layout.y = workareaRect.y;
              processGap = true;
              break;
            case "CENTER":
              let metaRect = this.focusMetaWindow.get_frame_rect();
              layout.x = "center";
              layout.y = "center";
              layout = {
                x: Utils.resolveX(layout, this.focusMetaWindow),
                y: Utils.resolveY(layout, this.focusMetaWindow),
                width: metaRect.width,
                height: metaRect.height,
              };
              break;
            default:
              break;
          }
          focusNodeWindow.rect = layout;
          if (processGap) {
            focusNodeWindow.rect = this.tree.processGap(focusNodeWindow);
          }
          if (!focusNodeWindow.isFloat()) {
            this.addFloatOverride(focusNodeWindow.nodeValue, false);
          }
          this.move(focusNodeWindow.nodeValue, focusNodeWindow.rect);
          this.queueEvent({
            name: "snap-layout-move",
            callback: () => {
              this.renderTree("snap-layout-move");
            },
          });
          break;
        }

      case "ShowTabDecorationToggle":
        if (!focusNodeWindow) return;
        if (!this.ext.settings.get_boolean("tabbed-tiling-mode-enabled")) return;

        let showTabs = this.ext.settings.get_boolean("showtab-decoration-enabled");
        this.ext.settings.set_boolean("showtab-decoration-enabled", !showTabs);

        this.unfreezeRender();
        this.tree.attachNode = focusNodeWindow.parentNode;
        this.renderTree("showtab-decoration-enabled");
        break;

      case "WindowResizeRight":
        this.resize(Meta.GrabOp.KEYBOARD_RESIZING_E, action.amount);
        break;

      case "WindowResizeLeft":
        this.resize(Meta.GrabOp.KEYBOARD_RESIZING_W, action.amount);
        break;

      case "WindowResizeTop":
        this.resize(Meta.GrabOp.KEYBOARD_RESIZING_N, action.amount);
        break;

      case "WindowResizeBottom":
        this.resize(Meta.GrabOp.KEYBOARD_RESIZING_S, action.amount);
        break;

      default:
        break;
    }
  }

  resize(grabOp, amount) {
    let metaWindow = this.focusMetaWindow;
    let display = global.display;
    if (!metaWindow) return; // no focused window, e.g. an empty workspace

    this._handleGrabOpBegin(display, metaWindow, grabOp);

    let rect = metaWindow.get_frame_rect();
    let direction = Utils.directionFromGrab(grabOp);

    switch (direction) {
      case Meta.MotionDirection.RIGHT:
        rect.width = rect.width + amount;
        break;
      case Meta.MotionDirection.LEFT:
        rect.width = rect.width + amount;
        rect.x = rect.x - amount;
        break;
      case Meta.MotionDirection.UP:
        // top edge: keep the bottom edge in place
        rect.height = rect.height + amount;
        rect.y = rect.y - amount;
        break;
      case Meta.MotionDirection.DOWN:
        // bottom edge: keep the top edge in place
        rect.height = rect.height + amount;
        break;
    }
    this.move(metaWindow, rect);
    this.queueEvent(
      {
        name: "manual-resize",
        callback: () => {
          if (this.eventQueue.length === 0) {
            this._handleGrabOpEnd(display, metaWindow, grabOp);
          }
        },
      },
      50
    );
  }

  disable() {
    this._destroyPreviewHint();
    this._clearSettleTimers();
    Utils._disableDecorations();
    this._removeSignals();
    this.disabled = true;
    Logger.debug(`extension:disable`);
  }

  enable() {
    this._bindSignals();
    this.reloadTree("enable");
    Logger.debug(`extension:enable`);
  }

  findNodeWindow(metaWindow) {
    return this.tree.findNode(metaWindow);
  }

  get focusMetaWindow() {
    return global.display.get_focus_window();
  }

  get tree() {
    if (!this._tree) {
      this._tree = new Tree(this);
    }
    return this._tree;
  }

  get kbd() {
    if (!this._kbd) {
      this._kbd = new Keybindings(this.ext);
      this.ext.keybindings = this._kbd;
    }

    return this._kbd;
  }

  get windowsActiveWorkspace() {
    let wsManager = global.workspace_manager;
    return global.display.get_tab_list(Meta.TabList.NORMAL_ALL, wsManager.get_active_workspace());
  }

  get windowsAllWorkspaces() {
    let wsManager = global.workspace_manager;
    let windowsAll = [];

    for (let i = 0; i < wsManager.get_n_workspaces(); i++) {
      Array.prototype.push.apply(
        windowsAll,
        global.display.get_tab_list(Meta.TabList.NORMAL_ALL, wsManager.get_workspace_by_index(i))
      );
    }
    windowsAll.sort((w1, w2) => {
      return w1.get_stable_sequence() - w2.get_stable_sequence();
    });
    return windowsAll;
  }

  getWindowsOnWorkspace(workspaceIndex) {
    const workspaceNode = this.tree.findNode(`ws${workspaceIndex}`);
    const workspaceWindows = workspaceNode.getNodeByType(NODE_TYPES.WINDOW);
    return workspaceWindows;
  }

  determineSplitLayout() {
    // if the monitor width is less than height, the monitor could be vertical orientation;
    let monitorRect = global.display.get_monitor_geometry(global.display.get_current_monitor());
    if (monitorRect.width < monitorRect.height) {
      return LAYOUT_TYPES.VSPLIT;
    }
    return LAYOUT_TYPES.HSPLIT;
  }

  floatWorkspace(workspaceIndex) {
    const workspaceWindows = this.getWindowsOnWorkspace(workspaceIndex);
    if (!workspaceWindows) return;
    workspaceWindows.forEach((w) => {
      w.float = true;
    });
  }

  unfloatWorkspace(workspaceIndex) {
    const workspaceWindows = this.getWindowsOnWorkspace(workspaceIndex);
    if (!workspaceWindows) return;
    workspaceWindows.forEach((w) => {
      w.tile = true;
    });
  }

  hideActorBorder(actor) {
    if (actor.border) {
      actor.border.hide();
    }
    if (actor.splitBorder) {
      actor.splitBorder.hide();
    }
  }

  hideWindowBorders() {
    this.tree.nodeWindows.forEach((nodeWindow) => {
      let actor = nodeWindow.windowActor;
      if (actor) {
        this.hideActorBorder(actor);
      }
      if (nodeWindow.parentNode.isTabbed()) {
        if (nodeWindow.tab) {
          // TODO: review the cleanup of the tab:St.Widget variable
          try {
            nodeWindow.tab.remove_style_class_name("window-tabbed-tab-active");
          } catch (e) {
            // Logger.warn(e);
          }
        }
      }
    });
  }

  /**
   * Unmaximize a window only if it is maximized on at least one axis.
   *
   * On Mutter 51, unmaximizing a window that is not maximized is no longer a
   * no-op: meta_window_process_config() then moves it to its last configured
   * rect. A window whose configured rect lies elsewhere (e.g. a tile on another
   * monitor restored by session management) was sent back there before every
   * move and bounced between that rect and its Forge tile on each render.
   * Side-tiled windows are maximized vertically, so they are still untiled.
   */
  unmaximizeIfMaximized(metaWindow) {
    if (!this.isMaximizedOnAnyAxis(metaWindow)) return;
    try {
      // GNOME 49+: unmaximize() is set_unmaximize_flags(BOTH), call it once
      metaWindow.set_unmaximize_flags(Meta.MaximizeFlags.BOTH);
    } catch (e) {
      // pre-49 fallback
      metaWindow.unmaximize(Meta.MaximizeFlags.HORIZONTAL);
      metaWindow.unmaximize(Meta.MaximizeFlags.VERTICAL);
      metaWindow.unmaximize(Meta.MaximizeFlags.BOTH);
    }
  }

  isMaximizedOnAnyAxis(metaWindow) {
    try {
      // GNOME 49+
      return metaWindow.get_maximize_flags() !== 0;
    } catch (e) {
      // pre-49 fallback
      return metaWindow.get_maximized() !== 0;
    }
  }

  // Window movement API
  move(metaWindow, rect) {
    if (!metaWindow) return;
    if (metaWindow.grabbed) return;
    // Unmaximizing a window that is being unmanaged segfaults mutter 51 on
    // Wayland (its surface is gone, so the toplevel lookup returns NULL).
    // A disabled instance can still be reached through leaked signal handlers
    // and its tree may hold windows that died without being flagged.
    if (this.disabled || metaWindow.forgeUnmanaging) return;
    if (metaWindow.get_workspace() === null) return;
    if (this._isUnmappedWayland(metaWindow)) return;

    // A client can refuse to shrink below its minimum size. Asking for less
    // makes mutter clamp the frame and re-emit size-changed, which used to
    // loop back here forever; request the window's own minimum instead.
    if (this.ext.settings.get_boolean("min-size-aware-layout")) {
      const min = this._minSizeOf(metaWindow);
      if (rect.width < min.width || rect.height < min.height) {
        rect = {
          ...rect,
          width: Math.max(rect.width, min.width),
          height: Math.max(rect.height, min.height),
        };
      }
    }

    // Every render re-applies all the tiled windows: leave the ones already
    // in place alone instead of cutting their transitions short. With
    // fractional scaling, clients round their size (1281 for 1280): a window
    // within a pixel of its tile is in place.
    const frame = metaWindow.get_frame_rect();
    const near = (actual, wanted) => Math.abs(actual - Math.trunc(wanted)) <= 1;
    // A frame request is only applied after the client acknowledges it. A
    // render in between (position-changed / size-changed from the request
    // itself) still sees the old frame: without this the move was requested
    // again and the transition restarted from part-way, which looked choppy
    // or never finished.
    const pending = metaWindow.forgePendingFrame;
    const pendingRecent = pending && GLib.get_monotonic_time() - pending.time < 500000;
    if (
      !this.isMaximizedOnAnyAxis(metaWindow) &&
      ((near(frame.x, rect.x) &&
        near(frame.y, rect.y) &&
        near(frame.width, rect.width) &&
        near(frame.height, rect.height)) ||
        (pendingRecent &&
          near(pending.x, rect.x) &&
          near(pending.y, rect.y) &&
          near(pending.width, rect.width) &&
          near(pending.height, rect.height)))
    ) {
      if (metaWindow.forgeInitialPlace) {
        metaWindow.forgeInitialRect = {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
        };
      }
      return;
    }

    this.unmaximizeIfMaximized(metaWindow);

    this._requestFrame(metaWindow, rect);
  }

  /**
   * Ask for `metaWindow`'s frame to be `rect`, position and size in one request: on Wayland,
   * GNOME then applies both together once the app has drawn the new size. Do not move the
   * window separately first, or it is shown at the new position with its old size meanwhile.
   */
  _requestFrame(metaWindow, rect) {
    this._queuedMoves?.delete(metaWindow); // a direct request replaces a queued one
    const windowActor = metaWindow.get_compositor_private();
    if (!windowActor) return;

    // No move_frame() first: on Wayland it applied the new position with the
    // old size while the resize awaited the client's ack, so the window
    // jumped twice and could briefly sit mostly on the neighbouring monitor.
    const commitMove = () => {
      if (this.disabled || metaWindow.forgeUnmanaging) return;
      if (metaWindow.get_workspace() === null) return;
      metaWindow.move_resize_frame(true, rect.x, rect.y, rect.width, rect.height);
      this._rememberRequest(metaWindow, rect);
    };

    if (metaWindow.forgeInitialPlace) {
      // Keep the actor hidden until the client has acknowledged this rect;
      // snapped while the shell's map animation may still be running, so its
      // transition is left alone.
      metaWindow.forgeInitialRect = {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
      };
      commitMove();
      return;
    }

    if (!this._freezeRender && !global.display.is_grabbed() && !this._suppressMoveAnimation) {
      this.windowAnim.applyMove(windowActor, rect, commitMove);
    } else {
      this.windowAnim.applyImmediate(windowActor, commitMove);
    }
  }

  _rememberRequest(metaWindow, rect) {
    metaWindow.forgePendingFrame = {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      time: GLib.get_monotonic_time(),
    };
  }

  /**
   * Move several windows to new places without drawing one over another while the apps catch up.
   * An app takes a frame or more to draw a new size, and GNOME shows its window at the old place
   * until then (X11 apps move at once). So a window's new place is only requested once the
   * windows that still cover it have left: e.g. when one window grows into the space its neighbour
   * gives up, the neighbour shrinks first. Meanwhile there is a gap, never an overlap.
   * A window waits as long as what it waits for keeps moving (a slow app always jumps to the
   * latest place asked of it, e.g. while a resize key repeats), but at most MOVE_MAX_WAIT_MS
   * without progress, in case an app never redraws.
   * @param {Array<[Meta.Window, {x: number, y: number, width: number, height: number}]>} moves
   */
  moveAll(moves) {
    const queue = (this._queuedMoves ??= new Map());
    moves.forEach(([metaWindow, rect]) => {
      if (!metaWindow) return;
      const { x, y, width, height } = rect;
      const entry = queue.get(metaWindow) ?? { waitFor: [], waitKey: null, since: 0 };
      queue.set(metaWindow, { ...entry, rect: { x, y, width, height } });
    });
    this._flushMoves();
  }

  /** Request the queued places that are free now; keep checking every frame for the others. */
  _flushMoves() {
    const queue = this._queuedMoves;
    if (!queue) return;
    const now = GLib.get_monotonic_time();
    const covers = (a, b) =>
      Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > 2 &&
      Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) > 2;
    const showing = (w) => w.get_compositor_private() && !w.minimized;
    const destination = (w) => queue.get(w)?.rect ?? this._targetRect(w);
    const others = this.tree.nodeWindows.map((n) => n.nodeValue).filter((w) => w && showing(w));
    // The windows that cover `rect` now but are on their way out of it. A window Forge hasn't
    // placed yet (just opened, wherever the app put it) doesn't wait, and neither does one for a
    // window that it already covers.
    const leaving = (metaWindow, rect) => {
      if (!metaWindow.forgePendingFrame) return [];
      const from = metaWindow.get_frame_rect();
      return others.filter((w) => {
        if (w === metaWindow || w.get_workspace() !== metaWindow.get_workspace()) return false;
        const frame = w.get_frame_rect();
        return covers(frame, rect) && !covers(destination(w), rect) && !covers(frame, from);
      });
    };
    const request = (metaWindow) => {
      const { rect } = queue.get(metaWindow);
      queue.delete(metaWindow);
      try {
        this.move(metaWindow, rect);
      } catch (e) {
        // the window may have gone away since it was queued
      }
    };
    for (let pass = 0; queue.size && pass < 2 * queue.size + 2; pass++) {
      let moved = false;
      const onlyQueued = [];
      for (const [metaWindow, entry] of [...queue]) {
        if (!showing(metaWindow) || !this.tree.findNode(metaWindow)) {
          queue.delete(metaWindow); // closed, minimized or no longer Forge's
          continue;
        }
        const waitFor = leaving(metaWindow, entry.rect);
        entry.waitFor = waitFor;
        // The wait starts again whenever what it waits for moves
        const where = waitFor
          .map((w) => {
            const f = w.get_frame_rect();
            return `${w.get_id()}:${f.x},${f.y},${f.width},${f.height}`;
          })
          .join(" ");
        if (where !== entry.waitKey) {
          entry.waitKey = where;
          entry.since = now;
        }
        if (!waitFor.length || now - entry.since > MOVE_MAX_WAIT_MS * 1000) {
          request(metaWindow); // (an X11 app's frame moves at once, which may free other places)
          moved = true;
        } else {
          onlyQueued.push(metaWindow);
        }
      }
      if (moved) continue;
      // Windows that wait only on each other (e.g. two that swap places) can't take turns: release
      // a group of them only if it is closed, everything it waits on waiting on it in turn. A chain
      // leading into or out of such a group, and anything waiting on a window on its way, waits.
      const waiting = new Set(onlyQueued);
      const reachable = (w) => {
        const seen = new Set();
        const todo = [...queue.get(w).waitFor];
        while (todo.length) {
          const x = todo.pop();
          if (seen.has(x)) continue;
          seen.add(x);
          if (waiting.has(x)) todo.push(...queue.get(x).waitFor);
        }
        return seen;
      };
      const reach = new Map(onlyQueued.map((w) => [w, reachable(w)]));
      const cycle = onlyQueued.filter((w) =>
        [...reach.get(w)].every((x) => waiting.has(x) && reach.get(x).has(w))
      );
      if (!cycle.length) break;
      cycle.forEach(request);
    }
    if (queue.size && !this._flushMovesSrcId) {
      this._flushMovesSrcId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
        this._flushMoves();
        if (this._queuedMoves.size) return GLib.SOURCE_CONTINUE;
        this._flushMovesSrcId = 0;
        return GLib.SOURCE_REMOVE;
      });
    }
  }

  /**
   * Where `metaWindow` is going: the place it waits for (see moveAll), or the frame Forge asked
   * for in the last half second if the app has not drawn its size yet (its position is only
   * applied together with its size), otherwise its current frame.
   */
  _targetRect(metaWindow) {
    const queued = this._queuedMoves?.get(metaWindow);
    if (queued) return queued.rect; // waiting for its place to be free (see moveAll)
    const frame = metaWindow.get_frame_rect();
    const pending = metaWindow.forgePendingFrame;
    const recent = pending && GLib.get_monotonic_time() - pending.time < 500000;
    if (
      recent &&
      (pending.x !== frame.x ||
        pending.y !== frame.y ||
        pending.width !== frame.width ||
        pending.height !== frame.height)
    )
      return pending;
    return frame;
  }

  /**
   * A new window is mapped by mutter at its own placement/size and Forge
   * only moves it on the next main-loop turn. Until the client has
   * acknowledged the tile rect (actor/frame geometry matches the target),
   * keep the actor hidden so no frame at the pre-place geometry (and no
   * stretched pre-resize buffer) is ever shown. Reveal once, clean.
   */
  _holdUntilPlaced(metaWindow) {
    const startedUs = GLib.get_monotonic_time();
    metaWindow.forgeInitialPlace = true;
    metaWindow.forgeInitialRect = null;
    let sourceId = 0;
    let didHide = false;
    const reveal = (actor) => {
      metaWindow.forgeInitialPlace = false;
      if (!actor) return;
      if (!didHide) {
        actor.show();
        return;
      }
      // The actor was hidden while the client acknowledged the tile rect, so
      // GNOME's own open animation either finished unseen or was cut short.
      // Stop it and play the same open transition from the start at the
      // final geometry, instead of showing the window mid-pop.
      actor.remove_all_transitions();
      actor.hide();
      GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
        if (this.disabled || metaWindow.forgeUnmanaging) return false;
        if (metaWindow.get_compositor_private() !== actor) return false;
        actor.show();
        this.windowAnim.applyOpen(actor);
        return false;
      });
    };
    sourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 8, () => {
      const actor = metaWindow.get_compositor_private();
      if (!actor || metaWindow.forgeUnmanaging || this.disabled) {
        sourceId = 0;
        if (actor) reveal(actor);
        return GLib.SOURCE_REMOVE;
      }
      const target = metaWindow.forgeInitialRect;
      const elapsedMs = (GLib.get_monotonic_time() - startedUs) / 1000;
      let placed = false;
      if (target) {
        const fr = metaWindow.get_frame_rect();
        placed =
          Math.abs(fr.x - target.x) <= 2 &&
          Math.abs(fr.y - target.y) <= 2 &&
          Math.abs(fr.width - target.width) <= 2 &&
          Math.abs(fr.height - target.height) <= 2;
      }
      const node = this.tree.findNode(metaWindow);
      const tiled =
        this.ext.settings.get_boolean("tiling-mode-enabled") &&
        (!node || node.mode === WINDOW_MODES.TILE);
      if (!placed && tiled && elapsedMs < 400) {
        // Hide even when the actor is not visible yet: the shell's own map
        // animation shows it a moment later.
        actor.hide();
        didHide = true;
        return GLib.SOURCE_CONTINUE;
      }
      sourceId = 0;
      reveal(actor);
      return GLib.SOURCE_REMOVE;
    });
  }

  _minSizeOf(metaWindow) {
    try {
      if (typeof metaWindow.get_min_size !== "function") return { width: 0, height: 0 };
      const [known, width, height] = metaWindow.get_min_size();
      return known ? { width: width || 0, height: height || 0 } : { width: 0, height: 0 };
    } catch (e) {
      return { width: 0, height: 0 };
    }
  }

  moveCenter(metaWindow) {
    if (!metaWindow) return;
    let frameRect = metaWindow.get_frame_rect();
    const rectRequest = {
      x: "center",
      y: "center",
      width: frameRect.width,
      height: frameRect.height,
    };

    let moveRect = {
      x: Utils.resolveX(rectRequest, metaWindow),
      y: Utils.resolveY(rectRequest, metaWindow),
      width: Utils.resolveWidth(rectRequest, metaWindow),
      height: Utils.resolveHeight(rectRequest, metaWindow),
    };
    this.move(metaWindow, moveRect);
  }

  rectForMonitor(node, targetMonitor) {
    if (!node || (node && node.nodeType !== NODE_TYPES.WINDOW)) return null;
    if (targetMonitor < 0) return null;
    let currentWorkArea = node.nodeValue.get_work_area_current_monitor();
    let nextWorkArea = node.nodeValue.get_work_area_for_monitor(targetMonitor);

    if (currentWorkArea && nextWorkArea) {
      let rect = node.rect;
      if (!rect && node.mode === WINDOW_MODES.FLOAT) {
        rect = node.nodeValue.get_frame_rect();
      }
      let hRatio = 1;
      let wRatio = 1;

      hRatio = nextWorkArea.height / currentWorkArea.height;
      wRatio = nextWorkArea.width / currentWorkArea.width;
      rect.height *= hRatio;
      rect.width *= wRatio;

      if (nextWorkArea.y < currentWorkArea.y) {
        rect.y =
          ((nextWorkArea.y + rect.y - currentWorkArea.y) / currentWorkArea.height) *
          nextWorkArea.height;
      } else if (nextWorkArea.y > currentWorkArea.y) {
        rect.y = (rect.y / currentWorkArea.height) * nextWorkArea.height + nextWorkArea.y;
      }

      if (nextWorkArea.x < currentWorkArea.x) {
        rect.x =
          ((nextWorkArea.x + rect.x - currentWorkArea.x) / currentWorkArea.width) *
          nextWorkArea.width;
      } else if (nextWorkArea.x > currentWorkArea.x) {
        rect.x = (rect.x / currentWorkArea.width) * nextWorkArea.width + nextWorkArea.x;
      }
      return rect;
    }
    return null;
  }

  _removeSignals() {
    if (!this._signalsBound) return;

    if (this._displaySignals) {
      for (const displaySignal of this._displaySignals) {
        global.display.disconnect(displaySignal);
      }
      this._displaySignals.length = 0;
      this._displaySignals = undefined;
    }

    if (this._windowManagerSignals) {
      for (const windowManagerSignal of this._windowManagerSignals) {
        global.window_manager.disconnect(windowManagerSignal);
      }
      this._windowManagerSignals.length = 0;
      this._windowManagerSignals = undefined;
    }

    const globalWsm = global.workspace_manager;

    if (this._workspaceManagerSignals) {
      for (const workspaceManagerSignal of this._workspaceManagerSignals) {
        globalWsm.disconnect(workspaceManagerSignal);
      }
      this._workspaceManagerSignals.length = 0;
      this._workspaceManagerSignals = undefined;
    }

    let numberOfWorkspaces = globalWsm.get_n_workspaces();

    for (let i = 0; i < numberOfWorkspaces; i++) {
      let workspace = globalWsm.get_workspace_by_index(i);
      if (workspace.workspaceSignals) {
        for (const workspaceSignal of workspace.workspaceSignals) {
          workspace.disconnect(workspaceSignal);
        }
        workspace.workspaceSignals.length = 0;
        workspace.workspaceSignals = undefined;
      }
    }

    let allWindows = this.windowsAllWorkspaces;

    if (allWindows) {
      for (let metaWindow of allWindows) {
        if (metaWindow.windowSignals !== undefined) {
          for (const windowSignal of metaWindow.windowSignals) {
            metaWindow.disconnect(windowSignal);
          }
          metaWindow.windowSignals.length = 0;
          metaWindow.windowSignals = undefined;
        }

        let windowActor = metaWindow.get_compositor_private();
        if (windowActor && windowActor.actorSignals) {
          for (const actorSignal of windowActor.actorSignals) {
            windowActor.disconnect(actorSignal);
          }
          windowActor.actorSignals.length = 0;
          windowActor.actorSignals = undefined;
        }

        if (windowActor && windowActor.border) {
          windowActor.border.hide();
          if (global.window_group) {
            global.window_group.remove_child(windowActor.border);
          }
          windowActor.border = undefined;
        }

        if (windowActor && windowActor.splitBorder) {
          windowActor.splitBorder.hide();
          if (global.window_group) {
            global.window_group.remove_child(windowActor.splitBorder);
          }
          windowActor.splitBorder = undefined;
        }
      }
    }

    if (this._renderTreeSrcId) {
      GLib.Source.remove(this._renderTreeSrcId);
      this._renderTreeSrcId = 0;
    }

    if (this._reloadTreeSrcId) {
      GLib.Source.remove(this._reloadTreeSrcId);
      this._reloadTreeSrcId = 0;
    }

    if (this._wsWindowAddSrcId) {
      GLib.Source.remove(this._wsWindowAddSrcId);
      this._wsWindowAddSrcId = 0;
    }

    if (this._queueSourceId) {
      GLib.Source.remove(this._queueSourceId);
      this._queueSourceId = 0;
    }

    if (this._flushMovesSrcId) {
      GLib.Source.remove(this._flushMovesSrcId);
      this._flushMovesSrcId = 0;
    }
    this._queuedMoves?.clear();

    if (this._pointerFocusTimeoutId) {
      GLib.Source.remove(this._pointerFocusTimeoutId);
      this._pointerFocusTimeoutId = 0;
    }

    if (this._prefsOpenSrcId) {
      GLib.Source.remove(this._prefsOpenSrcId);
      this._prefsOpenSrcId = 0;
    }

    if (this._overviewSignals) {
      for (const overviewSignal of this._overviewSignals) {
        Main.overview.disconnect(overviewSignal);
      }
      this._overviewSignals.length = 0;
      this._overviewSignals = null;
    }

    this._signalsBound = false;
  }

  renderTree(from, force = false) {
    if (this.disabled) return;
    let wasFrozen = this._freezeRender;
    if (force && wasFrozen) this.unfreezeRender();
    if (this._freezeRender || !this.ext.settings.get_boolean("tiling-mode-enabled")) {
      this.updateDecorationLayout();
      this.updateBorderLayout();
    } else {
      if (!this._renderTreeSrcId) {
        this._renderTreeSrcId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
          this.processFloats();
          // A window-create render also resizes the window it splits: commit that
          // resize immediately instead of tweening a size the client has not
          // acknowledged yet (which scaled it double until the ack). An open
          // animation already running on that window keeps going.
          this._suppressMoveAnimation = from === "window-create";
          this.tree.render(from);
          this._suppressMoveAnimation = false;
          this._renderTreeSrcId = 0;
          this.updateDecorationLayout();
          this.updateBorderLayout();
          if (wasFrozen) this.freezeRender();
          return false;
        });
      }
    }
  }

  processFloats() {
    this.allNodeWindows.forEach((nodeWindow) => {
      let metaWindow = nodeWindow.nodeValue;
      if (this.isFloatingExempt(metaWindow) || !this.isActiveWindowWorkspaceTiled(metaWindow)) {
        nodeWindow.float = true;
      } else {
        nodeWindow.float = false;
      }
    });
  }

  get allNodeWindows() {
    return this.tree.getNodeByType(NODE_TYPES.WINDOW);
  }

  /**
   * Reloads the tree. This is an expensive operation.
   * Useful when using dynamic workspaces in GNOME-shell.
   *
   * TODO: add support to reload the tree from a JSON dump file.
   * TODO: move this to tree.js
   */
  reloadTree(from) {
    if (!this._reloadTreeSrcId) {
      this._reloadTreeSrcId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
        Utils._disableDecorations();
        let treeWorkspaces = this.tree.nodeWorkpaces;
        let wsManager = global.workspace_manager;
        let globalWsNum = wsManager.get_n_workspaces();
        // empty out the root children nodes
        this.tree.childNodes.length = 0;
        this.tree.attachNode = undefined;
        // initialize the workspaces and monitors id strings
        this.tree._initWorkspaces();
        this.trackCurrentWindows();
        // Keep windows that are already tiled where they are.
        this.tree.rebuildLayoutFromGeometry();
        this.renderTree(from);
        this._reloadTreeSrcId = 0;
        return false;
      });
    }
  }

  sameParentMonitor(firstNode, secondNode) {
    if (!firstNode || !secondNode) return false;
    if (!firstNode.nodeValue || !secondNode.nodeValue) return false;
    if (!firstNode.nodeValue.get_workspace()) return false;
    if (!secondNode.nodeValue.get_workspace()) return false;
    let firstMonWs = this.monWsKey(
      firstNode.nodeValue.get_monitor(),
      firstNode.nodeValue.get_workspace().index()
    );
    let secondMonWs = this.monWsKey(
      secondNode.nodeValue.get_monitor(),
      secondNode.nodeValue.get_workspace().index()
    );
    return firstMonWs === secondMonWs;
  }

  showWindowBorders() {
    let metaWindow = this.focusMetaWindow;
    if (!metaWindow) return;
    let windowActor = metaWindow.get_compositor_private();
    if (!windowActor) return;
    let nodeWindow = this.findNodeWindow(metaWindow);
    if (!nodeWindow) return;
    if (metaWindow.get_wm_class() === null) return;

    let borders = [];
    let focusBorderEnabled = this.ext.settings.get_boolean("focus-border-toggle");
    let splitBorderEnabled = this.ext.settings.get_boolean("split-border-toggle");
    let tilingModeEnabled = this.ext.settings.get_boolean("tiling-mode-enabled");
    let gap = this.calculateGaps(nodeWindow);
    let maximized = () => {
      try {
        // GNOME 49+
        return metaWindow.is_maximized() || metaWindow.is_fullscreen() || gap === 0;
      } catch (e) {
        // pre-49 fallback
        return metaWindow.get_maximized() === 3 || metaWindow.is_fullscreen() || gap === 0;
      }
    };
    let monitorCount = global.display.get_n_monitors();
    let tiledChildren = this.tree.getTiledChildren(nodeWindow.parentNode.childNodes);
    let inset = 3;
    let parentNode = nodeWindow.parentNode;

    const floatingWindow = nodeWindow.isFloat();
    const tiledBorder = windowActor.border;

    if (parentNode.isTabbed()) {
      if (nodeWindow.tab) {
        nodeWindow.tab.add_style_class_name("window-tabbed-tab-active");
      }
    }

    if (tiledBorder && focusBorderEnabled) {
      if (
        !maximized() ||
        (gap === 0 && tiledChildren.length === 1 && monitorCount > 1) ||
        (gap === 0 && tiledChildren.length > 1)
      ) {
        if (tilingModeEnabled) {
          if (parentNode.isStacked()) {
            if (!floatingWindow) {
              tiledBorder.set_style_class_name("window-stacked-border");
            } else {
              tiledBorder.set_style_class_name("window-floated-border");
            }
          } else if (parentNode.isTabbed()) {
            if (!floatingWindow) {
              tiledBorder.set_style_class_name("window-tabbed-border");
              if (nodeWindow.backgroundTab) {
                tiledBorder.add_style_class_name("window-tabbed-bg");
              }
            } else {
              tiledBorder.set_style_class_name("window-floated-border");
            }
          } else {
            if (!floatingWindow) {
              tiledBorder.set_style_class_name("window-tiled-border");
            } else {
              tiledBorder.set_style_class_name("window-floated-border");
            }
          }
        } else {
          tiledBorder.set_style_class_name("window-floated-border");
        }
        borders.push(tiledBorder);
      }
    }

    if (
      gap === 0 ||
      (() => {
        try {
          // GNOME 49+
          return metaWindow.is_maximized();
        } catch (e) {
          // pre-49 fallback
          return metaWindow.get_maximized() === 1 || metaWindow.get_maximized() === 2;
        }
      })()
    ) {
      inset = 0;
    }

    // handle the split border
    // It should only show when V or H-Split and with single child CONs
    if (
      splitBorderEnabled &&
      focusBorderEnabled &&
      tilingModeEnabled &&
      !nodeWindow.isFloat() &&
      !maximized &&
      parentNode.childNodes.length === 1 &&
      (parentNode.isCon() || parentNode.isMonitor()) &&
      !(parentNode.isTabbed() || parentNode.isStacked())
    ) {
      if (!windowActor.splitBorder) {
        let splitBorder = new St.Bin({ style_class: "window-split-border" });
        global.window_group.add_child(splitBorder);
        windowActor.splitBorder = splitBorder;
      }

      let splitBorder = windowActor.splitBorder;
      splitBorder.remove_style_class_name("window-split-vertical");
      splitBorder.remove_style_class_name("window-split-horizontal");

      if (parentNode.isVSplit()) {
        splitBorder.add_style_class_name("window-split-vertical");
      } else if (parentNode.isHSplit()) {
        splitBorder.add_style_class_name("window-split-horizontal");
      }
      borders.push(splitBorder);
    }

    let rect = metaWindow.get_frame_rect();

    borders.forEach((border) => {
      border.set_size(rect.width + inset * 2, rect.height + inset * 2);
      border.set_position(rect.x - inset, rect.y - inset);
      if (metaWindow.appears_focused && !metaWindow.minimized) {
        border.show();
      }
      if (global.window_group && global.window_group.contains(border)) {
        // TODO - sort the borders with split border being on top
        global.window_group.remove_child(border);
        // Add the border just above the focused window
        global.window_group.insert_child_above(border, metaWindow.get_compositor_private());
      }
    });
  }

  updateBorderLayout() {
    this.hideWindowBorders();
    this.showWindowBorders();
  }

  calculateGaps(node) {
    if (!node) return 0;

    let settings = this.ext.settings;
    let gapSize = settings.get_uint("window-gap-size");
    let gapIncrement = settings.get_uint("window-gap-size-increment");
    let gap = gapSize * gapIncrement;

    if (!node.isRoot()) {
      let hideGapWhenSingle = settings.get_boolean("window-gap-hidden-on-single");
      let parentNode = this.tree.findParent(node, NODE_TYPES.MONITOR);
      if (parentNode) {
        let tiled = parentNode
          .getNodeByMode(WINDOW_MODES.TILE)
          .filter((t) => t.isWindow() && !t.nodeValue.minimized);
        if (tiled.length == 1 && hideGapWhenSingle) gap = 0;
      }
    }

    return gap;
  }

  /**
   * A Wayland window without a buffer has never been shown. Mutter creates
   * one before a toplevel's first frame, and again each time a client unmaps
   * its window (an app hiding it): it may never be shown, and Mutter refuses
   * to move it until the client commits again.
   */
  _isUnmappedWayland(metaWindow) {
    return metaWindow.get_client_type() === Meta.WindowClientType.WAYLAND && !metaWindow.mapped;
  }

  /**
   * Tracks the window once it has been shown. Tiling an unmapped one left an
   * empty slot, a move refused at each render (priv->is_ready warnings) and,
   * once shown, the window sat where the pointer was when it was created.
   */
  trackWindowWhenMapped(metaWindow, initial = false) {
    if (!this._isUnmappedWayland(metaWindow)) {
      this.trackWindow(global.display, metaWindow, initial);
      return;
    }
    if (metaWindow.forgeMappedId) {
      if (metaWindow.forgeMappedOwner === this) return;
      // Left behind by a disabled instance
      metaWindow.disconnect(metaWindow.forgeMappedId);
    }
    metaWindow.forgeMappedOwner = this;
    metaWindow.forgeMappedId = metaWindow.connect("notify::mapped", () => {
      if (!metaWindow.mapped) return;
      metaWindow.disconnect(metaWindow.forgeMappedId);
      metaWindow.forgeMappedId = 0;
      if (this.disabled || metaWindow.forgeUnmanaging) return;
      this.trackWindow(global.display, metaWindow, initial);
    });
  }

  /**
   * The monitor a new window should be placed on, per new-window-monitor.
   */
  _newWindowTargetMonitor(metaWindow) {
    const nMonitors = global.display.get_n_monitors();
    if (nMonitors <= 0) return 0;
    const mode = this.ext.settings.get_string("new-window-monitor");
    let monitor;
    if (mode === "cursor") {
      monitor = global.display.get_current_monitor();
    } else if (mode === "focused-window") {
      const focused = this.focusMetaWindow;
      monitor =
        focused && focused !== metaWindow
          ? focused.get_monitor()
          : global.display.get_current_monitor();
    } else {
      // gnome: keep the monitor GNOME chose for the window
      monitor = metaWindow.get_monitor();
    }
    if (monitor < 0 || monitor >= nMonitors) monitor = global.display.get_current_monitor();
    return monitor;
  }

  /**
   * Moves a new window onto the selected monitor while keeping its size.
   */
  _moveWindowToMonitor(metaWindow, monitor) {
    const mode = this.ext.settings.get_string("new-window-monitor");
    if (mode === "gnome") return;
    if (!metaWindow || metaWindow.forgeUnmanaging) return;
    // A window that vanished (or is being unmanaged) has no workspace:
    // mutter aborts on get_work_area in that state.
    if (metaWindow.get_workspace() === null) return;
    if (metaWindow.get_monitor() === monitor) return;
    let workArea;
    try {
      workArea = metaWindow.get_work_area_for_monitor(monitor);
    } catch (e) {
      workArea = null;
    }
    if (!workArea || workArea.width <= 0 || workArea.height <= 0) return;
    const frame = metaWindow.get_frame_rect();
    const width = Math.min(frame.width, workArea.width);
    const height = Math.min(frame.height, workArea.height);
    let x, y;
    if (mode === "cursor") {
      const [px, py] = global.get_pointer();
      x = px - width / 2;
      y = py - height / 2;
    } else {
      x = workArea.x + (workArea.width - width) / 2;
      y = workArea.y + (workArea.height - height) / 2;
    }
    x = Math.max(workArea.x, Math.min(x, workArea.x + workArea.width - width));
    y = Math.max(workArea.y, Math.min(y, workArea.y + workArea.height - height));
    this.move(metaWindow, { x: Math.trunc(x), y: Math.trunc(y), width, height });
  }

  /**
   * Largest tiled window on the monitor-workspace node, by frame area.
   */
  _largestTiledWindowOn(metaMonWsNode, excludeMetaWindow) {
    const windows = metaMonWsNode
      .getNodeByType(NODE_TYPES.WINDOW)
      .filter(
        (n) =>
          n.isTile() &&
          n.nodeValue &&
          n.nodeValue !== excludeMetaWindow &&
          n.nodeValue.get_workspace() !== null
      );
    let largest = null;
    let largestArea = -1;
    for (const node of windows) {
      const rect = node.rect ?? node.nodeValue.get_frame_rect();
      if (!rect) continue;
      const area = rect.width * rect.height;
      if (area > largestArea) {
        largestArea = area;
        largest = node;
      }
    }
    return largest;
  }

  _markSettling(metaWindow) {
    if (!metaWindow) return;
    metaWindow.forgeSettling = true;
    const existing = this._settleTimers.get(metaWindow);
    if (existing) GLib.Source.remove(existing);
    const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 600, () => {
      if (this._settleTimers.get(metaWindow) === id) {
        this._settleTimers.delete(metaWindow);
      }
      metaWindow.forgeSettling = false;
      return GLib.SOURCE_REMOVE;
    });
    this._settleTimers.set(metaWindow, id);
  }

  _clearSettling(metaWindow) {
    if (!metaWindow) return;
    metaWindow.forgeSettling = false;
    const id = this._settleTimers.get(metaWindow);
    if (id) {
      GLib.Source.remove(id);
      this._settleTimers.delete(metaWindow);
    }
  }

  _clearSettleTimers() {
    for (const [metaWindow, id] of this._settleTimers) {
      metaWindow.forgeSettling = false;
      GLib.Source.remove(id);
    }
    this._settleTimers.clear();
  }

  /**
   * Track meta/mutter windows and append them to the tree.
   * Windows can be attached on any of the following Node Types:
   * MONITOR, CONTAINER
   *
   */
  trackWindow(_display, metaWindow, initial = false) {
    // Make window types configurable
    if (this._validWindow(metaWindow)) {
      let existNodeWindow = this.tree.findNode(metaWindow);
      Logger.debug(`Meta Window ${metaWindow.get_title()} ${metaWindow.get_window_type()}`);
      if (!existNodeWindow) {
        // A title-based float rule can only be matched once the client has
        // set its title, which arrives a moment after the window maps. Hold
        // the new window hidden and wait for the title (or a short fallback)
        // before deciding placement, so it never flashes tiled first.
        const titleRules = this._parseFloatRules().some((r) => r.field === "title");
        if (!initial && !metaWindow.forgeFocusBase) metaWindow.forgeFocusBase = this.focusMetaWindow;
        if (
          !initial &&
          titleRules &&
          !metaWindow.forgeTitleChecked &&
          !this.isFloatingExempt(metaWindow)
        ) {
          metaWindow.forgeTitleChecked = true;
          this._holdUntilPlaced(metaWindow);
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            if (
              !this.disabled &&
              !metaWindow.forgeUnmanaging &&
              metaWindow.get_workspace() !== null
            )
              this.trackWindow(_display, metaWindow, initial);
          };
          let titleId = 0;
          titleId = metaWindow.connect("notify::title", () => {
            if (titleId) {
              metaWindow.disconnect(titleId);
              titleId = 0;
            }
            finish();
          });
          GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
            if (titleId) {
              metaWindow.disconnect(titleId);
              titleId = 0;
            }
            finish();
            return GLib.SOURCE_REMOVE;
          });
          return;
        }
        const autoSplit = this.ext.settings.get_boolean("auto-split-enabled");
        const placement = this.ext.settings.get_string("new-window-placement");
        let activeMonitor = initial
          ? metaWindow.get_monitor()
          : this._newWindowTargetMonitor(metaWindow);
        if (activeMonitor < 0 || activeMonitor >= global.display.get_n_monitors()) {
          activeMonitor = global.display.get_current_monitor();
        }
        const activeWorkspace = metaWindow.get_workspace()
          ? metaWindow.get_workspace().index()
          : global.display.get_workspace_manager().get_active_workspace_index();
        let metaMonWs = this.monWsKey(activeMonitor, activeWorkspace);

        // Check if the selected monitor / workspace has windows
        let metaMonWsNode = this.tree.findNode(metaMonWs);
        if (!metaMonWsNode) {
          // Reload the tree as a last resort
          this.reloadTree("no-meta-monws");
          return;
        }

        if (!initial) {
          // Keep window-entered-monitor / updateMetaWorkspaceMonitor from
          // re-parenting the window during its initial placement.
          this._markSettling(metaWindow);
          // Put the window on the selected monitor before the tree tracks it
          // so window-entered-monitor and the tree agree on the monitor.
          this._moveWindowToMonitor(metaWindow, activeMonitor);
        }

        let windowNodes = metaMonWsNode.getNodeByType(NODE_TYPES.WINDOW);
        let hasWindows = windowNodes.length > 0;

        let splitCandidate = null;
        let insertBefore = false;
        if (autoSplit && !initial && hasWindows && !this.isFloatingExempt(metaWindow)) {
          let candidateNode = null;
          if (placement === "largest") {
            candidateNode = this._largestTiledWindowOn(metaMonWsNode, metaWindow);
          } else {
            // The focused window at the time of the map, not now: a window
            // that waited for its title may already have taken focus.
            let baseFocus =
              this.focusMetaWindow && this.focusMetaWindow !== metaWindow
                ? this.focusMetaWindow
                : metaWindow.forgeFocusBase;
            let focusNode = baseFocus ? this.tree.findNode(baseFocus) : null;
            if (focusNode?.rect && focusNode.parentNode && metaMonWsNode.contains(focusNode)) {
              candidateNode = focusNode;
            }
          }
          // A candidate that was never tiled has no rect: splitting it threw
          // and the new window was never tracked.
          if (candidateNode?.rect && candidateNode.parentNode) {
            let layout = candidateNode.parentNode.layout;
            if (layout === LAYOUT_TYPES.HSPLIT || layout === LAYOUT_TYPES.VSPLIT) {
              let frameRect = candidateNode.nodeValue.get_frame_rect();
              let splitHorizontal = frameRect.width > frameRect.height;
              let orientation = splitHorizontal
                ? ORIENTATION_TYPES.HORIZONTAL
                : ORIENTATION_TYPES.VERTICAL;
              // Put the new window on the side of the split where the
              // pointer is: left/right for a horizontal split, top/bottom
              // for a vertical split.
              const [pointerX, pointerY] = global.get_pointer();
              let cursorPlaced = false;
              if (
                this.ext.settings.get_boolean("auto-split-follow-cursor") &&
                frameRect.width > 0 &&
                frameRect.height > 0
              ) {
                const zonePercent = this.ext.settings.get_uint("auto-split-zone-size") || 25;
                const zone = Math.max(0.05, Math.min(0.45, zonePercent / 100));
                const rx = (pointerX - frameRect.x) / frameRect.width;
                const ry = (pointerY - frameRect.y) / frameRect.height;
                const left = rx;
                const right = 1 - rx;
                const top = ry;
                const bottom = 1 - ry;
                const nearest = Math.min(left, right, top, bottom);
                if (nearest < zone) {
                  cursorPlaced = true;
                  if (nearest === left) {
                    orientation = ORIENTATION_TYPES.HORIZONTAL;
                    insertBefore = true;
                  } else if (nearest === right) {
                    orientation = ORIENTATION_TYPES.HORIZONTAL;
                    insertBefore = false;
                  } else if (nearest === top) {
                    orientation = ORIENTATION_TYPES.VERTICAL;
                    insertBefore = true;
                  } else {
                    orientation = ORIENTATION_TYPES.VERTICAL;
                    insertBefore = false;
                  }
                }
              }
              if (!cursorPlaced) {
                if (splitHorizontal) {
                  insertBefore = pointerX < frameRect.x + frameRect.width / 2;
                } else {
                  insertBefore = pointerY < frameRect.y + frameRect.height / 2;
                }
              }
              this.tree.split(candidateNode, orientation);
              splitCandidate = candidateNode;
            }
          }
        }

        let attachTarget = this.tree.attachNode;
        attachTarget = attachTarget ? this.tree.findNode(attachTarget.nodeValue) : null;
        if (splitCandidate) {
          attachTarget = splitCandidate;
        } else if (!attachTarget || !metaMonWsNode.contains(attachTarget) || !hasWindows) {
          attachTarget = hasWindows ? windowNodes[0] : metaMonWsNode;
        }

        let nodeWindow = this.tree.createNode(
          attachTarget.nodeValue,
          NODE_TYPES.WINDOW,
          metaWindow,
          WINDOW_MODES.FLOAT
        );

        if (splitCandidate && insertBefore && splitCandidate.parentNode) {
          splitCandidate.parentNode.insertBefore(nodeWindow, splitCandidate);
        }

        metaWindow.firstRender = true;

        let windowActor = metaWindow.get_compositor_private();

        if (!metaWindow.windowSignals) {
          let windowSignals = [
            metaWindow.connect("position-changed", (_metaWindow) => {
              let from = "position-changed";
              this.updateMetaPositionSize(_metaWindow, from);
            }),
            metaWindow.connect("size-changed", (_metaWindow) => {
              let from = "size-changed";
              this.updateMetaPositionSize(_metaWindow, from);
            }),
            metaWindow.connect("unmanaging", (_metaWindow) => {
              _metaWindow.forgeUnmanaging = true;
            }),
            metaWindow.connect("unmanaged", (_metaWindow) => {
              _metaWindow.forgeUnmanaging = true;
              this.hideActorBorder(windowActor);
            }),
            metaWindow.connect("focus", (_metaWindowFocus) => {
              this.queueEvent({
                name: "focus-update",
                coalesce: true,
                callback: () => {
                  this.unfreezeRender();
                  this.updateBorderLayout();
                  this.updateDecorationLayout();
                  this.updateStackedFocus();
                  this.updateTabbedFocus();
                },
              });
              let focusNodeWindow = this.tree.findNode(this.focusMetaWindow);
              if (focusNodeWindow) {
                // handle the attach node
                this.tree.attachNode = focusNodeWindow._parent;
                if (this.floatingWindow(focusNodeWindow)) {
                  this.queueEvent({
                    name: "raise-float",
                    coalesce: true,
                    callback: () => {
                      this.renderTree("raise-float-queue");
                    },
                  });
                }
                this.tree.attachNode = focusNodeWindow;
              }
              this.renderTree("focus", true);
            }),
            metaWindow.connect("workspace-changed", (_metaWindow) => {
              this.updateMetaWorkspaceMonitor("metawindow-workspace-changed", null, _metaWindow);
              this.trackCurrentMonWs();
            }),
            metaWindow.connect("notify::title", () => {
              // Title-based float rules can only be matched once the client
              // has set its title, which may arrive after the first render.
              // Only re-render when its float state actually changes: every
              // title update (terminals, browsers) used to re-render the tree.
              const node = this.tree.findNode(metaWindow);
              if (!node) return;
              if (Boolean(this.isFloatingExempt(metaWindow)) === node.isFloat()) return;
              this.renderTree("window-title-changed");
            }),
          ];
          metaWindow.windowSignals = windowSignals;
        }

        if (!windowActor.actorSignals) {
          let actorSignals = [windowActor.connect("destroy", this.windowDestroy.bind(this))];
          windowActor.actorSignals = actorSignals;
        }

        if (!windowActor.border) {
          let border = new St.Bin({ style_class: "window-tiled-border" });

          if (global.window_group) global.window_group.add_child(border);

          windowActor.border = border;
          border.show();
        }

        this.postProcessWindow(nodeWindow);
        if (!initial) {
          // trackWindow runs from notify::mapped for new windows: the client
          // buffer is committed and the shell is about to show the actor, so
          // render in the same main-loop turn instead of 200 ms later, and
          // keep the actor hidden until the tile rect is really in place.
          if (!metaWindow.forgeInitialPlace) this._holdUntilPlaced(metaWindow);
          if (this.disabled || metaWindow.forgeUnmanaging) return;
          this.unmaximizeIfMaximized(metaWindow);
          this.renderTree("window-create", true);
          this._focusNewWindow(metaWindow);
        }

        let childNodes = this.tree.getTiledChildren(nodeWindow.parentNode.childNodes);
        childNodes.forEach((n) => {
          n.percent = 0.0;
        });
      }
    }
  }

  /**
   * Gives keyboard focus to a newly opened window, when enabled.
   * Existing windows loaded at startup pass initial=true and are not touched.
   */
  _focusNewWindow(metaWindow) {
    if (!metaWindow || this.disabled || metaWindow.forgeUnmanaging || metaWindow.minimized) return;
    if (!this.ext.settings.get_boolean("focus-new-window-enabled")) return;
    if (metaWindow.has_focus()) return;
    metaWindow.activate(global.display.get_current_time());
  }

  postProcessWindow(nodeWindow) {
    let metaWindow = nodeWindow.nodeValue;
    if (metaWindow) {
      if (metaWindow.get_title() === this.prefsTitle) {
        metaWindow
          .get_workspace()
          .activate_with_focus(metaWindow, global.display.get_current_time());
        this.moveCenter(metaWindow);
      }
    }
  }

  updateStackedFocus(focusNodeWindow) {
    if (!focusNodeWindow) return;
    const parentNode = focusNodeWindow.parentNode;
    if (parentNode.layout === LAYOUT_TYPES.STACKED && !this._freezeRender) {
      parentNode.appendChild(focusNodeWindow);
      parentNode.childNodes
        .filter((child) => child.isWindow())
        .forEach((child) => child.nodeValue.raise());
      this.queueEvent({
        name: "render-focus-stack",
        callback: () => {
          this.renderTree("focus-stacked");
        },
      });
    }
  }

  updateTabbedFocus(focusNodeWindow) {
    if (!focusNodeWindow) return;
    if (focusNodeWindow.parentNode.layout === LAYOUT_TYPES.TABBED && !this._freezeRender) {
      const metaWindow = focusNodeWindow.nodeValue;
      metaWindow.raise();
    }
  }

  /**
   * Check if a Meta Window's workspace is skipped for tiling.
   */
  isActiveWindowWorkspaceTiled(metaWindow) {
    if (!metaWindow) return true;
    let skipWs = this.ext.settings.get_string("workspace-skip-tile");
    let skipArr = skipWs.split(",");
    let skipThisWs = false;

    for (let i = 0; i < skipArr.length; i++) {
      let activeWorkspaceForWin = metaWindow.get_workspace();
      if (activeWorkspaceForWin) {
        let wsIndex = activeWorkspaceForWin.index();
        if (skipArr[i].trim() === `${wsIndex}`) {
          skipThisWs = true;
          break;
        }
      }
    }
    return !skipThisWs;
  }

  /**
   * Check the current active workspace's tiling mode
   */
  isCurrentWorkspaceTiled() {
    let skipWs = this.ext.settings.get_string("workspace-skip-tile");
    let skipArr = skipWs.split(",");
    let skipThisWs = false;
    let wsMgr = global.workspace_manager;
    let wsIndex = wsMgr.get_active_workspace_index();

    for (let i = 0; i < skipArr.length; i++) {
      if (skipArr[i].trim() === `${wsIndex}`) {
        skipThisWs = true;
        break;
      }
    }
    return !skipThisWs;
  }

  trackCurrentWindows() {
    this.tree.attachNode = null;
    let windowsAll = this.windowsAllWorkspaces;
    for (let i = 0; i < windowsAll.length; i++) {
      let metaWindow = windowsAll[i];
      this.trackWindowWhenMapped(metaWindow, true);
      // This updates and handles dynamic workspaces
      this.updateMetaWorkspaceMonitor(
        "track-current-windows",
        metaWindow.get_monitor(),
        metaWindow
      );
    }
    this.updateDecorationLayout();
  }

  _validWindow(metaWindow) {
    let windowType = metaWindow.get_window_type();
    return (
      windowType === Meta.WindowType.NORMAL ||
      windowType === Meta.WindowType.MODAL_DIALOG ||
      windowType === Meta.WindowType.DIALOG
    );
  }

  windowDestroy(actor) {
    // Never let a preview outline or animation tween outlive the window.
    this.windowAnim?.forget(actor);
    this._destroyPreviewHint();
    // Release any resources on the window
    let border = actor.border;
    if (border) {
      if (global.window_group) {
        global.window_group.remove_child(border);
        border.hide();
        border = null;
      }
    }

    let splitBorder = actor.splitBorder;
    if (splitBorder) {
      if (global.window_group) {
        global.window_group.remove_child(splitBorder);
        splitBorder.hide();
        splitBorder = null;
      }
    }

    let nodeWindow;
    nodeWindow = this.tree.findNodeByActor(actor);

    if (nodeWindow?.isWindow()) {
      this._clearSettling(nodeWindow.nodeValue);
      this.tree.removeNode(nodeWindow);
      this.renderTree("window-destroy-quick", true);
      this.removeFloatOverride(nodeWindow.nodeValue, true);
    }

    // find the next attachNode here
    let focusNodeWindow = this.tree.findNode(this.focusMetaWindow);
    if (focusNodeWindow) {
      this.tree.attachNode = focusNodeWindow.parentNode;
    }

    this.queueEvent({
      name: "window-destroy",
      callback: () => {
        this.renderTree("window-destroy", true);
      },
    });
  }

  /**
   * Handles any workspace/monitor update for the Meta.Window.
   */
  updateMetaWorkspaceMonitor(from, _monitor, metaWindow) {
    if (this._validWindow(metaWindow)) {
      if (metaWindow.get_workspace() === null) return;
      let existNodeWindow = this.tree.findNode(metaWindow);
      let metaMonWs = this.monWsKey(metaWindow.get_monitor(), metaWindow.get_workspace().index());
      let metaMonWsNode = this.tree.findNode(metaMonWs);
      if (existNodeWindow) {
        if (existNodeWindow.parentNode && metaMonWsNode) {
          // Uses the existing workspace, monitor that the metaWindow
          // belongs to.
          let containsWindow = metaMonWsNode.contains(existNodeWindow);
          if (
            !containsWindow &&
            !metaWindow.forgeSettling &&
            !this._keepsTreeMonitor(existNodeWindow, metaMonWs)
          ) {
            // handle cleanup of resize percentages
            let existParent = existNodeWindow.parentNode;
            this.tree.resetSiblingPercent(existParent);
            metaMonWsNode.appendChild(existNodeWindow);

            // Ensure that the workspace tiling is honored
            if (this.isActiveWindowWorkspaceTiled(metaWindow)) {
              if (!this.grabOp === Meta.GrabOp.WINDOW_BASE) this.updateTabbedFocus(existNodeWindow);
              this.updateStackedFocus(existNodeWindow);
            } else {
              if (this.floatingWindow(existNodeWindow)) {
                existNodeWindow.nodeValue.raise();
              }
            }
          }
        }
      }
      this.renderTree(from);
    }
  }

  /**
   * Forge places tiled windows: one on another monitor that is not being
   * dragged there is in transit, not moved by the user. A Wayland resize
   * applies the new position before the new size, and Mutter may restore a
   * saved position. Following it to that monitor re-tiled it there, the next
   * resize crossed back, and windows bounced between monitors at each render.
   * The next render puts it back in its tile instead.
   */
  _keepsTreeMonitor(nodeWindow, metaMonWs) {
    // Floating windows go where they are put, and dragged ones (GRAB_TILE)
    // need to follow the pointer for the drop
    if (!nodeWindow.isTile() || global.display.is_grabbed()) return false;
    // A window that was just placed by Forge stays on its target monitor
    if (nodeWindow.nodeValue?.forgeSettling) return true;
    const treeMonWs = this.tree.findAncestorMonitor(nodeWindow)?.nodeValue;
    const treeMonitor = Utils.monitorIndex(treeMonWs);
    if (treeMonitor < 0 || treeMonitor >= global.display.get_n_monitors()) return false;
    // Same monitor, other workspace: the window was sent to that workspace
    return treeMonitor !== Utils.monitorIndex(metaMonWs);
  }

  /**
   * Handle any updates to the current focused window's position.
   * Useful for updating the active window border, etc.
   */
  updateMetaPositionSize(_metaWindow, from) {
    let focusMetaWindow = this.focusMetaWindow;
    if (!focusMetaWindow) return;

    let focusNodeWindow = this.findNodeWindow(focusMetaWindow);
    if (!focusNodeWindow) return;

    let tilingModeEnabled = this.ext.settings.get_boolean("tiling-mode-enabled");
    // The grabbed window may not be the focus window (e.g. tab drag)
    let grabbedNodeWindow = _metaWindow ? this.findNodeWindow(_metaWindow) : null;
    let activeNodeWindow = grabbedNodeWindow?.grabMode ? grabbedNodeWindow : focusNodeWindow;

    if (activeNodeWindow.grabMode && tilingModeEnabled) {
      if (activeNodeWindow.grabMode === GRAB_TYPES.RESIZING) {
        this._handleResizing(activeNodeWindow);
      } else if (activeNodeWindow.grabMode === GRAB_TYPES.MOVING) {
        this._handleMoving(activeNodeWindow);
      }
    } else {
      if (
        (() => {
          try {
            // GNOME 49+
            return !focusMetaWindow.is_maximized();
          } catch (e) {
            // pre-49 fallback
            return focusMetaWindow.get_maximized() === 0;
          }
        })()
      ) {
        this.renderTree(from);
      }
    }
    this.updateBorderLayout();
    this.updateDecorationLayout();
  }

  updateDecorationLayout() {
    if (this._freezeRender) return;
    let activeWsNode = this.currentWsNode;
    let allCons = this.tree.getNodeByType(NODE_TYPES.CON);

    // First, hide all decorations:
    allCons.forEach((con) => {
      if (con.decoration) {
        con.decoration.hide();
      }
    });

    // Next, handle showing-desktop usually by Super + D
    if (!activeWsNode) return;
    let allWindows = activeWsNode.getNodeByType(NODE_TYPES.WINDOW);
    let allHiddenWindows = allWindows.filter((w) => {
      let metaWindow = w.nodeValue;
      return !metaWindow.showing_on_its_workspace() || metaWindow.minimized;
    });

    // Then if all hidden, do not proceed showing the decorations at all;
    if (allWindows.length === allHiddenWindows.length) return;

    // Show the decoration where on all monitors of active workspace
    // But not on the monitor where there is a maximized or fullscreen window
    // Note, that when multi-display, user can have multi maximized windows,
    // So it needs to be fully filtered:
    let monWsNoMaxWindows = activeWsNode.getNodeByType(NODE_TYPES.MONITOR).filter((monitor) => {
      return (
        monitor.getNodeByType(NODE_TYPES.WINDOW).filter((w) => {
          return (() => {
            try {
              // GNOME 49+
              return w.nodeValue.is_maximized() || w.nodeValue.is_fullscreen();
            } catch (e) {
              // pre-49 fallback
              return (
                w.nodeValue.get_maximized() === Meta.MaximizeFlags.BOTH ||
                w.nodeValue.is_fullscreen()
              );
            }
          })();
        }).length === 0
      );
    });

    monWsNoMaxWindows.forEach((monitorWs) => {
      let activeMonWsCons = monitorWs.getNodeByType(NODE_TYPES.CON);
      activeMonWsCons.forEach((con) => {
        let tiled = this.tree.getTiledChildren(con.childNodes);
        let showTabs = this.ext.settings.get_boolean("showtab-decoration-enabled");
        if (con.decoration && tiled.length > 0 && showTabs) {
          con.decoration.show();
          if (global.window_group.contains(con.decoration) && this.focusMetaWindow) {
            global.window_group.remove_child(con.decoration);
            // Show it below the focused window
            global.window_group.insert_child_below(
              con.decoration,
              this.focusMetaWindow.get_compositor_private()
            );
          }
          con.childNodes.forEach((cn) => {
            cn.render();
          });
        }
      });
    });
  }

  freezeRender() {
    this._freezeRender = true;
  }

  unfreezeRender() {
    this._freezeRender = false;
  }

  floatingWindow(node) {
    if (!node) return false;
    return node.nodeType === NODE_TYPES.WINDOW && node.mode === WINDOW_MODES.FLOAT;
  }

  /**
   * Moves the pointer along with the nodeWindow's meta
   *
   * This is useful for making sure that Forge calculates the attachNode
   * properly
   */
  movePointerWith(nodeWindow, { force = false, rect = null } = {}) {
    if (!nodeWindow || !nodeWindow._data) return;
    const shouldWarp = force || this.ext.settings.get_boolean("move-pointer-focus-enabled");
    if (shouldWarp) {
      this.storePointerLastPosition(this.lastFocusedWindow);
      if (this.canMovePointerInsideNodeWindow(nodeWindow, rect)) {
        this.warpPointerToNodeWindow(nodeWindow, rect);
      }
    }
    this.lastFocusedWindow = nodeWindow;
    this.tree.debugParentNodes(nodeWindow);
  }

  /**
   * Warp to a node once its frame has reached the tile the tree gave it
   * (frames apply asynchronously on Wayland). Used after a cross-monitor
   * move, where the destination rect is not the final tile yet.
   */
  warpPointerWhenSettled(nodeWindow) {
    if (!nodeWindow) return;
    const started = GLib.get_monotonic_time();
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
      if (this.disabled || !nodeWindow.nodeValue || !nodeWindow.rect) return GLib.SOURCE_REMOVE;
      const frame = nodeWindow.nodeValue.get_frame_rect();
      const target = nodeWindow.rect;
      const near = (a, b) => Math.abs(a - Math.trunc(b)) <= 2;
      const settled =
        near(frame.x, target.x) &&
        near(frame.y, target.y) &&
        near(frame.width, target.width) &&
        near(frame.height, target.height);
      if (!settled && GLib.get_monotonic_time() - started < 250000) return GLib.SOURCE_CONTINUE;
      this.movePointerWith(nodeWindow);
      return GLib.SOURCE_REMOVE;
    });
  }

  warpPointerToNodeWindow(nodeWindow, rect = null) {
    const newCoord = this.getPointerPositionInside(nodeWindow, rect);
    if (!newCoord) return;
    // GNOME 50+ removed Clutter.get_default_backend().
    const backend =
      global.stage?.context?.get_backend?.() ??
      (typeof Clutter.get_default_backend === "function" ? Clutter.get_default_backend() : null);
    const seat = backend?.get_default_seat?.();
    if (seat) {
      const wmTitle = nodeWindow.nodeValue.get_title();
      Logger.debug(`moved pointer to [${wmTitle}] at (${newCoord.x},${newCoord.y})`);
      seat.warp_pointer(newCoord.x, newCoord.y);
    }
  }

  getPointer() {
    return global.get_pointer();
  }

  minimizedWindow(node) {
    if (!node) return false;
    return node._type === NODE_TYPES.WINDOW && node._data && node._data.minimized;
  }

  swapWindowsUnderPointer(focusNodeWindow) {
    if (this.cancelGrab) {
      return;
    }
    let nodeWinAtPointer = this.findNodeWindowAtPointer(focusNodeWindow);
    if (nodeWinAtPointer) this.tree.swapPairs(focusNodeWindow, nodeWinAtPointer);
  }

  /**
   *
   * Handle previewing and applying where a drag-drop window is going to be tiled
   *
   */
  moveWindowToPointer(focusNodeWindow, preview = false) {
    if (this.cancelGrab) {
      return;
    }
    if (!focusNodeWindow || focusNodeWindow.mode !== WINDOW_MODES.GRAB_TILE) return;

    let nodeWinAtPointer = this.nodeWinAtPointer;

    if (nodeWinAtPointer) {
      const targetRect = nodeWinAtPointer.nodeValue.get_frame_rect();
      const parentNodeTarget = nodeWinAtPointer.parentNode;
      const currPointer = this.getPointer();
      const horizontal = parentNodeTarget.isHSplit() || parentNodeTarget.isTabbed();
      const isMonParent = parentNodeTarget.nodeType === NODE_TYPES.MONITOR;
      const isConParent = parentNodeTarget.nodeType === NODE_TYPES.CON;
      const centerLayout = this.ext.settings.get_string("dnd-center-layout").toUpperCase();
      const stacked = parentNodeTarget.isStacked();
      const tabbed = parentNodeTarget.isTabbed();
      const stackedOrTabbed = stacked || tabbed;
      const updatePreview = (focusNodeWindow, previewParams) => {
        let previewHint = this._previewHint;
        let previewHintEnabled = this.ext.settings.get_boolean("preview-hint-enabled");
        const previewRect = previewParams.targetRect;
        if (previewHint && previewHintEnabled) {
          if (!previewRect) {
            previewHint.hide();
            previewHint._forgeTargetRect = null;
            return;
          }
          previewHint.set_style_class_name(previewParams.className);
          const target = previewRect;
          const prev = previewHint._forgeTargetRect;
          const sameRect =
            prev &&
            Math.abs(prev.x - target.x) <= 1 &&
            Math.abs(prev.y - target.y) <= 1 &&
            Math.abs(prev.width - target.width) <= 1 &&
            Math.abs(prev.height - target.height) <= 1;
          if (!sameRect) {
            previewHint._forgeTargetRect = {
              x: target.x,
              y: target.y,
              width: target.width,
              height: target.height,
            };
            // Only tween when this hint was already placed at a previous
            // rect. A freshly created St.Bin reports visible: place it first,
            // otherwise the first preview tweened in from the wrong monitor.
            if (prev && previewHint.visible) {
              this.windowAnim.applyHint(previewHint, target);
            } else {
              this.windowAnim.placeHint(previewHint, target);
              previewHint.opacity = 255;
              previewHint.show();
            }
          }
          previewHint.show();
        }
      };
      const regions = (targetRect, regionWidth) => {
        leftRegion = {
          x: targetRect.x,
          y: targetRect.y,
          width: targetRect.width * regionWidth,
          height: targetRect.height,
        };

        rightRegion = {
          x: targetRect.x + targetRect.width * (1 - regionWidth),
          y: targetRect.y,
          width: targetRect.width * regionWidth,
          height: targetRect.height,
        };

        topRegion = {
          x: targetRect.x,
          y: targetRect.y,
          width: targetRect.width,
          height: targetRect.height * regionWidth,
        };

        bottomRegion = {
          x: targetRect.x,
          y: targetRect.y + targetRect.height * (1 - regionWidth),
          width: targetRect.width,
          height: targetRect.height * regionWidth,
        };

        centerRegion = {
          x: targetRect.x + targetRect.width * regionWidth,
          y: targetRect.y + targetRect.height * regionWidth,
          width: targetRect.width - targetRect.width * regionWidth * 2,
          height: targetRect.height - targetRect.height * regionWidth * 2,
        };

        return {
          left: leftRegion,
          right: rightRegion,
          top: topRegion,
          bottom: bottomRegion,
          center: centerRegion,
        };
      };
      let referenceNode = null;
      let containerNode;
      let childNode = focusNodeWindow;
      let previewParams = {
        className: "",
        targetRect: null,
      };
      let leftRegion;
      let rightRegion;
      let topRegion;
      let bottomRegion;
      let centerRegion;
      let previewWidth = 0.5;
      let hoverWidth = 0.3;

      // Hover region detects where the pointer is on the target drop window
      const hoverRegions = regions(targetRect, hoverWidth);

      // Preview region interprets the hover intersect where the focus window
      // would go when dropped
      const previewRegions = regions(targetRect, previewWidth);

      leftRegion = hoverRegions.left;
      rightRegion = hoverRegions.right;
      topRegion = hoverRegions.top;
      bottomRegion = hoverRegions.bottom;
      centerRegion = hoverRegions.center;

      const isLeft = Utils.rectContainsPoint(leftRegion, currPointer);
      const isRight = Utils.rectContainsPoint(rightRegion, currPointer);
      const isTop = Utils.rectContainsPoint(topRegion, currPointer);
      const isBottom = Utils.rectContainsPoint(bottomRegion, currPointer);
      const isCenter = Utils.rectContainsPoint(centerRegion, currPointer);

      if (isCenter) {
        if (centerLayout == "SWAP") {
          referenceNode = nodeWinAtPointer;
          previewParams = {
            targetRect: targetRect,
          };
        } else {
          if (stackedOrTabbed) {
            containerNode = parentNodeTarget;
            referenceNode = null;
            previewParams = {
              className: stacked ? "window-tilepreview-stacked" : "window-tilepreview-tabbed",
              targetRect: targetRect,
            };
          } else {
            if (isMonParent) {
              childNode.createCon = true;
              containerNode = parentNodeTarget;
              referenceNode = nodeWinAtPointer;
              previewParams = {
                targetRect: targetRect,
              };
            } else {
              containerNode = parentNodeTarget;
              referenceNode = null;
              const parentTargetRect = this.tree.processGap(parentNodeTarget);
              previewParams = {
                targetRect: parentTargetRect,
              };
            }
          }
        }
      } else if (isLeft) {
        previewParams = {
          targetRect: previewRegions.left,
        };

        if (stackedOrTabbed) {
          // treat any windows on stacked or tabbed layouts to be
          // a single node unit: the con itself and then
          // split left, top, right or bottom accordingly (subsequent if conditions):
          childNode.detachWindow = true;
          if (!isMonParent) {
            referenceNode = parentNodeTarget;
            containerNode = parentNodeTarget.parentNode;
          } else {
            // It is a monitor that's a stack/tab
            // TODO: update the stacked/tabbed toggles to not
            // change layout if the parent is a monitor?
          }
        } else {
          if (horizontal) {
            containerNode = parentNodeTarget;
            referenceNode = nodeWinAtPointer;
          } else {
            // vertical orientation
            childNode.createCon = true;
            containerNode = parentNodeTarget;
            referenceNode = nodeWinAtPointer;
          }
        }
      } else if (isRight) {
        previewParams = {
          targetRect: previewRegions.right,
        };
        if (stackedOrTabbed) {
          // treat any windows on stacked or tabbed layouts to be
          // a single node unit: the con itself and then
          // split left, top, right or bottom accordingly (subsequent if conditions):
          childNode.detachWindow = true;
          if (!isMonParent) {
            referenceNode = parentNodeTarget.nextSibling;
            containerNode = parentNodeTarget.parentNode;
          } else {
            // It is a monitor that's a stack/tab
            // TODO: update the stacked/tabbed toggles to not
            // change layout if the parent is a monitor?
          }
        } else {
          if (horizontal) {
            containerNode = parentNodeTarget;
            referenceNode = nodeWinAtPointer.nextSibling;
          } else {
            childNode.createCon = true;
            containerNode = parentNodeTarget;
            referenceNode = nodeWinAtPointer.nextSibling;
          }
        }
      } else if (isTop) {
        previewParams = {
          targetRect: previewRegions.top,
        };
        if (stackedOrTabbed) {
          // treat any windows on stacked or tabbed layouts to be
          // a single node unit: the con itself and then
          // split left, top, right or bottom accordingly (subsequent if conditions):
          if (!isMonParent) {
            containerNode = parentNodeTarget;
            referenceNode = null;
            previewParams = {
              className: stacked ? "window-tilepreview-stacked" : "window-tilepreview-tabbed",
              targetRect: targetRect,
            };
          } else {
            // It is a monitor that's a stack/tab
            // TODO: update the stacked/tabbed toggles to not
            // change layout if the parent is a monitor?
          }
        } else {
          if (horizontal) {
            childNode.createCon = true;
            containerNode = parentNodeTarget;
            referenceNode = nodeWinAtPointer;
          } else {
            containerNode = parentNodeTarget;
            referenceNode = nodeWinAtPointer;
          }
        }
      } else if (isBottom) {
        previewParams = {
          targetRect: previewRegions.bottom,
        };
        if (stackedOrTabbed) {
          // treat any windows on stacked or tabbed layouts to be
          // a single node unit: the con itself and then
          // split left, top, right or bottom accordingly (subsequent if conditions):
          if (!isMonParent) {
            containerNode = parentNodeTarget;
            referenceNode = null;
            previewParams = {
              className: stacked ? "window-tilepreview-stacked" : "window-tilepreview-tabbed",
              targetRect: targetRect,
            };
          } else {
            // It is a monitor that's a stack/tab
            // TODO: update the stacked/tabbed toggles to not
            // change layout if the parent is a monitor?
          }
        } else {
          if (horizontal) {
            childNode = focusNodeWindow;
            childNode.createCon = true;
            containerNode = parentNodeTarget;
            referenceNode = nodeWinAtPointer.nextSibling;
          } else {
            childNode = focusNodeWindow;
            containerNode = parentNodeTarget;
            referenceNode = nodeWinAtPointer.nextSibling;
          }
        }
      }

      if (!isCenter) {
        if (stackedOrTabbed) {
          if (isLeft || isRight) {
            previewParams.className = "window-tilepreview-tiled";
          } else if (isTop || isBottom) {
            previewParams.className = stacked
              ? "window-tilepreview-stacked"
              : "window-tilepreview-tabbed";
          }
        } else {
          previewParams.className = "window-tilepreview-tiled";
        }
      } else if (isCenter) {
        if (!stackedOrTabbed) previewParams.className = this._getDragDropCenterPreviewStyle();
      }

      if (!preview) {
        const previousParent = focusNodeWindow.parentNode;
        this.tree.resetSiblingPercent(containerNode);
        this.tree.resetSiblingPercent(previousParent);

        if (focusNodeWindow.tab) {
          let decoParent = focusNodeWindow.tab.get_parent();
          if (decoParent) decoParent.remove_child(focusNodeWindow.tab);
        }

        if (childNode.createCon) {
          const numWin = parentNodeTarget.childNodes.filter(
            (c) => c.nodeType === NODE_TYPES.WINDOW
          ).length;
          const numChild = parentNodeTarget.childNodes.length;
          const sameNumChild = numWin === numChild;
          // Child Node will still be created
          if (
            !isCenter &&
            ((isConParent && numWin === 1 && sameNumChild) ||
              (isMonParent && numWin == 2 && sameNumChild))
          ) {
            childNode = parentNodeTarget;
          } else {
            childNode = new Node(NODE_TYPES.CON, new St.Bin());
            containerNode.insertBefore(childNode, referenceNode);
            childNode.appendChild(nodeWinAtPointer);
          }

          if (isLeft || isTop) {
            childNode.insertBefore(focusNodeWindow, nodeWinAtPointer);
          } else if (isRight || isBottom || isCenter) {
            childNode.insertBefore(focusNodeWindow, null);
          }

          if (isLeft || isRight) {
            childNode.layout = LAYOUT_TYPES.HSPLIT;
          } else if (isTop || isBottom) {
            childNode.layout = LAYOUT_TYPES.VSPLIT;
          } else if (isCenter) {
            childNode.layout = LAYOUT_TYPES[centerLayout];
          }
        } else if (childNode.detachWindow) {
          const orientation =
            isLeft || isRight ? ORIENTATION_TYPES.HORIZONTAL : ORIENTATION_TYPES.VERTICAL;
          this.tree.split(childNode, orientation);
          containerNode.insertBefore(childNode.parentNode, referenceNode);
        } else if (isCenter && centerLayout == "SWAP") {
          this.tree.swapPairs(referenceNode, focusNodeWindow);
          this.renderTree("drag-swap");
        } else {
          // Child Node is a WINDOW
          containerNode.insertBefore(childNode, referenceNode);
          if (isLeft || isRight) {
            containerNode.layout = LAYOUT_TYPES.HSPLIT;
          } else if (isTop || isBottom) {
            if (!stackedOrTabbed) containerNode.layout = LAYOUT_TYPES.VSPLIT;
          } else if (isCenter) {
            if (containerNode.isHSplit() || containerNode.isVSplit()) {
              containerNode.layout = LAYOUT_TYPES[centerLayout];
            }
          }
        }
        previousParent.resetLayoutSingleChild();
      } else {
        updatePreview(focusNodeWindow, previewParams);
      }
      childNode.createCon = false;
      childNode.detachWindow = false;
    }
  }

  canMovePointerInsideNodeWindow(nodeWindow, rect = null) {
    if (nodeWindow && nodeWindow._data) {
      const metaWindow = nodeWindow.nodeValue;
      const metaRect = rect ?? this._targetRect(metaWindow);
      const pointerCoord = global.get_pointer();
      return (
        metaRect &&
        // xdg-copy creates a 1x1 pixel window to capture mouse events.
        metaRect.width > 8 &&
        metaRect.height > 8 &&
        !Utils.rectContainsPoint(metaRect, pointerCoord) &&
        !metaWindow.minimized &&
        !Main.overview.visible &&
        !this.pointerIsOverParentDecoration(nodeWindow, pointerCoord)
      );
    }
    return false;
  }

  pointerIsOverParentDecoration(nodeWindow, pointerCoord) {
    if (pointerCoord && nodeWindow && nodeWindow.parentNode) {
      let node = nodeWindow.parentNode;
      if (node.isTabbed() || node.isStacked()) {
        return Utils.rectContainsPoint(node.rect, pointerCoord);
      }
    }
    return false;
  }

  getPointerPositionInside(nodeWindow, rect = null) {
    if (nodeWindow && nodeWindow._data) {
      const metaWindow = nodeWindow.nodeValue;
      const metaRect = rect ?? metaWindow.get_frame_rect();
      // on: last position of cursor inside window
      // on: titlebar: near to app toolbars, menubar, tabs, etc...
      let [wx, wy] = nodeWindow.pointer
        ? [nodeWindow.pointer.x, nodeWindow.pointer.y]
        : [metaRect.width / 2, 8];
      let px = wx >= metaRect.width ? metaRect.width - 8 : wx;
      let py = wy >= metaRect.height ? metaRect.height - 8 : wy;
      return {
        x: metaRect.x + px,
        y: metaRect.y + py,
      };
    }
    return null;
  }

  storePointerLastPosition(nodeWindow) {
    if (nodeWindow && nodeWindow._data) {
      const metaWindow = nodeWindow.nodeValue;
      const metaRect = metaWindow.get_frame_rect();
      const pointerCoord = global.get_pointer();
      if (Utils.rectContainsPoint(metaRect, pointerCoord)) {
        let px = pointerCoord[0] - metaRect.x;
        let py = pointerCoord[1] - metaRect.y;
        if (px > 0 && py > 0) {
          nodeWindow.pointer = { x: px, y: py };
          Logger.debug(`stored pointer for [${metaWindow.get_title()}] at (${px},${py})`);
        }
      }
    }
  }

  findNodeWindowAtPointer(focusNodeWindow) {
    let pointerCoord = global.get_pointer();

    let nodeWinAtPointer = this._findNodeWindowAtPointer(focusNodeWindow.nodeValue, pointerCoord);
    return nodeWinAtPointer;
  }

  /**
   * Focus the window under the pointer and raise it.
   *
   * @returns {boolean} true if we should continue polling, false otherwise
   */
  _focusWindowUnderPointer() {
    // Break the loop if the user has disabled the feature
    // or if the window manager is disabled
    if (!this.shouldFocusOnHover || this.disabled) return false;

    // We don't want to focus windows when the overview is visible
    if (Main.overview.visible) return true;

    // Get the global mouse position
    let pointer = global.get_pointer();

    const metaWindow = this._getMetaWindowAtPointer(pointer);

    // Only act when the pointer enters another window, like sloppy focus.
    // Focusing and raising on every tick fought Mutter each time it focused
    // another window (a new one, a dialog...) at the frame rate, and every
    // focus change re-rendered the tree: windows flickered.
    if (metaWindow === this._lastHoveredWindow) return true;
    this._lastHoveredWindow = metaWindow;

    // Menus and other non-focusable windows only occlude what is below them
    if (metaWindow && this._validWindow(metaWindow)) {
      if (!metaWindow.has_focus()) metaWindow.focus(global.get_current_time());
      // Raise it to the top
      metaWindow.raise();
    }

    // Continue polling
    return true;
  }

  /**
   * Get the Meta.Window at the pointer coordinates
   *
   * @param {[number, number]} pointer x and y coordinates
   * @returns null if no window is found, otherwise the Meta.Window
   */
  _getMetaWindowAtPointer(pointer) {
    const windows = global.get_window_actors();
    const [x, y] = pointer;
    const activeWorkspace = global.workspace_manager.get_active_workspace();

    // Iterate through the windows in reverse order to get the top-most window
    for (let i = windows.length - 1; i >= 0; i--) {
      let window = windows[i];
      let metaWindow = window.meta_window;

      // Windows of other workspaces, minimized or not mapped yet keep their
      // frame rect and must not catch the pointer
      if (!metaWindow || !window.visible || metaWindow.minimized) continue;
      if (!metaWindow.showing_on_its_workspace()) continue;
      if (!metaWindow.located_on_workspace(activeWorkspace)) continue;

      let { x: wx, y: wy, width, height } = metaWindow.get_frame_rect();

      // Check if the position is within the window bounds
      if (x >= wx && x <= wx + width && y >= wy && y <= wy + height) {
        return metaWindow;
      }
    }

    // No window found at the pointer
    return null;
  }

  /**
   * Finds the NodeWindow under the Meta.Window and the
   * current pointer coordinates;
   */
  _findNodeWindowAtPointer(metaWindow, pointer) {
    if (!metaWindow) return undefined;

    let sortedWindows = this.sortedWindows;

    if (!sortedWindows) {
      Logger.warn("No sorted windows");
      return;
    }

    for (let i = 0, n = sortedWindows.length; i < n; i++) {
      const w = sortedWindows[i];
      const metaRect = w.get_frame_rect();
      const atPointer = Utils.rectContainsPoint(metaRect, pointer);
      if (atPointer) return this.tree.getNodeByValue(w);
    }

    return null;
  }

  _handleGrabOpBegin(_display, metaWindow, grabOp) {
    this.grabOp = grabOp;
    this.trackCurrentMonWs();
    // A previous grab may have left its preview outline behind (e.g. browser
    // tab drag-and-drop), so start every grab from a clean slate.
    this._destroyPreviewHint();
    if (!metaWindow) return;
    // Ignore transient windows (e.g. tab drag surrogates) and windows that
    // Forge is still placing: they are not tile candidates themselves.
    if (metaWindow.get_transient_for() !== null) return;
    if (metaWindow.forgeSettling) return;
    let nodeWindow = this.findNodeWindow(metaWindow);
    if (!nodeWindow) return;

    const frameRect = metaWindow.get_frame_rect();
    const gaps = this.calculateGaps(nodeWindow);

    nodeWindow.grabMode = Utils.grabMode(grabOp);
    if (nodeWindow.grabMode === GRAB_TYPES.MOVING && nodeWindow.mode === WINDOW_MODES.TILE) {
      this.freezeRender();
      nodeWindow.mode = WINDOW_MODES.GRAB_TILE;
    }

    nodeWindow.initGrabOp = grabOp;
    nodeWindow.initRect = Utils.removeGapOnRect(frameRect, gaps);

    // Start live-resize polling loop for resize grabs
    if (nodeWindow.grabMode === GRAB_TYPES.RESIZING) {
      this._startLiveResizeLoop(nodeWindow);
    }
  }

  _startLiveResizeLoop(focusNodeWindow) {
    this._stopLiveResizeLoop();

    // Cache gaps once — they don't change during a resize
    const gaps = this.calculateGaps(focusNodeWindow);
    let lastWidth = focusNodeWindow.initRect?.width;
    let lastHeight = focusNodeWindow.initRect?.height;

    this._liveResizeSrcId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
      const metaWindow = focusNodeWindow.nodeValue;
      if (!metaWindow || !focusNodeWindow.grabMode) {
        this._liveResizeSrcId = 0;
        return GLib.SOURCE_REMOVE;
      }

      const frameRect = metaWindow.get_frame_rect();
      const currentRect = Utils.removeGapOnRect(frameRect, gaps);

      // Skip if size hasn't changed — also prevents double-processing on X11
      // where size-changed signals fire alongside this loop
      if (currentRect.width === lastWidth && currentRect.height === lastHeight) {
        return GLib.SOURCE_CONTINUE;
      }
      lastWidth = currentRect.width;
      lastHeight = currentRect.height;

      const resizedParents = this._handleResizing(focusNodeWindow);

      // Update initRect so next tick delta is relative to current frame,
      // not the grab start (prevents percent accumulation)
      focusNodeWindow.initRect = currentRect;

      this._liveResizeNeighbors(focusNodeWindow, resizedParents);

      return GLib.SOURCE_CONTINUE;
    });
  }

  _stopLiveResizeLoop() {
    if (this._liveResizeSrcId) {
      GLib.Source.remove(this._liveResizeSrcId);
      this._liveResizeSrcId = 0;
    }
  }

  _handleGrabOpEnd(_display, metaWindow, grabOp) {
    this._stopLiveResizeLoop();
    this.unfreezeRender();
    // The window whose grab ended (a keyboard resize passes it too): focus may have moved since
    let focusMetaWindow = metaWindow ?? this.focusMetaWindow;
    let focusNodeWindow = focusMetaWindow ? this.findNodeWindow(focusMetaWindow) : null;
    // Use the actually grabbed window, not the focused one: a browser tab
    // drag sends start/end for the transient window.
    let grabbedNodeWindow =
      metaWindow && metaWindow.get_transient_for() === null && !metaWindow.forgeSettling
        ? this.findNodeWindow(metaWindow)
        : null;

    if (grabbedNodeWindow && !this.cancelGrab) {
      // WINDOW_BASE is when grabbing the window decoration
      // COMPOSITOR is when something like Overview requesting a grab, especially when Super is pressed.
      if (
        grabOp === Meta.GrabOp.WINDOW_BASE ||
        grabOp === Meta.GrabOp.COMPOSITOR ||
        grabOp === Meta.GrabOp.MOVING_UNCONSTRAINED
      ) {
        if (this.allowDragDropTile()) {
          this.moveWindowToPointer(grabbedNodeWindow);
        }
      }
    }
    this._grabCleanup();

    const checkMetaWindow = focusMetaWindow ?? metaWindow;
    if (
      checkMetaWindow &&
      (() => {
        try {
          // GNOME 49+
          return !checkMetaWindow.is_maximized();
        } catch (e) {
          // pre-49 fallback
          return checkMetaWindow.get_maximized() === 0;
        }
      })()
    ) {
      this.renderTree("grab-op-end");
    }

    const activeNodeWindow = grabbedNodeWindow ?? focusNodeWindow;
    this.updateStackedFocus(activeNodeWindow);
    this.updateTabbedFocus(activeNodeWindow);
    this.nodeWinAtPointer = null;
  }

  _destroyPreviewHint() {
    if (!this._previewHint) return;
    this.windowAnim.stopHint(this._previewHint);
    this._previewHint.hide();
    if (this._previewHint.get_parent()) {
      global.window_group.remove_child(this._previewHint);
    }
    this._previewHint.destroy();
    this._previewHint = null;
  }

  _grabCleanup() {
    this.cancelGrab = false;
    this._destroyPreviewHint();
    // Every grab ends at some point, and every node should then be out of grab
    // state. Sweeping the tree also covers nodes whose grab-op-end was never
    // delivered for them (transient windows of browser tab DnD).
    this.tree.getNodeByType(NODE_TYPES.WINDOW).forEach((nodeWindow) => {
      nodeWindow.initRect = null;
      nodeWindow.grabMode = null;
      nodeWindow.initGrabOp = null;
      if (nodeWindow.mode === WINDOW_MODES.GRAB_TILE) {
        nodeWindow.mode = WINDOW_MODES.TILE;
      }
    });
  }

  allowDragDropTile() {
    return this.kbd.allowDragDropTile();
  }

  /**
   * Update the percents of the resized node and its neighbour from the
   * focused window's current size.
   *
   * @returns {Set} the parent nodes whose children's percents were changed,
   *   so a live resize can re-layout exactly those containers.
   */
  _handleResizing(focusNodeWindow) {
    const resizedParents = new Set();
    if (!focusNodeWindow || focusNodeWindow.isFloat()) return resizedParents;
    let grabOps = Utils.decomposeGrabOp(this.grabOp);
    for (let grabOp of grabOps) {
      let initGrabOp = focusNodeWindow.initGrabOp;
      let direction = Utils.directionFromGrab(grabOp);
      let orientation = Utils.orientationFromGrab(grabOp);
      let parentNodeForFocus = focusNodeWindow.parentNode;
      // normalize the rect without gaps
      let frameRect = focusNodeWindow.nodeValue.get_frame_rect();
      let gaps = this.calculateGaps(focusNodeWindow);
      let currentRect = Utils.removeGapOnRect(frameRect, gaps);
      let firstRect;
      let secondRect;
      let parentRect;
      let resizePairForWindow;

      if (initGrabOp === Meta.GrabOp.RESIZING_UNKNOWN) {
        // the direction is null so do not process yet below.
        return resizedParents;
      } else {
        resizePairForWindow = this.tree.nextVisible(focusNodeWindow, direction);
        // Nothing that way (nextVisible() can return -1), or another monitor: no split to resize
        if (!(resizePairForWindow instanceof Node) || resizePairForWindow.isMonitor()) continue;
      }

      let sameParent = resizePairForWindow
        ? resizePairForWindow.parentNode === focusNodeWindow.parentNode
        : false;

      if (orientation === ORIENTATION_TYPES.HORIZONTAL) {
        if (sameParent) {
          // use the window or con pairs
          if (this.tree.getTiledChildren(parentNodeForFocus.childNodes).length <= 1) {
            return resizedParents;
          }

          firstRect = focusNodeWindow.initRect;
          if (resizePairForWindow) {
            if (
              !this.floatingWindow(resizePairForWindow) &&
              !this.minimizedWindow(resizePairForWindow)
            ) {
              secondRect = resizePairForWindow.rect;
            } else {
              // TODO try to get the next resize pair?
            }
          }

          if (!firstRect || !secondRect) {
            return resizedParents;
          }

          parentRect = parentNodeForFocus.rect;
          let [firstSize, secondSize] = this._resizePairSizes(
            focusNodeWindow,
            (focusNodeWindow.rect ?? firstRect).width,
            resizePairForWindow,
            secondRect.width,
            currentRect.width,
            orientation
          );
          let firstPercent = firstSize / parentRect.width;
          let secondPercent = secondSize / parentRect.width;
          focusNodeWindow.percent = firstPercent;
          resizePairForWindow.percent = secondPercent;
          resizedParents.add(parentNodeForFocus);
        } else {
          // use the parent pairs (con to another con or window)
          if (resizePairForWindow && resizePairForWindow.parentNode) {
            if (this.tree.getTiledChildren(resizePairForWindow.parentNode.childNodes).length <= 1) {
              return resizedParents;
            }
            let firstWindowRect = focusNodeWindow.initRect;
            // The other side of the resized edge: the child of the neighbour's container that
            // holds the resized window (not simply the next index, which can be a minimized or
            // floating sibling)
            parentNodeForFocus = resizePairForWindow.parentNode.childNodes.find(
              (c) => c === focusNodeWindow || c.contains(focusNodeWindow)
            );
            if (!parentNodeForFocus) return resizedParents;
            firstRect = parentNodeForFocus.rect;
            secondRect = resizePairForWindow.rect;
            if (!firstRect || !secondRect) {
              return resizedParents;
            }

            parentRect = parentNodeForFocus.parentNode.rect;
            let [firstSize, secondSize] = this._resizePairSizes(
              parentNodeForFocus,
              firstRect.width,
              resizePairForWindow,
              secondRect.width,
              firstRect.width + currentRect.width - (focusNodeWindow.rect ?? firstWindowRect).width,
              orientation
            );
            let firstPercent = firstSize / parentRect.width;
            let secondPercent = secondSize / parentRect.width;
            parentNodeForFocus.percent = firstPercent;
            resizePairForWindow.percent = secondPercent;
            resizedParents.add(resizePairForWindow.parentNode);
          }
        }
      } else if (orientation === ORIENTATION_TYPES.VERTICAL) {
        if (sameParent) {
          // use the window or con pairs
          if (this.tree.getTiledChildren(parentNodeForFocus.childNodes).length <= 1) {
            return resizedParents;
          }
          firstRect = focusNodeWindow.initRect;
          if (resizePairForWindow) {
            if (
              !this.floatingWindow(resizePairForWindow) &&
              !this.minimizedWindow(resizePairForWindow)
            ) {
              secondRect = resizePairForWindow.rect;
            } else {
              // TODO try to get the next resize pair?
            }
          }
          if (!firstRect || !secondRect) {
            return resizedParents;
          }
          parentRect = parentNodeForFocus.rect;
          let [firstSize, secondSize] = this._resizePairSizes(
            focusNodeWindow,
            (focusNodeWindow.rect ?? firstRect).height,
            resizePairForWindow,
            secondRect.height,
            currentRect.height,
            orientation
          );
          let firstPercent = firstSize / parentRect.height;
          let secondPercent = secondSize / parentRect.height;
          focusNodeWindow.percent = firstPercent;
          resizePairForWindow.percent = secondPercent;
          resizedParents.add(parentNodeForFocus);
        } else {
          // use the parent pairs (con to another con or window)
          if (resizePairForWindow && resizePairForWindow.parentNode) {
            if (this.tree.getTiledChildren(resizePairForWindow.parentNode.childNodes).length <= 1) {
              return resizedParents;
            }
            let firstWindowRect = focusNodeWindow.initRect;
            // The other side of the resized edge: the child of the neighbour's container that
            // holds the resized window (not simply the next index, which can be a minimized or
            // floating sibling)
            parentNodeForFocus = resizePairForWindow.parentNode.childNodes.find(
              (c) => c === focusNodeWindow || c.contains(focusNodeWindow)
            );
            if (!parentNodeForFocus) return resizedParents;
            firstRect = parentNodeForFocus.rect;
            secondRect = resizePairForWindow.rect;
            if (!firstRect || !secondRect) {
              return resizedParents;
            }

            parentRect = parentNodeForFocus.parentNode.rect;
            let [firstSize, secondSize] = this._resizePairSizes(
              parentNodeForFocus,
              firstRect.height,
              resizePairForWindow,
              secondRect.height,
              firstRect.height +
                currentRect.height -
                (focusNodeWindow.rect ?? firstWindowRect).height,
              orientation
            );
            let firstPercent = firstSize / parentRect.height;
            let secondPercent = secondSize / parentRect.height;
            parentNodeForFocus.percent = firstPercent;
            resizePairForWindow.percent = secondPercent;
            resizedParents.add(resizePairForWindow.parentNode);
          }
        }
      }
    }
    return resizedParents;
  }

  /**
   * New sizes for two adjacent nodes after a resize that asks for `first` to become
   * `newFirstSize`. The pair keeps its combined size, and neither node goes below its
   * minimum size. Without this, a resize keeps moving percents after a neighbour has stopped
   * shrinking, pushing it off-screen or over other windows, with percents over 100%.
   */
  _resizePairSizes(first, firstSize, second, secondSize, newFirstSize, orientation) {
    const total = firstSize + secondSize;
    const minFirst = this.tree.minSizeOf(first, orientation);
    const minSecond = this.tree.minSizeOf(second, orientation);
    if (minFirst + minSecond > total) {
      // Both minimums can't fit: allow only a change that leaves neither node further below its
      // minimum than it already is
      const size = Math.min(
        Math.max(newFirstSize, Math.min(firstSize, minFirst)),
        total - Math.min(secondSize, minSecond)
      );
      return [size, total - size];
    }
    const size = Math.min(Math.max(newFirstSize, minFirst), total - minSecond);
    return [size, total - size];
  }

  /**
   * During a mouse-drag resize, immediately re-layout all tiled windows
   * EXCEPT the one currently being dragged (GNOME owns its position).
   * Bypasses this.move() which is blocked by metaWindow.grabbed on Wayland.
   */
  _liveResizeNeighbors(draggingNodeWindow, resizedParents) {
    const draggingMetaWin = draggingNodeWindow.nodeValue;

    // Only reprocess the affected container subtrees, not the entire tree.
    // When the resize pair lives above the dragged window's own container
    // (e.g. resizing a window inside a con against a sibling of that con),
    // the percents were changed on that ancestor, so it must be reprocessed:
    // otherwise its children's rects stay stale for the whole grab, every tick
    // computes percents from the stale rects plus only that tick's delta, and
    // the layout snaps back when the grab ends.
    if (!resizedParents.size) return;
    const nested = (node) => [...resizedParents].some((p) => p !== node && p.contains(node));
    resizedParents.forEach((node) => {
      if (!nested(node)) this.tree.processNode(node);
    });

    // Move all tiled windows except the one being dragged
    const tiledWindows = this.tree.getNodeByType(NODE_TYPES.WINDOW);
    tiledWindows.forEach((nodeWin) => {
      if (nodeWin.nodeValue === draggingMetaWin) return; // GNOME owns this
      if (nodeWin.isFloat()) return;
      if (!nodeWin.renderRect) return;
      const r = nodeWin.renderRect;
      if (r.width > 0 && r.height > 0) {
        // Call move_resize_frame directly — this.move() bails out because
        // metaWindow.grabbed is true for all windows during a Wayland grab
        this._requestFrame(nodeWin.nodeValue, r);
      }
    });
  }

  _handleMoving(focusNodeWindow) {
    if (!focusNodeWindow || focusNodeWindow.mode !== WINDOW_MODES.GRAB_TILE) return;

    const nodeWinAtPointer = this.findNodeWindowAtPointer(focusNodeWindow);
    this.nodeWinAtPointer = nodeWinAtPointer;

    const hidePreview = () => {
      if (this._previewHint) {
        this._previewHint.hide();
        this._previewHint._forgeTargetRect = null;
      }
    };

    if (nodeWinAtPointer) {
      if (!this._previewHint) {
        this._previewHint = new St.Bin();
        this._previewHint._forgeTargetRect = null;
        global.window_group.add_child(this._previewHint);
      }

      if (this.allowDragDropTile()) {
        this.moveWindowToPointer(focusNodeWindow, true);
      } else {
        hidePreview();
      }
    } else {
      hidePreview();
    }
  }

  _parseFloatRules() {
    const raw = this.ext.settings.get_string("float-rules");
    if (raw === this._floatRulesRaw) return this._floatRules;
    this._floatRulesRaw = raw;
    this._floatRules = [];
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const rule of parsed) {
          if (!rule || typeof rule.pattern !== "string" || rule.pattern.length === 0) continue;
          let regex;
          try {
            regex = new RegExp(rule.pattern);
          } catch (e) {
            continue;
          }
          this._floatRules.push({
            field: rule.field === "process" ? "process" : "title",
            regex,
          });
        }
      }
    } catch (e) {
      /* malformed JSON from dconf: behave as no rules */
    }
    return this._floatRules;
  }

  _processNameOf(metaWindow) {
    if (metaWindow.forgeProcessName !== undefined) return metaWindow.forgeProcessName;
    let name = "";
    try {
      const pid = metaWindow.get_pid();
      if (pid > 0) {
        const [ok, contents] = GLib.file_get_contents(`/proc/${pid}/comm`);
        if (ok && contents) name = new TextDecoder().decode(contents).trim();
      }
    } catch (e) {
      /* /proc entry may vanish */
    }
    metaWindow.forgeProcessName = name;
    return name;
  }

  _matchesFloatRule(metaWindow) {
    const rules = this._parseFloatRules();
    if (rules.length === 0) return false;
    const title = metaWindow.get_title() || "";
    return rules.some(({ field, regex }) => {
      if (field === "title") return regex.test(title);
      return regex.test(this._processNameOf(metaWindow));
    });
  }

  isFloatingExempt(metaWindow) {
    if (!metaWindow) return true;
    let windowTitle = metaWindow.get_title();
    let windowType = metaWindow.get_window_type();

    if (this._matchesFloatRule(metaWindow)) return true;

    let floatByType =
      windowType === Meta.WindowType.DIALOG ||
      windowType === Meta.WindowType.MODAL_DIALOG ||
      metaWindow.get_transient_for() !== null ||
      metaWindow.get_wm_class() === null ||
      windowTitle === null ||
      windowTitle === "" ||
      windowTitle.length === 0 ||
      !metaWindow.allows_resize();

    const knownFloats = this.windowProps.overrides.filter((wprop) => wprop.mode === "float");

    let floatOverride =
      knownFloats.filter((kf) => {
        let matchTitle = false;
        let matchClass = false;
        let matchId = false;

        if (kf.wmTitle) {
          if (kf.wmTitle === " ") {
            matchTitle = kf.wmTitle === windowTitle;
          } else {
            let titles = kf.wmTitle.split(",");
            matchTitle =
              titles.filter((t) => {
                if (windowTitle) {
                  if (t.startsWith("!")) {
                    return !windowTitle.includes(t.slice(1));
                  } else {
                    return windowTitle.includes(t);
                  }
                }
                return false;
              }).length > 0;
          }
        }
        if (kf.wmClass) {
          matchClass = kf.wmClass.includes(metaWindow.get_wm_class());
        }
        if (kf.wmId) {
          matchId = kf.wmId === metaWindow.get_id();
        }

        return (!kf.wmId || matchId) && (!kf.wmTitle || matchTitle) && matchClass;
      }).length > 0;

    return floatByType || floatOverride;
  }

  _getDragDropCenterPreviewStyle() {
    const centerLayout = this.ext.settings.get_string("dnd-center-layout");
    return `window-tilepreview-${centerLayout}`;
  }

  get currentMonWsNode() {
    const monWs = this.currentMonWs;
    if (monWs) {
      return this.tree.findNode(monWs);
    }
    return null;
  }

  get currentWsNode() {
    const ws = this.currentWs;
    if (ws) {
      return this.tree.findNode(ws);
    }
    return null;
  }

  get currentMonWs() {
    const wsMgr = global.display.get_workspace_manager();
    return this.monWsKey(global.display.get_current_monitor(), wsMgr.get_active_workspace_index());
  }

  /**
   * Tree node value of a monitor on a workspace.
   *
   * With "workspaces only on primary", Mutter keeps the windows of the other
   * monitors on all workspaces. They get a single layout, stored under the
   * first workspace, instead of one per workspace: those layouts overlapped
   * on the same screen and a window joined whichever was active when it
   * opened, moved or changed monitor.
   */
  monWsKey(monitorIndex, wsIndex) {
    if (
      Meta.prefs_get_workspaces_only_on_primary() &&
      monitorIndex !== global.display.get_primary_monitor()
    )
      wsIndex = 0;
    return `mo${monitorIndex}ws${wsIndex}`;
  }

  /**
   * The monitor nodes on screen while the given workspace is active.
   */
  monitorNodesShownOn(wsIndex) {
    const monitorNodes = [];
    for (let mi = 0; mi < global.display.get_n_monitors(); mi++) {
      const monitorNode = this.tree.findNode(this.monWsKey(mi, wsIndex));
      if (monitorNode) monitorNodes.push(monitorNode);
    }
    return monitorNodes;
  }

  get currentWs() {
    const display = global.display;
    const wsMgr = display.get_workspace_manager();
    return `ws${wsMgr.get_active_workspace_index()}`;
  }

  get currentMon() {
    const display = global.display;
    return `mo${display.get_current_monitor()}`;
  }

  /**
   * Reload window overrides from the configuration file
   * This is called when the preferences page modifies the overrides
   */
  reloadWindowOverrides() {
    // Get fresh data from the ConfigManager
    const freshProps = this.ext.configMgr.windowProps;
    if (freshProps) {
      // Per-window rules on file all belong to this session: the previous
      // sessions' ones are purged at startup (purgeWindowIdOverrides). Dropping
      // them here tiled back the windows floated with the float toggle.
      this.windowProps = freshProps;
      Logger.info(`Reloaded ${this.windowProps.overrides.length} window overrides from file`);
    }
  }

  /**
   * Window ids only hold for a session. The per-window rules saved by the
   * float toggle in a previous one could match an unrelated window, and kept
   * the other windows of their class from floating.
   */
  purgeWindowIdOverrides() {
    const props = this.ext.configMgr.windowProps;
    if (!props?.overrides?.some((override) => override.wmId)) return;
    props.overrides = props.overrides.filter((override) => !override.wmId);
    this.ext.configMgr.windowProps = props;
  }

  floatAllWindows() {
    this.tree.getNodeByType(NODE_TYPES.WINDOW).forEach((w) => {
      if (w.isFloat()) {
        w.prevFloat = true;
      }
      w.mode = WINDOW_MODES.FLOAT;
    });
  }

  unfloatAllWindows() {
    this.tree.getNodeByType(NODE_TYPES.WINDOW).forEach((w) => {
      if (!w.prevFloat) {
        w.mode = WINDOW_MODES.TILE;
      } else {
        // Reset the float marker
        w.prevFloat = false;
      }
    });
  }
}
