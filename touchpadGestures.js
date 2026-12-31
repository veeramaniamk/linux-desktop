import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Background from 'resource:///org/gnome/shell/ui/background.js';
import * as Layout from 'resource:///org/gnome/shell/ui/layout.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const TOUCHPAD_SCHEMA = 'org.gnome.desktop.peripherals.touchpad';

const TOUCHPAD_BASE_WIDTH = 400;
const DRAG_THRESHOLD_DISTANCE = 16;
const EVENT_HISTORY_THRESHOLD_MS = 150;

const MIN_ANIMATION_DURATION = 100;
const MAX_ANIMATION_DURATION = 400;
const VELOCITY_THRESHOLD_TOUCHPAD = 0.6;
const DECELERATION_TOUCHPAD = 0.997;
const VELOCITY_CURVE_THRESHOLD = 2;
const DECELERATION_PARABOLA_MULTIPLIER = 0.35;
const DURATION_MULTIPLIER = 3;
const ANIMATION_BASE_VELOCITY = 0.002;
const EPSILON = 0.005;

const WORKSPACE_SPACING = 100;

const WORKSPACE_FINGER_COUNT = 4;
const APP_SWITCH_FINGER_COUNT = 3;

const GestureState = {
    NONE: 0,
    PENDING: 1,
    HANDLING: 2,
    IGNORED: 3,
};

function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}

/**
 * Tracks recent swipe deltas to estimate release velocity for touchpad inertia,
 * matching GNOME Shell's SwipeTracker EventHistory.
 */
export class EventHistory {
    constructor() {
        this._data = [];
    }

    reset() {
        this._data.length = 0;
    }

    trim(time) {
        const thresholdTime = time - EVENT_HISTORY_THRESHOLD_MS;
        const index = this._data.findIndex(r => r.time >= thresholdTime);
        if (index === -1)
            this._data.length = 0;
        else
            this._data.splice(0, index);
    }

    append(time, delta) {
        this.trim(time);
        this._data.push({time, delta});
    }

    calculateVelocity() {
        if (this._data.length < 2)
            return 0;

        const firstTime = this._data[0].time;
        const lastTime = this._data[this._data.length - 1].time;
        if (firstTime === lastTime)
            return 0;

        let totalDelta = 0;
        for (let i = 1; i < this._data.length; i++)
            totalDelta += this._data[i].delta;

        return totalDelta / (lastTime - firstTime);
    }
}

function findClosestPointIndex(snapPoints, pos) {
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < snapPoints.length; i++) {
        const dist = Math.abs(snapPoints[i] - pos);
        if (dist < bestDist) {
            bestDist = dist;
            bestIdx = i;
        }
    }
    return bestIdx;
}

/**
 * Computes [min, max] swipe bounds around `initialProgress` (one neighbor step per swipe,
 * matching GNOME's workspace switcher).
 *
 * @param {number[]} snapPoints
 * @param {number} initialProgress
 * @returns {[number, number]}
 */
export function computeSwipeBounds(snapPoints, initialProgress) {
    const closest = findClosestPointIndex(snapPoints, initialProgress);
    let prev;
    let next;

    if (Math.abs(snapPoints[closest] - initialProgress) < EPSILON) {
        prev = closest;
        next = closest;
    } else {
        prev = snapPoints.findLastIndex(p => p <= initialProgress);
        if (prev === -1)
            prev = 0;
        next = snapPoints.findIndex(p => p >= initialProgress);
        if (next === -1)
            next = snapPoints.length - 1;
    }

    const lowerIndex = Math.max(prev - 1, 0);
    const upperIndex = Math.min(next + 1, snapPoints.length - 1);
    return [snapPoints[lowerIndex], snapPoints[upperIndex]];
}

/**
 * Computes the target snap point at gesture release using position and touchpad velocity.
 *
 * @param {number} progress
 * @param {number} velocity
 * @param {number[]} snapPoints
 * @param {[number, number]} bounds
 * @param {number} initialProgress
 * @param {number} cancelProgress
 * @param {boolean} cancelled
 * @returns {number}
 */
export function computeEndProgress(progress, velocity, snapPoints, bounds, initialProgress, cancelProgress, cancelled) {
    if (cancelled)
        return cancelProgress;

    if (Math.abs(velocity) < VELOCITY_THRESHOLD_TOUCHPAD)
        return snapPoints[findClosestPointIndex(snapPoints, progress)];

    const slope = DECELERATION_TOUCHPAD / (1.0 - DECELERATION_TOUCHPAD) / 1000.0;
    const speed = Math.abs(velocity);

    let offset;
    if (speed > VELOCITY_CURVE_THRESHOLD) {
        const c = slope / 2 / DECELERATION_PARABOLA_MULTIPLIER;
        const x = speed - VELOCITY_CURVE_THRESHOLD + c;
        offset = slope * VELOCITY_CURVE_THRESHOLD +
            DECELERATION_PARABOLA_MULTIPLIER * x * x -
            DECELERATION_PARABOLA_MULTIPLIER * c * c;
    } else {
        offset = speed * slope;
    }

    const projected = clamp(offset * Math.sign(velocity) + progress, bounds[0], bounds[1]);
    const initial = findClosestPointIndex(snapPoints, initialProgress);
    let prev = snapPoints.findLastIndex(p => p <= projected);
    if (prev === -1)
        prev = snapPoints.length;
    let next = snapPoints.findIndex(p => p >= projected);
    if (next === -1)
        next = snapPoints.length - 1;

    if ((velocity > 0 ? prev : next) === initial)
        return snapPoints[velocity > 0 ? next : prev];

    return snapPoints[findClosestPointIndex(snapPoints, projected)];
}

/**
 * Computes settle ease duration in milliseconds matched to release velocity.
 *
 * @param {number} progress
 * @param {number} endProgress
 * @param {number} velocity
 * @returns {number}
 */
export function computeAnimationDuration(progress, endProgress, velocity) {
    let normVel = velocity / TOUCHPAD_BASE_WIDTH;
    if ((endProgress - progress) * normVel <= 0)
        normVel = ANIMATION_BASE_VELOCITY;

    const nPoints = Math.max(1, Math.ceil(Math.abs(progress - endProgress)));
    const maxDuration = MAX_ANIMATION_DURATION * Math.log2(1 + nPoints);

    let duration = Math.abs((progress - endProgress) / normVel * DURATION_MULTIPLIER);
    if (duration > 0)
        duration = clamp(duration, MIN_ANIMATION_DURATION, maxDuration);

    return duration;
}

/**
 * Collect switchable app entries (or window entries when only 1 app has multiple windows)
 * on the active workspace in stable spatial order.
 *
 * @returns {{mode: 'app' | 'window', entries: Array<{app: ?Shell.App, focusWin: Meta.Window, minSeq: number}>}}
 */
export function getSwitchableEntries() {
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

    if (uniqueWindows.length < 2) {
        return {
            mode: 'window',
            entries: uniqueWindows.map(w => ({app: null, focusWin: w, minSeq: w.get_stable_sequence()})),
        };
    }

    const tracker = Shell.WindowTracker.get_default();
    const byApp = new Map();
    const noAppEntries = [];

    for (const win of uniqueWindows) {
        const app = tracker.get_window_app(win);
        const seq = win.get_stable_sequence();
        if (!app) {
            noAppEntries.push({app: null, focusWin: win, minSeq: seq});
            continue;
        }
        // rawWindows is MRU-ordered, so keeping the first per app picks its most recent window,
        // while minSeq gives a stable spatial left-to-right order across gestures.
        const existing = byApp.get(app);
        if (!existing)
            byApp.set(app, {app, focusWin: win, minSeq: seq});
        else if (seq < existing.minSeq)
            existing.minSeq = seq;
    }

    const entries = [...byApp.values(), ...noAppEntries];
    if (entries.length >= 2) {
        entries.sort((a, b) => a.minSeq - b.minSeq);
        return {mode: 'app', entries};
    }

    return {
        mode: 'window',
        entries: [...uniqueWindows]
            .sort((a, b) => a.get_stable_sequence() - b.get_stable_sequence())
            .map(w => ({app: null, focusWin: w, minSeq: w.get_stable_sequence()})),
    };
}

function windowIsOnMonitor(metaWin, monitor) {
    const geometry = global.display.get_monitor_geometry(monitor.index);
    const [intersects] = metaWin.get_frame_rect().intersect(geometry);
    return intersects;
}

const AppPage = GObject.registerClass(
class AppPage extends Clutter.Actor {
    _init(entry, mode, monitor) {
        super._init({
            width: monitor.width,
            height: monitor.height,
            clip_to_allocation: true,
        });

        this._entry = entry;
        this._mode = mode;
        this._monitor = monitor;
        this._windowRecords = [];

        const bgContainer = new Meta.BackgroundGroup();
        this.add_child(bgContainer);
        this._bgManager = new Background.BackgroundManager({
            container: bgContainer,
            monitorIndex: monitor.index,
            controlPosition: false,
        });

        this._populateClones();
        this.connect('destroy', () => this._onDestroy());
    }

    _belongsToPage(metaWin, tracker) {
        const rootWin = metaWin.is_attached_dialog() ? metaWin.get_transient_for() : metaWin;
        if (!rootWin || rootWin.skip_taskbar)
            return false;

        if (this._mode === 'app' && this._entry.app) {
            return tracker.get_window_app(rootWin) === this._entry.app ||
                tracker.get_window_app(metaWin) === this._entry.app;
        }

        return rootWin === this._entry.focusWin;
    }

    _createClone(windowActor) {
        const clone = new Clutter.Clone({
            source: windowActor,
            x: windowActor.x - this._monitor.x,
            y: windowActor.y - this._monitor.y,
        });

        const record = {windowActor, clone, destroyId: 0};
        record.destroyId = windowActor.connect('destroy', () => {
            record.destroyId = 0;
            const idx = this._windowRecords.indexOf(record);
            if (idx !== -1)
                this._windowRecords.splice(idx, 1);
            clone.destroy();
        });

        this._windowRecords.push(record);
        this.add_child(clone);
    }

    _populateClones() {
        const tracker = Shell.WindowTracker.get_default();
        const actors = global.get_window_actors();

        for (const actor of actors) {
            const win = actor.meta_window;
            if (!win || !win.showing_on_its_workspace() || win.is_override_redirect())
                continue;
            if (!windowIsOnMonitor(win, this._monitor))
                continue;

            const isDesktop = win.get_window_type() === Meta.WindowType.DESKTOP;
            if (isDesktop || this._belongsToPage(win, tracker))
                this._createClone(actor);
        }
    }

    _onDestroy() {
        for (const record of this._windowRecords) {
            if (record.destroyId)
                record.windowActor.disconnect(record.destroyId);
            record.clone.destroy();
        }
        this._windowRecords.length = 0;

        if (this._bgManager) {
            this._bgManager.destroy();
            this._bgManager = null;
        }
    }
});

const AppMonitorGroup = GObject.registerClass({
    Properties: {
        'progress': GObject.ParamSpec.double(
            'progress', null, null,
            GObject.ParamFlags.READWRITE,
            -Infinity, Infinity, 0),
    },
}, class AppMonitorGroup extends St.Widget {
    _init(monitor, entries, mode, initialIdx) {
        super._init({
            clip_to_allocation: true,
            style_class: 'workspace-animation',
        });

        this._monitor = monitor;
        this._entries = entries;

        this.add_constraint(new Layout.MonitorConstraint({index: monitor.index}));

        this._container = new Clutter.Actor();
        this.add_child(this._container);

        this._pages = [];
        this._pagePositions = [];

        const isRtl = Clutter.get_default_text_direction() === Clutter.TextDirection.RTL;
        let x = 0;
        for (const entry of entries) {
            const page = new AppPage(entry, mode, monitor);
            this._pages.push(page);
            this._container.add_child(page);
            page.set_position(x, 0);
            this._pagePositions.push(x);

            if (isRtl)
                x -= this.baseDistance;
            else
                x += this.baseDistance;
        }

        this.progress = initialIdx;
    }

    get index() {
        return this._monitor.index;
    }

    get baseDistance() {
        const spacing = WORKSPACE_SPACING *
            St.ThemeContext.get_for_stage(global.stage).scale_factor;
        return this._monitor.width + spacing;
    }

    get progress() {
        const isRtl = Clutter.get_default_text_direction() === Clutter.TextDirection.RTL;
        return isRtl
            ? this._container.x / this.baseDistance
            : -this._container.x / this.baseDistance;
    }

    set progress(p) {
        const isRtl = Clutter.get_default_text_direction() === Clutter.TextDirection.RTL;
        this._container.x = isRtl
            ? Math.round(p * this.baseDistance)
            : -Math.round(p * this.baseDistance);
        this.notify('progress');
    }

    getSnapPoints() {
        const isRtl = Clutter.get_default_text_direction() === Clutter.TextDirection.RTL;
        return this._pagePositions.map(x =>
            isRtl ? -x / this.baseDistance : x / this.baseDistance
        );
    }

    updateSwipeForMonitor(progress, baseMonitorGroup) {
        if (this.index === baseMonitorGroup.index) {
            this.progress = progress;
            return;
        }

        const points1 = baseMonitorGroup.getSnapPoints();
        const points2 = this.getSnapPoints();

        const upper = points1.findIndex(p => p >= progress);
        const lower = points1.findLastIndex(p => p <= progress);

        if (upper === -1 || lower === -1 || points1[upper] === points1[lower]) {
            const clamped = clamp(lower !== -1 ? lower : upper, 0, points2.length - 1);
            this.progress = points2[clamped];
            return;
        }

        const t = (progress - points1[lower]) / (points1[upper] - points1[lower]);
        this.progress = points2[lower] + (points2[upper] - points2[lower]) * t;
    }
});

/**
 * Manages touchpad multi-finger horizontal swipes via stage capture:
 * - Restricts horizontal desktop/workspace switching to 4+ fingers.
 * - Tracks 3-finger horizontal swipes 1:1 with finger motion across app pages,
 *   using GNOME Shell's SwipeTracker velocity & snap physics without any popup window.
 */
export class TouchpadGesturesManager {
    constructor() {
        this._touchpadSettings = null;
        this._capturedEventId = 0;
        this._overviewShowingId = 0;

        this._history = new EventHistory();
        this._switchData = null;
        this._grab = null;
        this._onSwipeProgress = null;
        this._onSwipeEnd = null;

        this._resetTouchpadState();
        this._resetTracking();
    }

    /**
     * Registers optional UI sync hooks invoked while swiping across apps.
     *
     * @param {{onProgress?: Function, onEnd?: Function}} callbacks
     */
    setSwipeCallbacks({onProgress = null, onEnd = null} = {}) {
        this._onSwipeProgress = onProgress;
        this._onSwipeEnd = onEnd;
    }

    enable() {
        const schema = Gio.SettingsSchemaSource.get_default().lookup(TOUCHPAD_SCHEMA, true);
        if (schema)
            this._touchpadSettings = Gio.Settings.new_full(schema, null, null);

        this._overviewShowingId = Main.overview.connect('showing', () => {
            if (!this._switchData)
                return;

            const switchData = this._switchData;
            this._releaseGrab();
            if (switchData.gestureActivated &&
                switchData.targetEntry &&
                switchData.targetEntry.focusWin !== switchData.initialFocusWin) {
                Main.activateWindow(switchData.targetEntry.focusWin, Clutter.get_current_event_time());
            }
            this._finishSwitch(switchData);
            this._onSwipeEnd?.(null, -1, 120);
        });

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

    _resetTouchpadState() {
        this._state = GestureState.NONE;
        this._cumX = 0;
        this._cumY = 0;
    }

    _resetTracking() {
        this._snapPoints = [];
        this._bounds = [0, 0];
        this._initialProgress = 0;
        this._cancelProgress = 0;
        this._progress = 0;
        this._cancelled = false;
        this._history.reset();
    }

    _getOrientedDelta(rawDelta) {
        const naturalScroll = this._touchpadSettings?.get_boolean('natural-scroll') ?? true;
        let delta = naturalScroll ? -rawDelta : rawDelta;
        if (Clutter.get_default_text_direction() === Clutter.TextDirection.RTL)
            delta = -delta;
        return delta;
    }

    _findActiveEntryIndex(entries) {
        const focused = global.display.focus_window;
        if (!focused)
            return 0;

        const rootFocused = focused.is_attached_dialog() ? focused.get_transient_for() : focused;
        let idx = entries.findIndex(e => e.focusWin === rootFocused || e.focusWin === focused);
        if (idx !== -1)
            return idx;

        const tracker = Shell.WindowTracker.get_default();
        const focusedApp = tracker.get_window_app(rootFocused ?? focused);
        if (focusedApp) {
            idx = entries.findIndex(e => e.app === focusedApp);
            if (idx !== -1)
                return idx;
        }

        return 0;
    }

    _releaseGrab() {
        if (!this._grab)
            return;

        const grab = this._grab;
        this._grab = null;
        try {
            Main.popModal(grab);
        } catch {
            // ignore if GNOME Shell already dismissed this grab externally
        }
    }

    _finishSwitch(switchData) {
        if (!switchData || this._switchData !== switchData)
            return;

        this._switchData = null;
        this._releaseGrab();

        for (const group of switchData.monitors) {
            group.remove_all_transitions();
            group.destroy();
        }
    }

    _beginSwipe(time) {
        if (this._switchData && this._switchData.gestureActivated) {
            for (const group of this._switchData.monitors)
                group.remove_all_transitions();
            this._switchData.gestureActivated = false;
            this._switchData.targetEntry = null;
        } else {
            const {mode, entries} = getSwitchableEntries();
            if (entries.length < 2)
                return false;

            const activeIdx = this._findActiveEntryIndex(entries);
            const monitorsList = Main.layoutManager.monitors;
            if (!monitorsList || monitorsList.length === 0)
                return false;

            const currentMonitorIdx = global.display.get_current_monitor();
            const monitorGroups = [];
            for (const monitor of monitorsList) {
                const group = new AppMonitorGroup(monitor, entries, mode, activeIdx);
                Main.uiGroup.insert_child_above(group, global.window_group);
                monitorGroups.push(group);
            }

            const baseMonitorGroup =
                monitorGroups.find(g => g.index === currentMonitorIdx) ??
                monitorGroups.find(g => g.index === Main.layoutManager.primaryIndex) ??
                monitorGroups[0];

            this._switchData = {
                entries,
                initialFocusWin: entries[activeIdx].focusWin,
                monitors: monitorGroups,
                baseMonitorGroup,
                gestureActivated: false,
                targetEntry: null,
            };

            this._grab = Main.pushModal(global.stage, {actionMode: Shell.ActionMode.NORMAL});
        }

        const baseGroup = this._switchData.baseMonitorGroup;
        const progress = baseGroup.progress;
        const snapPoints = baseGroup.getSnapPoints();
        const cancelProgress = snapPoints[findClosestPointIndex(snapPoints, progress)];

        this._snapPoints = snapPoints;
        this._initialProgress = progress;
        this._cancelProgress = cancelProgress;
        this._progress = progress;
        this._bounds = computeSwipeBounds(snapPoints, progress);
        this._cancelled = false;
        this._history.reset();
        this._history.append(time, 0);

        this._onSwipeProgress?.(this._switchData.entries, this._progress);
        return true;
    }

    _updateSwipe(time, rawDx) {
        if (!this._switchData)
            return;

        const delta = this._getOrientedDelta(rawDx);
        this._history.append(time, delta);

        this._progress = clamp(
            this._progress + delta / TOUCHPAD_BASE_WIDTH,
            this._bounds[0],
            this._bounds[1]
        );

        for (const group of this._switchData.monitors)
            group.updateSwipeForMonitor(this._progress, this._switchData.baseMonitorGroup);

        this._onSwipeProgress?.(this._switchData.entries, this._progress);
    }

    _endSwipe(time, cancelled) {
        const switchData = this._switchData;
        if (!switchData) {
            this._resetTracking();
            return;
        }

        this._cancelled = cancelled;
        this._history.trim(time);
        const velocity = cancelled ? 0 : this._history.calculateVelocity();

        const endProgress = computeEndProgress(
            this._progress,
            velocity,
            this._snapPoints,
            this._bounds,
            this._initialProgress,
            this._cancelProgress,
            this._cancelled
        );
        const duration = computeAnimationDuration(this._progress, endProgress, velocity);

        this._resetTracking();

        switchData.gestureActivated = true;
        const targetIdx = clamp(Math.round(endProgress), 0, switchData.entries.length - 1);
        const targetEntry = switchData.entries[targetIdx];
        switchData.targetEntry = targetEntry;

        this._onSwipeEnd?.(switchData.entries, targetIdx, duration);

        const endTime = Clutter.get_current_event_time();
        const orderedMonitors = [
            ...switchData.monitors.filter(g => g !== switchData.baseMonitorGroup),
            switchData.baseMonitorGroup,
        ];
        for (const group of orderedMonitors) {
            const targetProgress = group.getSnapPoints()[targetIdx];
            const params = {
                duration,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            };

            if (group === switchData.baseMonitorGroup) {
                params.onComplete = () => {
                    this._releaseGrab();
                    if (targetEntry && targetEntry.focusWin !== switchData.initialFocusWin)
                        Main.activateWindow(targetEntry.focusWin, endTime || global.get_current_time());
                    this._finishSwitch(switchData);
                };
            }

            group.ease_property('progress', targetProgress, params);
        }
    }

    _handleCapturedEvent(event) {
        if (event.type() !== Clutter.EventType.TOUCHPAD_SWIPE)
            return Clutter.EVENT_PROPAGATE;

        const fingerCount = event.get_touchpad_gesture_finger_count();
        const phase = event.get_gesture_phase();
        const time = event.get_time();

        this._syncWorkspaceSwipeEnabled(fingerCount >= WORKSPACE_FINGER_COUNT);

        if (phase === Clutter.TouchpadGesturePhase.BEGIN)
            this._resetTouchpadState();

        if (fingerCount !== APP_SWITCH_FINGER_COUNT) {
            if (this._state === GestureState.HANDLING)
                this._endSwipe(time, true);
            if (phase === Clutter.TouchpadGesturePhase.END ||
                phase === Clutter.TouchpadGesturePhase.CANCEL ||
                this._state === GestureState.HANDLING)
                this._resetTouchpadState();
            return Clutter.EVENT_PROPAGATE;
        }

        if (Main.actionMode !== Shell.ActionMode.NORMAL) {
            if (this._state === GestureState.HANDLING) {
                this._endSwipe(time, true);
                this._resetTouchpadState();
            }
            return Clutter.EVENT_PROPAGATE;
        }

        if (this._state === GestureState.IGNORED)
            return Clutter.EVENT_PROPAGATE;

        if (phase === Clutter.TouchpadGesturePhase.END ||
            phase === Clutter.TouchpadGesturePhase.CANCEL) {
            const wasHandling = this._state === GestureState.HANDLING;
            if (wasHandling)
                this._endSwipe(time, phase === Clutter.TouchpadGesturePhase.CANCEL);
            this._resetTouchpadState();
            return wasHandling ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        }

        const [dx, dy] = event.get_gesture_motion_delta_unaccelerated();

        if (this._state === GestureState.NONE) {
            if (dx === 0 && dy === 0)
                return Clutter.EVENT_PROPAGATE;
            this._cumX = 0;
            this._cumY = 0;
            this._state = GestureState.PENDING;
        }

        if (this._state === GestureState.PENDING) {
            this._cumX += dx;
            this._cumY += dy;

            const distance = Math.hypot(this._cumX, this._cumY);
            if (distance < DRAG_THRESHOLD_DISTANCE)
                return Clutter.EVENT_PROPAGATE;

            if (Math.abs(this._cumY) >= Math.abs(this._cumX)) {
                this._state = GestureState.IGNORED;
                return Clutter.EVENT_PROPAGATE;
            }

            if (!this._beginSwipe(time)) {
                this._state = GestureState.IGNORED;
                return Clutter.EVENT_PROPAGATE;
            }

            this._state = GestureState.HANDLING;
        }

        this._updateSwipe(time, dx);
        return Clutter.EVENT_STOP;
    }

    disable() {
        this._resetTouchpadState();
        this._resetTracking();
        this._finishSwitch(this._switchData);
        this._onSwipeEnd?.(null, -1, 0);
        this._onSwipeProgress = null;
        this._onSwipeEnd = null;
        this._syncWorkspaceSwipeEnabled(true);

        if (this._overviewShowingId) {
            Main.overview.disconnect(this._overviewShowingId);
            this._overviewShowingId = 0;
        }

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
