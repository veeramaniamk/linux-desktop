import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const TOUCHPAD_SCHEMA = 'org.gnome.desktop.peripherals.touchpad';

const ORIENTATION_THRESHOLD = 10;
const TRIGGER_THRESHOLD = 28;
const FLICK_END_THRESHOLD = 18;
const REPEAT_THRESHOLD = 85;
const SWITCH_ANIM_MS = 150;
const SLIDE_WIDTH_RATIO = 0.075;

const WORKSPACE_FINGER_COUNT = 4;
const APP_SWITCH_FINGER_COUNT = 3;

const GestureState = {
    NONE: 0,
    PENDING: 1,
    HANDLING: 2,
    IGNORED: 3,
};

/**
 * Collect switchable windows on the active workspace in stable app order.
 * Prefers one most-recently-active window per distinct app when 2+ apps exist,
 * falling back to all windows when only one app has multiple windows.
 *
 * @returns {Meta.Window[]}
 */
export function getSwitchableWindows() {
    const activeWorkspace = global.workspace_manager.get_active_workspace();
    const rawWindows = global.display.get_tab_list(Meta.TabList.NORMAL_ALL, activeWorkspace);

    const uniqueWindows = [];
    const seenWindows = new Set();
    for (const raw of rawWindows) {
        const win = raw.is_attached_dialog() ? raw.get_transient_for() : raw;
        if (!win || win.skip_taskbar || seenWindows.has(win))
            continue;
        seenWindows.add(win);
        uniqueWindows.push(win);
    }

    if (uniqueWindows.length < 2)
        return uniqueWindows;

    const tracker = Shell.WindowTracker.get_default();
    const byApp = new Map();
    const noAppWindows = [];

    for (const win of uniqueWindows) {
        const app = tracker.get_window_app(win);
        if (!app) {
            noAppWindows.push(win);
            continue;
        }
        // rawWindows is MRU-ordered, so keeping the first per app picks its most recent window,
        // while tracking minSeq gives a stable spatial left-to-right app order.
        const existing = byApp.get(app);
        const seq = win.get_stable_sequence();
        if (!existing) {
            byApp.set(app, {win, minSeq: seq});
        } else if (seq < existing.minSeq) {
            existing.minSeq = seq;
        }
    }

    const appEntries = [...byApp.values()];
    if (appEntries.length + noAppWindows.length >= 2) {
        for (const win of noAppWindows)
            appEntries.push({win, minSeq: win.get_stable_sequence()});
        appEntries.sort((a, b) => a.minSeq - b.minSeq);
        return appEntries.map(entry => entry.win);
    }

    return [...uniqueWindows].sort((a, b) => a.get_stable_sequence() - b.get_stable_sequence());
}

/**
 * Manages touchpad multi-finger horizontal swipes via stage capture:
 * - Restricts horizontal desktop/workspace switching to 4+ fingers.
 * - Uses 3-finger horizontal swipes to switch directly between apps with a fast slide animation.
 */
export class TouchpadGesturesManager {
    constructor() {
        this._touchpadSettings = null;
        this._capturedEventId = 0;

        this._animatedActors = new Map();
        this._clones = new Set();

        this._state = GestureState.NONE;
        this._cumX = 0;
        this._cumY = 0;
        this._swipeDelta = 0;
        this._hasStepped = false;
    }

    enable() {
        const schema = Gio.SettingsSchemaSource.get_default().lookup(TOUCHPAD_SCHEMA, true);
        if (schema)
            this._touchpadSettings = Gio.Settings.new_full(schema, null, null);

        this._capturedEventId = global.stage.connect(
            'captured-event',
            (_stage, event) => this._handleCapturedEvent(event)
        );
    }

    _syncWorkspaceSwipeEnabled(allowWorkspaceSwipe) {
        const wsTracker = Main.wm._workspaceAnimation?._swipeTracker;
        if (wsTracker?._touchpadGesture)
            wsTracker._touchpadGesture.enabled = Boolean(wsTracker.enabled && allowWorkspaceSwipe);

        const overviewWsTracker = Main.overview._overview?.controls?._workspacesDisplay?._swipeTracker;
        if (overviewWsTracker?._touchpadGesture) {
            overviewWsTracker._touchpadGesture.enabled =
                Boolean(overviewWsTracker.enabled && allowWorkspaceSwipe);
        }
    }

    _resetGesture() {
        this._state = GestureState.NONE;
        this._cumX = 0;
        this._cumY = 0;
        this._swipeDelta = 0;
        this._hasStepped = false;
    }

    _getOrientedDelta(rawDelta) {
        const naturalScroll = this._touchpadSettings?.get_boolean('natural-scroll') ?? true;
        return naturalScroll ? -rawDelta : rawDelta;
    }

    _cleanupAnimations() {
        const actors = [...this._animatedActors.entries()];
        this._animatedActors.clear();
        for (const [actor, destroyId] of actors) {
            actor.disconnect(destroyId);
            actor.remove_all_transitions();
            actor.translation_x = 0;
            actor.opacity = 255;
        }

        const clones = [...this._clones];
        this._clones.clear();
        for (const clone of clones) {
            clone.remove_all_transitions();
            clone.destroy();
        }
    }

    _switchApp(step, timestamp) {
        const windows = getSwitchableWindows();
        if (windows.length < 2)
            return;

        const focused = global.display.focus_window;
        const tracker = Shell.WindowTracker.get_default();
        const focusedApp = focused ? tracker.get_window_app(focused) : null;

        let currentIdx = focused ? windows.indexOf(focused) : -1;
        if (currentIdx === -1 && focusedApp) {
            currentIdx = windows.findIndex(w => tracker.get_window_app(w) === focusedApp);
        }
        if (currentIdx === -1)
            currentIdx = 0;

        const targetIdx = (currentIdx + step + windows.length) % windows.length;
        const targetWin = windows[targetIdx];
        const fromWin = windows[currentIdx];

        if (!targetWin || targetWin === fromWin)
            return;

        const fromActor = fromWin?.get_compositor_private() ?? null;
        const wasMinimized = targetWin.minimized;

        Main.activateWindow(targetWin, timestamp || global.get_current_time());

        if (wasMinimized)
            return;

        const toActor = targetWin.get_compositor_private();
        if (!toActor)
            return;

        this._cleanupAnimations();

        const monitor = Main.layoutManager.monitors[targetWin.get_monitor()] ??
            Main.layoutManager.primaryMonitor;
        const slidePx = Math.round((monitor?.width ?? 1920) * SLIDE_WIDTH_RATIO);
        const startX = step > 0 ? slidePx : -slidePx;

        if (fromActor && fromActor !== toActor && fromActor.visible && global.window_group) {
            const clone = new Clutter.Clone({
                source: fromActor,
                x: fromActor.x,
                y: fromActor.y,
            });
            global.window_group.insert_child_below(clone, toActor);
            this._clones.add(clone);

            clone.ease({
                translation_x: -Math.round(startX * 0.6),
                opacity: 0,
                duration: SWITCH_ANIM_MS,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                onStopped: () => {
                    if (this._clones.delete(clone))
                        clone.destroy();
                },
            });
        }

        const destroyId = toActor.connect('destroy', () => {
            this._animatedActors.delete(toActor);
        });
        this._animatedActors.set(toActor, destroyId);

        toActor.translation_x = startX;
        toActor.opacity = 185;
        toActor.ease({
            translation_x: 0,
            opacity: 255,
            duration: SWITCH_ANIM_MS,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onStopped: () => {
                const id = this._animatedActors.get(toActor);
                if (id !== undefined) {
                    toActor.disconnect(id);
                    this._animatedActors.delete(toActor);
                    toActor.translation_x = 0;
                    toActor.opacity = 255;
                }
            },
        });
    }

    _handleCapturedEvent(event) {
        if (event.type() !== Clutter.EventType.TOUCHPAD_SWIPE)
            return Clutter.EVENT_PROPAGATE;

        const fingerCount = event.get_touchpad_gesture_finger_count();
        const phase = event.get_gesture_phase();

        this._syncWorkspaceSwipeEnabled(fingerCount >= WORKSPACE_FINGER_COUNT);

        if (phase === Clutter.TouchpadGesturePhase.BEGIN)
            this._resetGesture();

        if (fingerCount !== APP_SWITCH_FINGER_COUNT) {
            if (phase === Clutter.TouchpadGesturePhase.END ||
                phase === Clutter.TouchpadGesturePhase.CANCEL)
                this._resetGesture();
            return Clutter.EVENT_PROPAGATE;
        }

        if (Main.actionMode !== Shell.ActionMode.NORMAL)
            return Clutter.EVENT_PROPAGATE;

        if (this._state === GestureState.IGNORED)
            return Clutter.EVENT_PROPAGATE;

        if (phase === Clutter.TouchpadGesturePhase.END ||
            phase === Clutter.TouchpadGesturePhase.CANCEL) {
            const wasHandling = this._state === GestureState.HANDLING;
            const endDelta = this._getOrientedDelta(this._swipeDelta);

            if (wasHandling &&
                phase === Clutter.TouchpadGesturePhase.END &&
                !this._hasStepped &&
                Math.abs(endDelta) >= FLICK_END_THRESHOLD)
                this._switchApp(endDelta > 0 ? 1 : -1, event.get_time());

            this._resetGesture();
            return wasHandling ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        }

        const [dx, dy] = event.get_gesture_motion_delta_unaccelerated();

        if (this._state === GestureState.NONE) {
            if (dx === 0 && dy === 0)
                return Clutter.EVENT_PROPAGATE;
            this._state = GestureState.PENDING;
        }

        if (this._state === GestureState.PENDING) {
            this._cumX += dx;
            this._cumY += dy;

            const distance = Math.hypot(this._cumX, this._cumY);
            if (distance < ORIENTATION_THRESHOLD)
                return Clutter.EVENT_PROPAGATE;

            if (Math.abs(this._cumY) >= Math.abs(this._cumX)) {
                this._state = GestureState.IGNORED;
                return Clutter.EVENT_PROPAGATE;
            }

            this._state = GestureState.HANDLING;
            this._swipeDelta = this._cumX;
        } else if (this._state === GestureState.HANDLING) {
            this._swipeDelta += dx;
        }

        const orientedDelta = this._getOrientedDelta(this._swipeDelta);
        const threshold = this._hasStepped ? REPEAT_THRESHOLD : TRIGGER_THRESHOLD;

        if (Math.abs(orientedDelta) >= threshold) {
            this._switchApp(orientedDelta > 0 ? 1 : -1, event.get_time());
            this._swipeDelta = 0;
            this._hasStepped = true;
        }

        return Clutter.EVENT_STOP;
    }

    disable() {
        this._resetGesture();
        this._cleanupAnimations();
        this._syncWorkspaceSwipeEnabled(true);

        if (this._capturedEventId) {
            global.stage.disconnect(this._capturedEventId);
            this._capturedEventId = 0;
        }

        if (this._touchpadSettings) {
            this._touchpadSettings.run_dispose();
            this._touchpadSettings = null;
        }
    }
}
