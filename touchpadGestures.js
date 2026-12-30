import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const TOUCHPAD_SCHEMA = 'org.gnome.desktop.peripherals.touchpad';

const ORIENTATION_THRESHOLD = 12;
const FIRST_STEP_THRESHOLD = 38;
const FLICK_END_MIN_THRESHOLD = 22;
const REPEAT_STEP_THRESHOLD = 95;
const WORKSPACE_FINGER_COUNT = 4;
const TAB_FINGER_COUNT = 3;

const GestureState = {
    NONE: 0,
    PENDING: 1,
    HANDLING: 2,
    IGNORED: 3,
};

/**
 * Manages touchpad multi-finger horizontal swipes via stage capture:
 * - Restricts horizontal workspace switching to 4+ fingers before SwipeTracker handles it.
 * - Uses 3-finger horizontal swipes to switch between tabs (Ctrl+Page_Down / Ctrl+Page_Up).
 */
export class TouchpadGesturesManager {
    constructor() {
        this._touchpadSettings = null;
        this._virtualKeyboard = null;
        this._capturedEventId = 0;
        this._pendingIdleIds = new Set();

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

        const seat = global.stage.context.get_backend().get_default_seat();
        this._virtualKeyboard = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);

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

    _resetState() {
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

    _handleCapturedEvent(event) {
        if (event.type() !== Clutter.EventType.TOUCHPAD_SWIPE)
            return Clutter.EVENT_PROPAGATE;

        const fingerCount = event.get_touchpad_gesture_finger_count();
        const phase = event.get_gesture_phase();

        // TouchpadSwipeGesture connects with .bind(this) before extensions load,
        // so gating .enabled in captured-event is the reliable way to block 3-finger workspace swipes.
        this._syncWorkspaceSwipeEnabled(fingerCount >= WORKSPACE_FINGER_COUNT);

        if (phase === Clutter.TouchpadGesturePhase.BEGIN)
            this._resetState();

        if (fingerCount !== TAB_FINGER_COUNT) {
            if (phase === Clutter.TouchpadGesturePhase.END ||
                phase === Clutter.TouchpadGesturePhase.CANCEL)
                this._resetState();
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
            const shouldFlick =
                wasHandling &&
                phase === Clutter.TouchpadGesturePhase.END &&
                !this._hasStepped &&
                Math.abs(endDelta) >= FLICK_END_MIN_THRESHOLD;

            if (shouldFlick) {
                const timeUs = event.get_time_us?.() || GLib.get_monotonic_time();
                this._queueTabSwitch(endDelta > 0, timeUs);
            }

            this._resetState();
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
        const threshold = this._hasStepped ? REPEAT_STEP_THRESHOLD : FIRST_STEP_THRESHOLD;

        if (Math.abs(orientedDelta) >= threshold) {
            const timeUs = event.get_time_us?.() || GLib.get_monotonic_time();
            this._queueTabSwitch(orientedDelta > 0, timeUs);
            this._swipeDelta = 0;
            this._hasStepped = true;
        }

        return Clutter.EVENT_STOP;
    }

    _queueTabSwitch(nextTab, eventTimeUs) {
        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._pendingIdleIds.delete(id);
            if (!this._virtualKeyboard)
                return GLib.SOURCE_REMOVE;

            const ts = eventTimeUs || GLib.get_monotonic_time();
            const keyval = nextTab ? Clutter.KEY_Page_Down : Clutter.KEY_Page_Up;

            this._virtualKeyboard.notify_keyval(ts, Clutter.KEY_Control_L, Clutter.KeyState.PRESSED);
            this._virtualKeyboard.notify_keyval(ts + 1, keyval, Clutter.KeyState.PRESSED);
            this._virtualKeyboard.notify_keyval(ts + 2, keyval, Clutter.KeyState.RELEASED);
            this._virtualKeyboard.notify_keyval(ts + 3, Clutter.KEY_Control_L, Clutter.KeyState.RELEASED);
            return GLib.SOURCE_REMOVE;
        });
        this._pendingIdleIds.add(id);
    }

    disable() {
        this._resetState();
        this._syncWorkspaceSwipeEnabled(true);

        for (const id of this._pendingIdleIds)
            GLib.Source.remove(id);
        this._pendingIdleIds.clear();

        if (this._capturedEventId) {
            global.stage.disconnect(this._capturedEventId);
            this._capturedEventId = 0;
        }

        if (this._virtualKeyboard) {
            this._virtualKeyboard.run_dispose();
            this._virtualKeyboard = null;
        }

        if (this._touchpadSettings) {
            this._touchpadSettings.run_dispose();
            this._touchpadSettings = null;
        }
    }
}
