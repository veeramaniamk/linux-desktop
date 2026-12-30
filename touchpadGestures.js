import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';

import * as AltTab from 'resource:///org/gnome/shell/ui/altTab.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const ORIENTATION_THRESHOLD = 12;
const OPEN_THRESHOLD = 22;
const STEP_THRESHOLD = 65;
const WORKSPACE_FINGER_COUNT = 4;
const APP_SWITCH_FINGER_COUNT = 3;

const GestureState = {
    NONE: 0,
    PENDING: 1,
    HANDLING: 2,
    IGNORED: 3,
};

/**
 * Manages touchpad multi-finger horizontal swipes via stage capture:
 * - Restricts horizontal desktop/workspace switching to 4+ fingers.
 * - Uses 3-finger horizontal swipes to open and scrub GNOME's app/window switcher.
 */
export class TouchpadGesturesManager {
    constructor() {
        this._capturedEventId = 0;
        this._switcher = null;
        this._switcherDestroyId = 0;

        this._state = GestureState.NONE;
        this._cumX = 0;
        this._cumY = 0;
        this._swipeDelta = 0;
    }

    enable() {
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
    }

    _detachSwitcher() {
        const switcher = this._switcher;
        if (!switcher)
            return null;

        if (this._switcherDestroyId) {
            switcher.disconnect(this._switcherDestroyId);
            this._switcherDestroyId = 0;
        }
        this._switcher = null;
        return switcher;
    }

    _openSwitcher(backward) {
        if (this._switcher)
            return true;

        let switcher = new AltTab.AppSwitcherPopup();
        if (!switcher._items || switcher._items.length < 2) {
            switcher.destroy();
            switcher = new AltTab.WindowSwitcherPopup();
        }

        if (!switcher._items || switcher._items.length === 0) {
            switcher.destroy();
            return false;
        }

        const binding = backward ? 'switch-applications-backward' : 'switch-applications';
        if (!switcher.show(backward, binding, 0)) {
            switcher.destroy();
            return false;
        }

        this._switcher = switcher;
        this._switcherDestroyId = switcher.connect('destroy', () => {
            this._switcherDestroyId = 0;
            this._switcher = null;
        });

        switcher._showImmediately();
        switcher._resetNoModsTimeout();
        return true;
    }

    _selectSwitcherItem(switcher, index) {
        if (switcher instanceof AltTab.AppSwitcherPopup)
            switcher._select(index, null, true);
        else
            switcher._select(index);
    }

    _finishSwitcher(timestamp) {
        const switcher = this._detachSwitcher();
        if (!switcher)
            return;

        switcher._finish(timestamp || global.get_current_time());
    }

    _cancelSwitcher() {
        const switcher = this._detachSwitcher();
        if (!switcher)
            return;

        switcher.fadeAndDestroy();
    }

    _handleCapturedEvent(event) {
        if (event.type() !== Clutter.EventType.TOUCHPAD_SWIPE)
            return Clutter.EVENT_PROPAGATE;

        const fingerCount = event.get_touchpad_gesture_finger_count();
        const phase = event.get_gesture_phase();

        this._syncWorkspaceSwipeEnabled(fingerCount >= WORKSPACE_FINGER_COUNT);

        if (phase === Clutter.TouchpadGesturePhase.BEGIN) {
            if (this._switcher)
                this._cancelSwitcher();
            this._resetGesture();
        }

        if (fingerCount !== APP_SWITCH_FINGER_COUNT) {
            if (phase === Clutter.TouchpadGesturePhase.END ||
                phase === Clutter.TouchpadGesturePhase.CANCEL) {
                if (this._switcher)
                    this._cancelSwitcher();
                this._resetGesture();
            }
            return Clutter.EVENT_PROPAGATE;
        }

        if (!this._switcher && Main.actionMode !== Shell.ActionMode.NORMAL)
            return Clutter.EVENT_PROPAGATE;

        if (this._state === GestureState.IGNORED)
            return Clutter.EVENT_PROPAGATE;

        if (phase === Clutter.TouchpadGesturePhase.END) {
            const wasHandling = this._state === GestureState.HANDLING;
            if (!this._switcher && wasHandling && Math.abs(this._swipeDelta) >= OPEN_THRESHOLD)
                this._openSwitcher(this._swipeDelta < 0);

            if (this._switcher)
                this._finishSwitcher(event.get_time());

            this._resetGesture();
            return wasHandling ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        }

        if (phase === Clutter.TouchpadGesturePhase.CANCEL) {
            const wasHandling = this._state === GestureState.HANDLING;
            this._cancelSwitcher();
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

        if (!this._switcher) {
            if (Math.abs(this._swipeDelta) >= OPEN_THRESHOLD) {
                const backward = this._swipeDelta < 0;
                if (this._openSwitcher(backward))
                    this._swipeDelta = 0;
            }
        } else {
            this._switcher._resetNoModsTimeout();
            while (Math.abs(this._swipeDelta) >= STEP_THRESHOLD) {
                const stepRight = this._swipeDelta > 0;
                const nextIdx = stepRight
                    ? this._switcher._next()
                    : this._switcher._previous();
                this._selectSwitcherItem(this._switcher, nextIdx);
                this._swipeDelta -= stepRight ? STEP_THRESHOLD : -STEP_THRESHOLD;
            }
        }

        return Clutter.EVENT_STOP;
    }

    disable() {
        this._cancelSwitcher();
        this._resetGesture();
        this._syncWorkspaceSwipeEnabled(true);

        if (this._capturedEventId) {
            global.stage.disconnect(this._capturedEventId);
            this._capturedEventId = 0;
        }
    }
}
