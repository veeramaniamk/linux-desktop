import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import {AppMenu} from 'resource:///org/gnome/shell/ui/appMenu.js';
import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {collectMountableLocations, DiskBarButton} from './topDisks.js';

const APP_ICON_SIZE = 18;
const ACTIVE_PILL_WIDTH = 16;
const ACTIVE_PILL_HEIGHT = 3;
const ACTIVE_PILL_BOTTOM_OFFSET = 2;
const ACTIVE_PILL_STRETCH_PX = 8;

const ACTIVE_BACKDROP_WIDTH = 28;
const ACTIVE_BACKDROP_HEIGHT = 26;

const ACTIVE_SLIDE_MS = 220;
const ACTIVE_FADE_MS = 160;
const HOVER_SCALE = 1.18;
const HOVER_TRANSLATE_Y = -1.5;
const HOVER_IN_MS = 150;
const HOVER_OUT_MS = 160;
const LAUNCH_PULSE_SCALE = 1.14;
const LAUNCH_PULSE_MS = 180;
const TOOLTIP_DELAY_MS = 140;
const TOOLTIP_FADE_MS = 110;

function lerp(a, b, t) {
    return a + (b - a) * t;
}

function getAppOpenWindowCount(app) {
    const windows = app.get_windows?.() ?? [];
    let count = 0;
    for (const win of windows) {
        if (!win.skip_taskbar)
            count += 1;
    }
    return count;
}

function getAppMinSeq(app) {
    const windows = app.get_windows?.() ?? [];
    let minSeq = Infinity;
    for (const win of windows) {
        if (win.skip_taskbar)
            continue;
        const seq = win.get_stable_sequence?.() ?? Infinity;
        if (seq < minSeq)
            minSeq = seq;
    }
    return minSeq;
}

/**
 * Collect ordered app entries for the top banner: pinned favorites first,
 * followed by any running unpinned apps sorted by window sequence.
 *
 * @param {Shell.App[]} favoriteApps
 * @param {Shell.App[]} runningApps
 * @returns {{pinnedItems: Array<{app: Shell.App, pinned: boolean, running: boolean}>, runningItems: Array<{app: Shell.App, pinned: boolean, running: boolean}>}}
 */
export function collectTopBarApps(favoriteApps, runningApps) {
    const pinnedIds = new Set();
    const pinnedItems = [];

    for (const app of favoriteApps) {
        if (!app)
            continue;
        const id = app.get_id();
        if (pinnedIds.has(id))
            continue;
        pinnedIds.add(id);
        pinnedItems.push({
            app,
            pinned: true,
            running: app.state !== Shell.AppState.STOPPED,
        });
    }

    const unpinnedRunning = [];
    const seenRunning = new Set(pinnedIds);
    for (const app of runningApps) {
        if (!app || app.state === Shell.AppState.STOPPED)
            continue;
        const id = app.get_id();
        if (seenRunning.has(id))
            continue;
        seenRunning.add(id);
        unpinnedRunning.push(app);
    }

    unpinnedRunning.sort((a, b) => {
        const seqDiff = getAppMinSeq(a) - getAppMinSeq(b);
        if (seqDiff !== 0)
            return seqDiff;
        return a.get_id().localeCompare(b.get_id());
    });

    const runningItems = unpinnedRunning.map(app => ({
        app,
        pinned: false,
        running: true,
    }));

    return {pinnedItems, runningItems};
}

const AppBarButton = GObject.registerClass(
class AppBarButton extends St.Widget {
    _init(app, {pinned, onHoverChanged, onActivateAttempt}) {
        super._init({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'top-app-button',
            reactive: true,
            can_focus: true,
            track_hover: true,
            y_expand: true,
            accessible_name: app.get_name() ?? '',
            accessible_role: Atk.Role.PUSH_BUTTON,
        });

        this._app = app;
        this._pinned = pinned;
        this._onHoverChanged = onHoverChanged;
        this._onActivateAttempt = onActivateAttempt;
        this._menu = null;
        this._menuOpenChangedId = 0;
        this._running = false;
        this._active = false;
        this._swipeHighlighted = false;

        this._iconTexture = app.create_icon_texture(APP_ICON_SIZE);
        this._iconHolder = new St.Bin({
            child: this._iconTexture,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'top-app-icon-holder',
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
        });
        this.add_child(this._iconHolder);

        this._runningDot = new St.Widget({
            style_class: 'top-app-running-dot',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.END,
            opacity: 0,
        });
        this.add_child(this._runningDot);

        const primaryClick = new Clutter.ClickGesture({
            required_button: Clutter.BUTTON_PRIMARY,
        });
        primaryClick.connect('recognize', () => this._activateApp(Clutter.get_current_event_time()));
        this.add_action(primaryClick);

        const middleClick = new Clutter.ClickGesture({
            required_button: Clutter.BUTTON_MIDDLE,
        });
        middleClick.connect('recognize', () => this._openNewWindow());
        this.add_action(middleClick);

        const rightClick = new Clutter.ClickGesture({
            required_button: Clutter.BUTTON_SECONDARY,
            recognize_on_press: true,
        });
        rightClick.connect('recognize', () => this.popupMenu());
        this.add_action(rightClick);

        this._hoverId = this.connect('notify::hover', () => this._onHoverNotify());
        this._windowsChangedId = this._app.connect?.('windows-changed', () => {
            this.setRunningState(this._app.state !== Shell.AppState.STOPPED, this._active, true);
        }) ?? 0;
        this._keyId = this.connect('key-release-event', (_actor, event) => {
            const sym = event.get_key_symbol();
            if (sym === Clutter.KEY_Return || sym === Clutter.KEY_space) {
                this._activateApp(event.get_time());
                return Clutter.EVENT_STOP;
            }
            if (sym === Clutter.KEY_Menu) {
                this.popupMenu();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this.connect('destroy', () => this._onDestroy());
        this.setRunningState(app.state !== Shell.AppState.STOPPED, false, false);
    }

    get app() {
        return this._app;
    }

    get isPinned() {
        return this._pinned;
    }

    get tooltipText() {
        return this._app.get_name?.() ?? '';
    }

    setRunningState(running, active, animate = true) {
        this._running = running;
        this._active = active;

        const multiWindow = running && getAppOpenWindowCount(this._app) > 1;
        if (active)
            this.add_style_class_name('active');
        else
            this.remove_style_class_name('active');

        if (running)
            this.add_style_class_name('running');
        else
            this.remove_style_class_name('running');

        if (multiWindow)
            this._runningDot.add_style_class_name('multi-window');
        else
            this._runningDot.remove_style_class_name('multi-window');

        // Hide static running dot under the focused app because _activePill covers it cleanly
        const dotOpacity = running && !active ? 225 : 0;
        if (animate) {
            this._runningDot.remove_all_transitions();
            this._runningDot.ease({
                opacity: dotOpacity,
                duration: 140,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        } else {
            this._runningDot.opacity = dotOpacity;
        }
    }

    setSwipeEmphasis(amount) {
        const clamped = Math.max(0, Math.min(1, amount));
        this._swipeHighlighted = clamped > 0.01;

        if (this.hover)
            return;

        const targetScale = 1.0 + (LAUNCH_PULSE_SCALE - 1.0) * clamped;
        this._iconHolder.remove_all_transitions();
        this._iconHolder.scale_x = targetScale;
        this._iconHolder.scale_y = targetScale;
        this._iconHolder.translation_y = -0.8 * clamped;
    }

    resetSwipeEmphasis(animate = true) {
        if (!this._swipeHighlighted)
            return;
        this._swipeHighlighted = false;

        if (this.hover)
            return;

        if (animate) {
            this._iconHolder.remove_all_transitions();
            this._iconHolder.ease({
                scale_x: 1.0,
                scale_y: 1.0,
                translation_y: 0,
                duration: HOVER_OUT_MS,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        } else {
            this._iconHolder.scale_x = 1.0;
            this._iconHolder.scale_y = 1.0;
            this._iconHolder.translation_y = 0;
        }
    }

    pulseFocus() {
        if (this.hover)
            return;

        this._iconHolder.remove_all_transitions();
        this._iconHolder.scale_x = LAUNCH_PULSE_SCALE;
        this._iconHolder.scale_y = LAUNCH_PULSE_SCALE;
        this._iconHolder.translation_y = -1;
        this._iconHolder.ease({
            scale_x: 1.0,
            scale_y: 1.0,
            translation_y: 0,
            duration: LAUNCH_PULSE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    animateLaunch() {
        this._iconHolder.remove_all_transitions();
        this._iconHolder.scale_x = 0.88;
        this._iconHolder.scale_y = 0.88;
        this._iconHolder.ease({
            scale_x: this.hover ? HOVER_SCALE : 1.0,
            scale_y: this.hover ? HOVER_SCALE : 1.0,
            translation_y: this.hover ? HOVER_TRANSLATE_Y : 0,
            duration: 200,
            mode: Clutter.AnimationMode.EASE_OUT_BACK,
        });
    }

    _onHoverNotify() {
        const hovered = this.hover;
        this._iconHolder.remove_all_transitions();

        if (hovered) {
            this._iconHolder.ease({
                scale_x: HOVER_SCALE,
                scale_y: HOVER_SCALE,
                translation_y: HOVER_TRANSLATE_Y,
                duration: HOVER_IN_MS,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
            });
        } else {
            this._iconHolder.ease({
                scale_x: 1.0,
                scale_y: 1.0,
                translation_y: 0,
                duration: HOVER_OUT_MS,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }

        this._onHoverChanged?.(this, hovered);
    }

    _activateApp(timestamp) {
        this._onActivateAttempt?.();

        if (this._app.state === Shell.AppState.STOPPED) {
            this.animateLaunch();
            this._app.activate();
            return;
        }

        const activeWs = global.workspace_manager.get_active_workspace();
        const wsWindows = (this._app.get_windows?.() ?? []).filter(
            w => !w.skip_taskbar && w.located_on_workspace?.(activeWs)
        );
        const focusedWin = global.display.focus_window;
        const tracker = Shell.WindowTracker.get_default();
        const focusedApp = focusedWin ? tracker.get_window_app(focusedWin) : null;

        if (focusedApp === this._app && wsWindows.length === 1) {
            const win = wsWindows[0];
            if (win.minimized)
                Main.activateWindow(win, timestamp || global.get_current_time());
            else
                win.minimize?.();
            return;
        }

        if (focusedApp === this._app && wsWindows.length > 1) {
            const idx = wsWindows.indexOf(focusedWin);
            const nextWin = wsWindows[(idx + 1) % wsWindows.length];
            Main.activateWindow(nextWin, timestamp || global.get_current_time());
            return;
        }

        this.animateLaunch();
        if (wsWindows.length > 0)
            Main.activateWindow(wsWindows[0], timestamp || global.get_current_time());
        else
            this._app.activate();
    }

    _openNewWindow() {
        this._onActivateAttempt?.();
        if (this._app.can_open_new_window?.()) {
            this.animateLaunch();
            this._app.open_new_window(-1);
        }
    }

    popupMenu() {
        this._onActivateAttempt?.();

        if (!this._menu) {
            this._menu = new AppMenu(this, St.Side.TOP, {
                favoritesSection: true,
                showSingleWindows: true,
            });
            this._menuOpenChangedId = this._menu.connect('open-state-changed', (_menu, isOpen) => {
                if (isOpen)
                    this.add_style_pseudo_class('checked');
                else
                    this.remove_style_pseudo_class('checked');
            });
            Main.uiGroup.add_child(this._menu.actor);
            Main.panel.menuManager?.addMenu(this._menu);
        }

        this._menu.setApp(this._app);
        this._menu.open(BoxPointer.PopupAnimation.FULL);
    }

    _onDestroy() {
        if (this._hoverId) {
            this.disconnect(this._hoverId);
            this._hoverId = 0;
        }
        if (this._windowsChangedId) {
            this._app.disconnect?.(this._windowsChangedId);
            this._windowsChangedId = 0;
        }
        if (this._keyId) {
            this.disconnect(this._keyId);
            this._keyId = 0;
        }
        this._iconHolder.remove_all_transitions();
        this._runningDot.remove_all_transitions();

        if (this._menu) {
            if (this._menuOpenChangedId) {
                this._menu.disconnect(this._menuOpenChangedId);
                this._menuOpenChangedId = 0;
            }
            Main.panel.menuManager?.removeMenu(this._menu);
            this._menu.close();
            this._menu.destroy();
            this._menu = null;
        }
    }
});

/**
 * Top banner app & disk bar placed directly to the right of the desktop indicator.
 * Shows pinned apps, open unpinned apps, and unmounted/mounted disks with animated
 * theme-colored active/opened indicators and smooth hover/swipe feedback.
 */
export const TopAppsBar = GObject.registerClass(
class TopAppsBar extends PanelMenu.Button {
    _init() {
        super._init(0.0, 'Pinned Apps', true);

        this.add_style_class_name('top-apps-indicator');
        this.reactive = false;
        this.can_focus = false;
        this.track_hover = false;

        this._buttonsByAppId = new Map();
        this._diskButtons = [];
        this._appsSeparator = null;
        this._disksSeparator = null;
        this._swiping = false;
        this._pillAnimating = false;
        this._lastFocusedAppId = null;
        this._pendingSyncAnimate = false;
        this._pendingPulse = false;
        this._hasPendingSync = false;

        this._tooltipTimeoutId = 0;
        this._hoveredButton = null;
        this._tooltipVisible = false;

        this._rootStack = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
        });
        this.add_child(this._rootStack);

        this._highlightLayer = new St.Widget({
            x_expand: true,
            y_expand: true,
            reactive: false,
        });
        this._rootStack.add_child(this._highlightLayer);

        this._activeBackdrop = new St.Widget({
            style_class: 'top-app-active-backdrop',
            width: ACTIVE_BACKDROP_WIDTH,
            height: ACTIVE_BACKDROP_HEIGHT,
            opacity: 0,
            reactive: false,
        });
        this._highlightLayer.add_child(this._activeBackdrop);

        this._iconsBox = new St.BoxLayout({
            style_class: 'top-apps-row',
            y_expand: true,
        });
        this._rootStack.add_child(this._iconsBox);

        this._indicatorLayer = new St.Widget({
            x_expand: true,
            y_expand: true,
            reactive: false,
        });
        this._rootStack.add_child(this._indicatorLayer);

        this._activePill = new St.Widget({
            style_class: 'top-app-active-indicator',
            width: 4,
            height: ACTIVE_PILL_HEIGHT,
            opacity: 0,
            reactive: false,
        });
        this._indicatorLayer.add_child(this._activePill);

        this._tooltip = new St.Label({
            style_class: 'top-app-tooltip',
            visible: false,
            opacity: 0,
            reactive: false,
        });
        Main.uiGroup.add_child(this._tooltip);

        this._highlightLayerAllocId = this._highlightLayer.connect('notify::allocation', () => {
            this._updateIndicatorVerticalPos();
        });

        this._indicatorLayerAllocId = this._indicatorLayer.connect('notify::allocation', () => {
            this._updateIndicatorVerticalPos();
            if (this._hasPendingSync && !this._swiping) {
                this._hasPendingSync = false;
                this._syncActiveIndicator(this._pendingSyncAnimate, this._pendingPulse);
            }
        });

        this._iconsAllocId = this._iconsBox.connect('notify::allocation', () => {
            if (this._swiping)
                return;

            if (this._hasPendingSync) {
                this._hasPendingSync = false;
                this._syncActiveIndicator(this._pendingSyncAnimate, this._pendingPulse);
                return;
            }

            if (!this._pillAnimating)
                this._syncActiveIndicator(false, false);
        });

        this._appFavorites = AppFavorites.getAppFavorites();
        this._appSystem = Shell.AppSystem.get_default();
        this._tracker = Shell.WindowTracker.get_default();
        this._volumeMonitor = Gio.VolumeMonitor.get();

        this._favChangedId = this._appFavorites.connect('changed', () => this._rebuildAll());
        this._installedChangedId = this._appSystem.connect('installed-changed', () => this._rebuildAll());
        this._appStateChangedId = this._appSystem.connect('app-state-changed', (_sys, app) => {
            this._onAppStateChanged(app);
        });
        this._focusAppId = this._tracker.connect('notify::focus-app', () => {
            if (!this._swiping)
                this._syncActiveIndicator(true, true);
        });
        this._overviewShowId = Main.overview.connect('showing', () => {
            this._hideTooltip(true);
            this._syncActiveIndicator(true, false);
        });
        this._overviewHideId = Main.overview.connect('hiding', () => {
            this._syncActiveIndicator(true, false);
        });

        this._volumeSignalIds = [
            this._volumeMonitor.connect('volume-added', () => this._rebuildAll()),
            this._volumeMonitor.connect('volume-removed', () => this._rebuildAll()),
            this._volumeMonitor.connect('volume-changed', () => this._rebuildAll()),
            this._volumeMonitor.connect('mount-added', () => this._rebuildAll()),
            this._volumeMonitor.connect('mount-removed', () => this._rebuildAll()),
        ];

        this.connect('destroy', () => this._onDestroy());
        this._rebuildAll();
    }

    _updateIndicatorVerticalPos() {
        const h = this._indicatorLayer.height || this._highlightLayer.height;
        if (h > 0) {
            this._activePill.y = Math.max(0, Math.round(h - ACTIVE_PILL_HEIGHT - ACTIVE_PILL_BOTTOM_OFFSET));
            this._activeBackdrop.y = Math.max(0, Math.round((h - ACTIVE_BACKDROP_HEIGHT) / 2));
        }
    }

    _getFocusedApp() {
        if (Main.overview.visible)
            return null;

        if (this._tracker.focus_app)
            return this._tracker.focus_app;

        const win = global.display.focus_window;
        return win ? this._tracker.get_window_app(win) : null;
    }

    _getButtonSlotBox(button) {
        const box = button.get_allocation_box();
        const width = box.x2 - box.x1;
        if (width <= 0)
            return null;
        return {x: box.x1, width};
    }

    _getCenteredX(slot, targetWidth) {
        return Math.round(slot.x + (slot.width - targetWidth) / 2);
    }

    _clearRowItems() {
        for (const button of this._buttonsByAppId.values())
            button.destroy();
        this._buttonsByAppId.clear();

        for (const diskBtn of this._diskButtons)
            diskBtn.destroy();
        this._diskButtons.length = 0;

        if (this._appsSeparator) {
            this._appsSeparator.destroy();
            this._appsSeparator = null;
        }
        if (this._disksSeparator) {
            this._disksSeparator.destroy();
            this._disksSeparator = null;
        }
    }

    _rebuildAll() {
        this._hideTooltip(true);
        this._clearRowItems();

        const {pinnedItems, runningItems} = collectTopBarApps(
            this._appFavorites.getFavorites(),
            this._appSystem.get_running()
        );
        const diskItems = collectMountableLocations(this._volumeMonitor);

        const focusedApp = this._getFocusedApp();

        for (const item of pinnedItems) {
            const btn = this._createAppButton(item, focusedApp);
            this._iconsBox.add_child(btn);
            this._buttonsByAppId.set(item.app.get_id(), btn);
        }

        if (runningItems.length > 0 && pinnedItems.length > 0) {
            this._appsSeparator = new St.Widget({
                style_class: 'top-apps-separator',
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._iconsBox.add_child(this._appsSeparator);
        }

        for (const item of runningItems) {
            const btn = this._createAppButton(item, focusedApp);
            this._iconsBox.add_child(btn);
            this._buttonsByAppId.set(item.app.get_id(), btn);
        }

        const hasApps = pinnedItems.length > 0 || runningItems.length > 0;
        if (diskItems.length > 0 && hasApps) {
            this._disksSeparator = new St.Widget({
                style_class: 'top-apps-separator',
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._iconsBox.add_child(this._disksSeparator);
        }

        for (const diskItem of diskItems) {
            const diskBtn = new DiskBarButton(diskItem, {
                onHoverChanged: (actor, hovered) => this._handleButtonHover(actor, hovered),
                onActivateAttempt: () => this._hideTooltip(true),
            });
            this._iconsBox.add_child(diskBtn);
            this._diskButtons.push(diskBtn);
        }

        this._syncActiveIndicator(false, false);
    }

    _createAppButton(item, focusedApp) {
        const btn = new AppBarButton(item.app, {
            pinned: item.pinned,
            onHoverChanged: (actor, hovered) => this._handleButtonHover(actor, hovered),
            onActivateAttempt: () => this._hideTooltip(true),
        });
        btn.setRunningState(item.running, item.app === focusedApp, false);
        return btn;
    }

    _onAppStateChanged(app) {
        if (!app)
            return;

        const id = app.get_id();
        const isFavorite = this._appFavorites.isFavorite(id);
        const existingBtn = this._buttonsByAppId.get(id);
        const isRunning = app.state !== Shell.AppState.STOPPED;

        if (!isFavorite && ((isRunning && !existingBtn) || (!isRunning && existingBtn))) {
            this._rebuildAll();
            return;
        }

        if (existingBtn) {
            const isActive = app === this._getFocusedApp();
            existingBtn.setRunningState(isRunning, isActive, true);
            this._syncActiveIndicator(true, false);
        }
    }

    _hideIndicators(animate) {
        this._activePill.remove_all_transitions();
        this._activeBackdrop.remove_all_transitions();

        if (!animate) {
            this._pillAnimating = false;
            this._activePill.opacity = 0;
            this._activePill.width = 4;
            this._activeBackdrop.opacity = 0;
            return;
        }

        this._pillAnimating = true;
        this._activeBackdrop.ease({
            opacity: 0,
            duration: ACTIVE_FADE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        this._activePill.ease({
            opacity: 0,
            width: 4,
            duration: ACTIVE_FADE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onStopped: () => {
                this._pillAnimating = false;
            },
        });
    }

    _syncActiveIndicator(animate, pulseNewFocus) {
        if (this._swiping)
            return;

        const focusedApp = this._getFocusedApp();
        const focusedId = focusedApp ? focusedApp.get_id() : null;

        for (const [id, btn] of this._buttonsByAppId) {
            const running = btn.app.state !== Shell.AppState.STOPPED;
            btn.setRunningState(running, id === focusedId, animate);
        }

        const targetBtn = focusedId ? this._buttonsByAppId.get(focusedId) : null;
        if (!targetBtn) {
            this._lastFocusedAppId = null;
            this._hasPendingSync = false;
            this._hideIndicators(animate);
            return;
        }

        const slot = this._getButtonSlotBox(targetBtn);
        if (!slot) {
            this._hasPendingSync = true;
            this._pendingSyncAnimate = animate;
            this._pendingPulse = pulseNewFocus;
            return;
        }

        this._hasPendingSync = false;
        this._updateIndicatorVerticalPos();

        const targetPillX = this._getCenteredX(slot, ACTIVE_PILL_WIDTH);
        const backdropW = Math.round(slot.width);
        const targetBackdropX = Math.round(slot.x);

        const focusChanged = focusedId !== this._lastFocusedAppId;
        const wasHidden = this._activePill.opacity < 10;
        this._lastFocusedAppId = focusedId;

        if (pulseNewFocus && focusChanged)
            targetBtn.pulseFocus();

        this._activePill.remove_all_transitions();
        this._activeBackdrop.remove_all_transitions();

        if (!animate) {
            this._pillAnimating = false;
            this._activePill.x = targetPillX;
            this._activePill.width = ACTIVE_PILL_WIDTH;
            this._activePill.opacity = 255;

            this._activeBackdrop.x = targetBackdropX;
            this._activeBackdrop.width = backdropW;
            this._activeBackdrop.opacity = 255;
            return;
        }

        this._pillAnimating = true;
        if (wasHidden) {
            this._activePill.x = targetPillX + Math.round((ACTIVE_PILL_WIDTH - 4) / 2);
            this._activePill.width = 4;
            this._activePill.opacity = 0;

            this._activeBackdrop.x = targetBackdropX;
            this._activeBackdrop.width = backdropW;
            this._activeBackdrop.opacity = 0;
            this._activeBackdrop.ease({
                opacity: 255,
                duration: ACTIVE_FADE_MS,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
            this._activePill.ease({
                x: targetPillX,
                width: ACTIVE_PILL_WIDTH,
                opacity: 255,
                duration: ACTIVE_FADE_MS,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                onStopped: () => {
                    this._pillAnimating = false;
                },
            });
            return;
        }

        this._activeBackdrop.ease({
            x: targetBackdropX,
            width: backdropW,
            opacity: 255,
            duration: ACTIVE_SLIDE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        this._activePill.ease({
            x: targetPillX,
            width: ACTIVE_PILL_WIDTH,
            opacity: 255,
            duration: ACTIVE_SLIDE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onStopped: () => {
                this._pillAnimating = false;
            },
        });
    }

    _resolveButtonForEntry(entry) {
        if (!entry)
            return null;
        const app = entry.app ?? this._tracker.get_window_app(entry.focusWin);
        return app ? this._buttonsByAppId.get(app.get_id()) ?? null : null;
    }

    /**
     * Live-tracks the 3-finger horizontal app switch progress across top bar app buttons.
     *
     * @param {Array<{app: ?Shell.App, focusWin: Meta.Window}>} entries
     * @param {number} progress
     */
    syncSwipeProgress(entries, progress) {
        if (!entries || entries.length === 0)
            return;

        this._swiping = true;
        this._hideTooltip(true);

        const maxIdx = entries.length - 1;
        const clamped = Math.max(0, Math.min(maxIdx, progress));
        const lowerIdx = Math.floor(clamped);
        const upperIdx = Math.min(maxIdx, lowerIdx + 1);
        const frac = clamped - lowerIdx;

        const btnA = this._resolveButtonForEntry(entries[lowerIdx]);
        const btnB = this._resolveButtonForEntry(entries[upperIdx]);

        const nearestIdx = Math.round(clamped);
        const nearestBtn = this._resolveButtonForEntry(entries[nearestIdx]);
        const nearestId = nearestBtn?.app.get_id() ?? null;
        for (const [id, btn] of this._buttonsByAppId) {
            const running = btn.app.state !== Shell.AppState.STOPPED;
            btn.setRunningState(running, id === nearestId, false);
            if (btn === btnA && btn !== btnB)
                btn.setSwipeEmphasis(1 - frac);
            else if (btn === btnB && btn !== btnA)
                btn.setSwipeEmphasis(frac);
            else if (btn === btnA && btn === btnB)
                btn.setSwipeEmphasis(0.6);
            else
                btn.resetSwipeEmphasis(false);
        }

        const pillWidth = btnA === btnB
            ? Math.round(ACTIVE_PILL_WIDTH + Math.round(ACTIVE_PILL_STRETCH_PX * 0.5) * Math.sin(Math.PI * frac))
            : Math.round(ACTIVE_PILL_WIDTH + ACTIVE_PILL_STRETCH_PX * Math.sin(Math.PI * frac));

        const slotA = btnA ? this._getButtonSlotBox(btnA) : null;
        const slotB = btnB ? this._getButtonSlotBox(btnB) : null;
        const fallbackBtn = nearestBtn ?? btnA ?? btnB;
        const fallbackSlot = fallbackBtn ? this._getButtonSlotBox(fallbackBtn) : null;

        const pillX = slotA && slotB
            ? Math.round(lerp(this._getCenteredX(slotA, pillWidth), this._getCenteredX(slotB, pillWidth), frac))
            : (fallbackSlot ? this._getCenteredX(fallbackSlot, pillWidth) : null);

        const backdropX = slotA && slotB
            ? Math.round(lerp(slotA.x, slotB.x, frac))
            : (fallbackSlot ? Math.round(fallbackSlot.x) : null);
        const backdropW = slotA && slotB
            ? Math.round(lerp(slotA.width, slotB.width, frac))
            : (fallbackSlot ? Math.round(fallbackSlot.width) : ACTIVE_BACKDROP_WIDTH);

        if (pillX !== null) {
            this._updateIndicatorVerticalPos();
            this._activePill.remove_all_transitions();
            this._activePill.x = pillX;
            this._activePill.width = pillWidth;
            this._activePill.opacity = 255;

            this._activeBackdrop.remove_all_transitions();
            this._activeBackdrop.x = backdropX;
            this._activeBackdrop.width = backdropW;
            this._activeBackdrop.opacity = 255;
        }
    }

    /**
     * Animates the active indicator pill & backdrop to settle on `targetIdx` after swipe release.
     *
     * @param {?Array<{app: ?Shell.App, focusWin: Meta.Window}>} entries
     * @param {number} targetIdx
     * @param {number} duration
     */
    animateSwipeEnd(entries, targetIdx, duration) {
        if (!this._swiping)
            return;

        for (const btn of this._buttonsByAppId.values())
            btn.resetSwipeEmphasis(true);

        const targetEntry = entries && targetIdx >= 0 && targetIdx < entries.length
            ? entries[targetIdx]
            : null;
        const targetBtn = this._resolveButtonForEntry(targetEntry);
        const slot = targetBtn ? this._getButtonSlotBox(targetBtn) : null;

        if (targetBtn && slot) {
            const targetId = targetBtn.app.get_id();
            this._lastFocusedAppId = targetId;
            for (const [id, btn] of this._buttonsByAppId) {
                const running = btn.app.state !== Shell.AppState.STOPPED;
                btn.setRunningState(running, id === targetId, true);
            }

            const settleMs = Math.max(ACTIVE_FADE_MS, duration || ACTIVE_SLIDE_MS);
            const targetPillX = this._getCenteredX(slot, ACTIVE_PILL_WIDTH);

            this._updateIndicatorVerticalPos();
            this._activePill.remove_all_transitions();
            this._activeBackdrop.remove_all_transitions();
            this._pillAnimating = true;

            this._activeBackdrop.ease({
                x: Math.round(slot.x),
                width: Math.round(slot.width),
                opacity: 255,
                duration: settleMs,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
            this._activePill.ease({
                x: targetPillX,
                width: ACTIVE_PILL_WIDTH,
                opacity: 255,
                duration: settleMs,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                onStopped: () => {
                    this._pillAnimating = false;
                },
                onComplete: () => {
                    this._swiping = false;
                    this._syncActiveIndicator(false, false);
                },
            });
            return;
        }

        this._swiping = false;
        this._syncActiveIndicator(true, false);
    }

    _clearTooltipTimer() {
        if (this._tooltipTimeoutId) {
            GLib.Source.remove(this._tooltipTimeoutId);
            this._tooltipTimeoutId = 0;
        }
    }

    _handleButtonHover(button, hovered) {
        if (hovered) {
            this._hoveredButton = button;
            this._clearTooltipTimer();

            if (this._tooltipVisible) {
                this._showTooltipForButton(button);
                return;
            }

            this._tooltipTimeoutId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                TOOLTIP_DELAY_MS,
                () => {
                    this._tooltipTimeoutId = 0;
                    if (this._hoveredButton === button && button.hover)
                        this._showTooltipForButton(button);
                    return GLib.SOURCE_REMOVE;
                }
            );
            return;
        }

        if (this._hoveredButton === button) {
            this._hoveredButton = null;
            this._clearTooltipTimer();
            this._hideTooltip(false);
        }
    }

    _showTooltipForButton(button) {
        const title = button.tooltipText;
        if (!title)
            return;

        this._tooltip.text = title;
        this._tooltip.visible = true;

        const [, natWidth] = this._tooltip.get_preferred_width(-1);
        const [bx, by] = button.get_transformed_position();
        const monitor = Main.layoutManager.findMonitorForActor?.(button) ?? Main.layoutManager.primaryMonitor;
        const minX = (monitor?.x ?? 0) + 6;
        const maxX = (monitor?.x ?? 0) + (monitor?.width ?? 1920) - natWidth - 6;

        const targetX = Math.max(minX, Math.min(maxX, Math.round(bx + (button.width - natWidth) / 2)));
        const targetY = Math.round(by + button.height + 6);

        this._tooltip.set_position(targetX, targetY);
        this._tooltip.remove_all_transitions();

        if (!this._tooltipVisible) {
            this._tooltipVisible = true;
            this._tooltip.opacity = 0;
            this._tooltip.translation_y = -4;
            this._tooltip.ease({
                opacity: 255,
                translation_y: 0,
                duration: TOOLTIP_FADE_MS,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        } else {
            this._tooltip.opacity = 255;
            this._tooltip.translation_y = 0;
        }
    }

    _hideTooltip(immediate) {
        this._clearTooltipTimer();
        if (!this._tooltipVisible && !this._tooltip.visible)
            return;

        this._tooltipVisible = false;
        this._tooltip.remove_all_transitions();

        if (immediate) {
            this._tooltip.opacity = 0;
            this._tooltip.visible = false;
            return;
        }

        this._tooltip.ease({
            opacity: 0,
            translation_y: -3,
            duration: 80,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => {
                if (!this._tooltipVisible)
                    this._tooltip.visible = false;
            },
        });
    }

    _onDestroy() {
        this._swiping = false;
        this._pillAnimating = false;
        this._clearTooltipTimer();

        if (this._highlightLayerAllocId) {
            this._highlightLayer.disconnect(this._highlightLayerAllocId);
            this._highlightLayerAllocId = 0;
        }
        if (this._indicatorLayerAllocId) {
            this._indicatorLayer.disconnect(this._indicatorLayerAllocId);
            this._indicatorLayerAllocId = 0;
        }
        if (this._iconsAllocId) {
            this._iconsBox.disconnect(this._iconsAllocId);
            this._iconsAllocId = 0;
        }
        if (this._favChangedId) {
            this._appFavorites.disconnect(this._favChangedId);
            this._favChangedId = 0;
        }
        if (this._installedChangedId) {
            this._appSystem.disconnect(this._installedChangedId);
            this._installedChangedId = 0;
        }
        if (this._appStateChangedId) {
            this._appSystem.disconnect(this._appStateChangedId);
            this._appStateChangedId = 0;
        }
        if (this._focusAppId) {
            this._tracker.disconnect(this._focusAppId);
            this._focusAppId = 0;
        }
        if (this._overviewShowId) {
            Main.overview.disconnect(this._overviewShowId);
            this._overviewShowId = 0;
        }
        if (this._overviewHideId) {
            Main.overview.disconnect(this._overviewHideId);
            this._overviewHideId = 0;
        }
        if (this._volumeSignalIds) {
            for (const id of this._volumeSignalIds)
                this._volumeMonitor.disconnect(id);
            this._volumeSignalIds = null;
        }

        this._activePill.remove_all_transitions();
        this._activeBackdrop.remove_all_transitions();
        this._tooltip.remove_all_transitions();
        this._tooltip.destroy();

        this._clearRowItems();
    }
});
