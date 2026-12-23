const ArgumentType = require('../../extension-support/argument-type');
const BlockType = require('../../extension-support/block-type');
const Cast = require('../../util/cast');
const formatMessage = require('format-message');
const log = require('../../util/log');
const {SerialTransport, BleTransport, WebSocketTransport} = require('./transports');

/**
 * Icon for the blocks and the category menu (white robot arm, 40x40).
 * @type {string}
 */
// eslint-disable-next-line @stylistic/max-len
const blockIconURI = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI0MCIgaGVpZ2h0PSI0MCIgdmlld0JveD0iMCAwIDQwIDQwIj48ZyBmaWxsPSJub25lIiBzdHJva2U9IiNmZmYiIHN0cm9rZS13aWR0aD0iMyIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIj48cGF0aCBkPSJNNyAzNWgyMiIvPjxwYXRoIGQ9Ik0xMSAzNXYtNGgxNHY0Ii8+PHBhdGggZD0iTTE4IDMxbC02LTEzIDE0LTciLz48cGF0aCBkPSJNMjYgMTFsNyAxIi8+PHBhdGggZD0iTTI2IDExbDMtNiIvPjwvZz48ZyBmaWxsPSIjZmZmIj48Y2lyY2xlIGN4PSIxOCIgY3k9IjMxIiByPSIzIi8+PGNpcmNsZSBjeD0iMTIiIGN5PSIxOCIgcj0iMyIvPjxjaXJjbGUgY3g9IjI2IiBjeT0iMTEiIHI9IjMiLz48L2c+PC9zdmc+';

/** Joint names, in the order the firmware uses. Keyestudio's names are accepted too. */
const JOINTS = ['base', 'shoulder', 'elbow', 'gripper'];
const JOINT_ALIASES = {turntable: 'base', arm: 'shoulder', forearm: 'elbow', claw: 'gripper'};

/** Timings, in milliseconds. */
const SEND_INTERVAL = 50; // at most one MOVE / TURN per joint this often (latest target wins)
const SEND_DELAY = 50; // non-waiting blocks resolve this long after sending
const HELLO_RETRY = 700; // re-send HELLO while waiting for READY (the board may be rebooting)
const HANDSHAKE_TIMEOUT = 6000;
const KEEPALIVE_INTERVAL = 2000; // firmware gives control back to the remote after 5 s of silence
const LINK_SILENCE_TIMEOUT = 7000; // nothing heard for this long = connection lost
const DONE_FLASH = 150; // "when arm finishes moving" hat stays true this long

const DEFAULT_SPEED_DPS = 100; // firmware default (degrees per second)
const MAX_SPEED_DPS = 250;
const MIN_SPEED_DPS = 5;

const WIFI_STORAGE_KEY = 'robotArm.wifiAddress';

/**
 * Wait a little.
 * @param {number} ms - milliseconds.
 * @returns {Promise} resolves after ms.
 */
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Turn a block's joint argument into an index: names, Keyestudio names, or 1-4.
 * @param {*} value - the JOINT argument.
 * @returns {number} the joint index, or -1.
 */
const jointIndex = function (value) {
    const s = Cast.toString(value).trim()
        .toLowerCase();
    const name = JOINT_ALIASES[s] || s;
    const i = JOINTS.indexOf(name);
    if (i >= 0) return i;
    const n = Number(s);
    if (s !== '' && Number.isInteger(n) && n >= 1 && n <= JOINTS.length) return n - 1;
    return -1;
};

/**
 * The connection to the arm: transport choice, handshake, keepalive and command pacing.
 */
class RobotArm {
    /**
     * @param {Runtime} runtime - the Scratch runtime.
     * @param {string} extensionId - the extension id.
     */
    constructor (runtime, extensionId) {
        this._runtime = runtime;
        this._extensionId = extensionId;
        this._transport = null;
        this._connected = false;

        /**
         * Creates a transport. Replaced in unit tests.
         * @param {string} type - 'usb', 'ble' or 'wifi'.
         * @param {?string} address - Wi-Fi address.
         * @returns {object} the transport.
         */
        this._createTransport = (type, address) => {
            if (type === 'usb') return new SerialTransport();
            if (type === 'ble') return new BleTransport();
            return new WebSocketTransport(address);
        };

        this._keepaliveTimer = null;
        this._resetState();
        this._runtime.registerPeripheralExtension(extensionId, this);
    }

    /**
     * Forget everything about the last connection.
     */
    _resetState () {
        this._positions = JOINTS.map(() => 0);
        this._moving = false;
        this._doneAt = 0;
        this._speedDps = DEFAULT_SPEED_DPS;
        this._cmdSent = 0; // commands sent that get an OK / ERR reply
        this._lastMotionSeq = 0; // sequence number of the latest command that moves the arm
        this._acksSeen = 0; // OK / ERR replies received
        this._lastHeard = 0;
        this._handshake = null;
        this._clearJointQueues();
        this._resolveAllWaiters();
        this._waiters = [];
    }

    // ------------------------------------------------------------------ connection modal

    /**
     * Report one entry per connection type, USB first.
     */
    scan () {
        const list = {};
        if (SerialTransport.isSupported()) {
            list.usb = {peripheralId: 'usb', name: 'Robot Arm \u2013 USB cable', rssi: 0};
        }
        if (BleTransport.isSupported()) {
            list.ble = {peripheralId: 'ble', name: 'Robot Arm \u2013 Bluetooth', rssi: 0};
        }
        list.wifi = {peripheralId: 'wifi', name: 'Robot Arm \u2013 Wi-Fi (experimental)', rssi: 0};
        this._runtime.emit(this._runtime.constructor.PERIPHERAL_LIST_UPDATE, list);
    }

    /**
     * Called synchronously from the "Connect" button's click handler.
     * @param {string} peripheralId - 'usb', 'ble' or 'wifi'.
     */
    connect (peripheralId) {
        if (peripheralId === 'usb' || peripheralId === 'ble') {
            this._open(peripheralId, null);
        } else if (peripheralId === 'wifi') {
            const address = this._askWifiAddress();
            if (address) {
                this.connectWifi(address);
            } else {
                this._requestError('No Wi-Fi address given.');
            }
        } else {
            this._requestError(`Unknown connection type: ${peripheralId}`);
        }
    }

    /**
     * Connect over Wi-Fi. The GUI should call this with the address the user typed.
     * @param {string} address - IP address or ws:// URL of the arm.
     */
    connectWifi (address) {
        this._saveWifiAddress(address);
        this._open('wifi', address);
    }

    /**
     * Placeholder Wi-Fi address input until the GUI has its own field.
     * @returns {?string} the address, or null if cancelled.
     */
    _askWifiAddress () {
        if (typeof window === 'undefined' || !window.prompt) return null;
        const last = this._loadWifiAddress();
        // Placeholder only: the GUI should show its own address field and call connectWifi().
        // eslint-disable-next-line no-alert
        const answer = window.prompt('Robot arm Wi-Fi address (for example 192.168.4.1):', last || '');
        return answer ? answer.trim() : null;
    }

    /**
     * @returns {string} the last Wi-Fi address used, or ''.
     */
    _loadWifiAddress () {
        try {
            return (typeof localStorage === 'undefined') ? '' : (localStorage.getItem(WIFI_STORAGE_KEY) || '');
        } catch (e) {
            return '';
        }
    }

    /**
     * @param {string} address - remember this Wi-Fi address.
     */
    _saveWifiAddress (address) {
        try {
            if (typeof localStorage !== 'undefined') localStorage.setItem(WIFI_STORAGE_KEY, address);
        } catch (e) { /* storage blocked: not important */ }
    }

    /**
     * Create the transport and open it at once (still inside the user's click).
     * @param {string} type - 'usb', 'ble' or 'wifi'.
     * @param {?string} address - Wi-Fi address.
     */
    _open (type, address) {
        if (this._transport) this._closeTransport();
        this._resetState();

        let transport;
        try {
            transport = this._createTransport(type, address);
        } catch (e) {
            this._requestError(e.message);
            return;
        }
        this._transport = transport;
        transport.onLine = line => this._onLine(transport, line);
        transport.onDisconnect = () => this._onTransportLost(transport);

        let opening;
        try {
            opening = transport.open();
        } catch (e) {
            opening = Promise.reject(e);
        }
        opening
            .then(() => this._doHandshake(transport))
            .then(() => {
                if (this._transport !== transport) return;
                this._connected = true;
                this._lastHeard = Date.now();
                this._startKeepalive();
                this._send('GET POS', false);
                this._runtime.emit(this._runtime.constructor.PERIPHERAL_CONNECTED);
            })
            .catch(e => {
                if (this._transport !== transport) return;
                this._closeTransport();
                this._requestError(e && e.message ? e.message : String(e));
            });
    }

    /**
     * Send HELLO until the arm answers READY ... CONTROL HOST.
     * @param {object} transport - the open transport.
     * @returns {Promise} resolves on READY, rejects on timeout.
     */
    _doHandshake (transport) {
        return new Promise((resolve, reject) => {
            const hello = () => {
                if (this._transport === transport) this._send('HELLO', false);
            };
            let retry = null;
            let timeout = null;
            const finish = () => {
                clearInterval(retry);
                clearTimeout(timeout);
                this._handshake = null;
            };
            retry = setInterval(hello, HELLO_RETRY);
            timeout = setTimeout(() => {
                finish();
                reject(new Error('The robot arm did not answer. Is the arm firmware installed?'));
            }, HANDSHAKE_TIMEOUT);
            this._handshake = {
                resolve: () => {
                    finish();
                    resolve();
                },
                reject: err => {
                    finish();
                    reject(err);
                }
            };
            hello();
        });
    }

    /**
     * Disconnect on request.
     */
    disconnect () {
        if (this._transport) this._closeTransport('BYE');
        this._runtime.emit(this._runtime.constructor.PERIPHERAL_DISCONNECTED);
    }

    /**
     * @returns {boolean} true when connected and the handshake is done.
     */
    isConnected () {
        return this._connected;
    }

    /**
     * Close the transport and stop timers, without emitting anything.
     * @param {string} [farewell] - a last line to send before closing.
     */
    _closeTransport (farewell) {
        const transport = this._transport;
        this._transport = null;
        this._connected = false;
        this._stopKeepalive();
        if (this._handshake) this._handshake.reject(new Error('Connection closed.'));
        this._clearJointQueues();
        this._resolveAllWaiters();
        if (transport) {
            transport.onLine = null;
            transport.onDisconnect = null;
            const last = farewell ? transport.writeLine(farewell).catch(() => {}) : Promise.resolve();
            last.then(() => transport.close()).catch(() => {});
        }
    }

    /**
     * The link dropped unexpectedly (cable pulled, Bluetooth out of range, socket closed).
     * @param {object} transport - the transport that dropped.
     */
    _onTransportLost (transport) {
        if (transport !== this._transport) return;
        const wasConnected = this._connected;
        if (this._handshake) {
            this._handshake.reject(new Error('The connection closed while connecting.'));
            return;
        }
        this._closeTransport();
        if (wasConnected) {
            this._runtime.emit(this._runtime.constructor.PERIPHERAL_CONNECTION_LOST_ERROR, {
                message: 'Lost connection to the robot arm.',
                extensionId: this._extensionId
            });
        }
    }

    /**
     * @param {string} message - why connecting failed.
     */
    _requestError (message) {
        log.warn(`Robot arm: ${message}`);
        this._runtime.emit(this._runtime.constructor.PERIPHERAL_REQUEST_ERROR, {
            message,
            extensionId: this._extensionId
        });
    }

    /**
     * PING keeps Scratch in control; silence means the link is gone.
     */
    _startKeepalive () {
        this._stopKeepalive();
        this._keepaliveTimer = setInterval(() => {
            if (!this._transport) return;
            if (Date.now() - this._lastHeard > LINK_SILENCE_TIMEOUT) {
                this._onTransportLost(this._transport);
                return;
            }
            this._send('PING', false);
        }, KEEPALIVE_INTERVAL);
    }

    _stopKeepalive () {
        if (this._keepaliveTimer) clearInterval(this._keepaliveTimer);
        this._keepaliveTimer = null;
    }

    // ------------------------------------------------------------------ receiving

    /**
     * Handle one line from the arm.
     * @param {object} transport - the transport it came from.
     * @param {string} line - the line.
     */
    _onLine (transport, line) {
        if (transport !== this._transport) return;
        this._lastHeard = Date.now();
        const parts = line.trim().split(/\s+/);
        const kind = parts[0];

        if (kind === 'OK' || (kind === 'ERR' && parts[1] !== 'RANGE')) {
            this._acksSeen++;
        }

        switch (kind) {
        case 'READY':
            this._onReady(parts);
            break;
        case 'POS':
            for (let j = 0; j < JOINTS.length && j + 1 < parts.length; j++) {
                const v = Number(parts[j + 1]);
                if (!isNaN(v)) this._positions[j] = v;
            }
            break;
        case 'DONE':
            this._onDone(parts[1]);
            break;
        case 'ERR':
            log.warn(`Robot arm: ${line}`);
            break;
        default:
            break;
        }
    }

    /**
     * READY ARM <ver> JOINTS <n> NAMES ... CONTROL HOST|REMOTE NAME <name>
     * @param {Array.<string>} parts - the READY line split on spaces.
     */
    _onReady (parts) {
        const i = parts.indexOf('CONTROL');
        const control = i >= 0 ? parts[i + 1] : '';
        if (this._handshake) {
            if (control === 'HOST') this._handshake.resolve();
            return; // a boot banner (CONTROL REMOTE): the next HELLO retry claims control
        }
        if (this._connected && control !== 'HOST') {
            // The arm restarted (for example a flat battery): its moves are gone. Take control back.
            this._cmdSent = 0;
            this._acksSeen = 0;
            this._lastMotionSeq = 0;
            this._moving = false;
            this._clearJointQueues();
            this._resolveAllWaiters();
            this._send('HELLO', false);
            this._send('GET POS', false);
        }
    }

    /**
     * DONE <joint> or DONE ALL.
     * @param {string} what - joint name or ALL.
     */
    _onDone (what) {
        if (what === 'ALL' && this._acksSeen >= this._lastMotionSeq) {
            this._moving = false;
            this._doneAt = Date.now();
        }
        const remaining = [];
        for (const w of this._waiters) {
            // Only count a DONE that comes after the arm accepted this waiter's command.
            if (this._acksSeen >= w.seq && (what === 'ALL' || w.key === what)) {
                clearTimeout(w.timer);
                w.resolve();
            } else {
                remaining.push(w);
            }
        }
        this._waiters = remaining;
    }

    // ------------------------------------------------------------------ sending

    /**
     * Send one line.
     * @param {string} line - the protocol line.
     * @param {boolean} acked - true if the arm answers it with OK / ERR.
     * @param {boolean} [motion] - true if it moves the arm.
     * @returns {?number} the command's sequence number, or null if not sent.
     */
    _send (line, acked, motion) {
        if (!this._transport) return null;
        if (acked) this._cmdSent++;
        const seq = this._cmdSent;
        if (motion) {
            this._moving = true;
            this._lastMotionSeq = seq;
        }
        this._transport.writeLine(line).catch(e => log.warn(`Robot arm: send failed: ${e.message}`));
        return seq;
    }

    /**
     * Send a command that isn't paced per joint; resolves after the send delay.
     * @param {string} line - the protocol line.
     * @param {boolean} [motion] - true if it moves the arm.
     * @returns {Promise.<?number>} resolves with the sequence number.
     */
    _command (line, motion) {
        if (!this.isConnected()) return Promise.resolve(null);
        const seq = this._send(line, true, motion);
        return delay(SEND_DELAY).then(() => seq);
    }

    /**
     * Queue a MOVE / TURN for one joint. At most one is sent per SEND_INTERVAL; while one is
     * waiting, newer requests replace it (MOVE) or add to it (TURN), so nothing piles up.
     * @param {number} j - joint index.
     * @param {string} kind - 'MOVE' or 'TURN'.
     * @param {number} value - angle or change in angle.
     * @returns {Promise.<?number>} resolves with the sequence number once sent.
     */
    _queueJoint (j, kind, value) {
        const slot = this._slots[j];
        this._moving = true;
        if (slot.pending) {
            if (kind === 'MOVE') {
                slot.pending = {kind, value};
            } else {
                slot.pending.value += value; // TURN onto a waiting MOVE or TURN
            }
            return slot.promise;
        }
        slot.pending = {kind, value};
        slot.promise = new Promise(resolve => {
            slot.resolve = resolve;
        });
        const fire = () => {
            const op = slot.pending;
            const resolve = slot.resolve;
            slot.pending = null;
            slot.timer = null;
            slot.resolve = null;
            slot.lastSent = Date.now();
            resolve(this._send(`${op.kind} ${JOINTS[j]} ${Math.round(op.value)}`, true, true));
        };
        const wait = slot.lastSent + SEND_INTERVAL - Date.now();
        if (wait <= 0) {
            fire();
        } else {
            slot.timer = setTimeout(fire, wait);
        }
        return slot.promise;
    }

    /**
     * Drop queued joint commands (STOP, HOME and disconnect make them stale).
     */
    _clearJointQueues () {
        if (this._slots) {
            for (const slot of this._slots) {
                if (slot.timer) clearTimeout(slot.timer);
                if (slot.resolve) slot.resolve(null);
            }
        }
        this._slots = JOINTS.map(() => ({lastSent: 0, pending: null, timer: null, promise: null, resolve: null}));
    }

    /**
     * Wait for DONE <key> (or DONE ALL) after the command with this sequence number.
     * @param {string} key - joint name, or 'ALL'.
     * @param {?number} seq - sequence number from the send.
     * @returns {Promise} resolves when done, on disconnect, or after a safety timeout.
     */
    _waitForDone (key, seq) {
        if (seq === null || !this.isConnected()) return Promise.resolve();
        const timeoutMs = Math.ceil((180 / this._speedDps) * 1000) + 2000;
        return new Promise(resolve => {
            const waiter = {key, seq, resolve};
            waiter.timer = setTimeout(() => {
                this._waiters = this._waiters.filter(w => w !== waiter);
                resolve();
            }, timeoutMs);
            this._waiters.push(waiter);
        });
    }

    _resolveAllWaiters () {
        if (!this._waiters) return;
        const waiters = this._waiters;
        this._waiters = [];
        for (const w of waiters) {
            clearTimeout(w.timer);
            w.resolve();
        }
    }

    // ------------------------------------------------------------------ arm actions

    /**
     * @param {*} joint - joint argument.
     * @param {number} degrees - target angle (the firmware clamps it to the joint's limits).
     * @param {boolean} wait - resolve when the move ends.
     * @returns {Promise} resolves when sent (or when done if wait).
     */
    moveJoint (joint, degrees, wait) {
        const j = jointIndex(joint);
        if (!this.isConnected() || j < 0 || !isFinite(degrees)) return Promise.resolve();
        const sent = this._queueJoint(j, 'MOVE', degrees);
        if (wait) return sent.then(seq => this._waitForDone(JOINTS[j], seq));
        return sent.then(() => delay(SEND_DELAY));
    }

    /**
     * @param {*} joint - joint argument.
     * @param {number} degrees - change in angle.
     * @returns {Promise} resolves shortly after sending.
     */
    turnJoint (joint, degrees) {
        const j = jointIndex(joint);
        if (!this.isConnected() || j < 0 || !isFinite(degrees) || degrees === 0) return Promise.resolve();
        return this._queueJoint(j, 'TURN', degrees).then(() => delay(SEND_DELAY));
    }

    /**
     * @param {number} percent - 1-100.
     * @returns {Promise} resolves shortly after sending.
     */
    setSpeed (percent) {
        if (!this.isConnected() || !isFinite(percent)) return Promise.resolve();
        const p = Math.min(100, Math.max(1, percent));
        this._speedDps = Math.max(MIN_SPEED_DPS, Math.round(p * MAX_SPEED_DPS / 100));
        return this._command(`SPEED ${this._speedDps}`, false);
    }

    /**
     * @param {string} action - 'open' or 'close'.
     * @returns {Promise} resolves shortly after sending.
     */
    gripper (action) {
        const a = Cast.toString(action).toLowerCase();
        if (a !== 'open' && a !== 'close') return Promise.resolve();
        return this._command(`GRIP ${a.toUpperCase()}`, true);
    }

    /**
     * @param {boolean} wait - resolve when the arm reaches home.
     * @returns {Promise} resolves when sent (or when done if wait).
     */
    goHome (wait) {
        if (!this.isConnected()) return Promise.resolve();
        this._clearJointQueues();
        const sent = this._command('HOME', true);
        if (wait) return sent.then(seq => this._waitForDone('ALL', seq));
        return sent;
    }

    /**
     * Stop all motion at once. Also called when the green flag's stop sign is clicked.
     * @returns {Promise} resolves shortly after sending.
     */
    stop () {
        if (!this.isConnected()) return Promise.resolve();
        this._clearJointQueues();
        const sent = this._command('STOP', false);
        this._resolveAllWaiters();
        return sent;
    }

    /**
     * Switch the servos off (the arm goes limp).
     * @returns {Promise} resolves shortly after sending.
     */
    relax () {
        if (!this.isConnected()) return Promise.resolve();
        this._clearJointQueues();
        const sent = this._command('RELAX', false);
        this._resolveAllWaiters();
        return sent;
    }

    /**
     * @param {*} joint - joint argument.
     * @returns {number} last reported angle, or 0.
     */
    jointAngle (joint) {
        const j = jointIndex(joint);
        if (!this.isConnected() || j < 0) return 0;
        return this._positions[j];
    }

    /**
     * @returns {boolean} true while any joint is moving.
     */
    isMoving () {
        return this.isConnected() && this._moving;
    }

    /**
     * @returns {boolean} true for a moment after the arm stops moving.
     */
    justFinished () {
        return this.isConnected() && (Date.now() - this._doneAt < DONE_FLASH);
    }
}

/**
 * Scratch 3.0 blocks for the PCA robot arm (Keyestudio ESP32 Smart Robot Arm).
 */
class Scratch3RobotArmBlocks {
    /**
     * @returns {string} the extension id.
     */
    static get EXTENSION_ID () {
        return 'robotArm';
    }

    /**
     * @param {Runtime} runtime - the Scratch runtime.
     */
    constructor (runtime) {
        this.runtime = runtime;
        this._peripheral = new RobotArm(runtime, Scratch3RobotArmBlocks.EXTENSION_ID);
        this.runtime.on('PROJECT_STOP_ALL', () => this._peripheral.stop());
    }

    /**
     * @returns {Array.<object>} joint menu items.
     */
    get JOINT_MENU () {
        return [
            {
                text: formatMessage({
                    id: 'robotArm.jointMenu.base',
                    default: 'base',
                    description: 'the rotating base (turntable) of the robot arm'
                }),
                value: 'base'
            },
            {
                text: formatMessage({
                    id: 'robotArm.jointMenu.shoulder',
                    default: 'shoulder',
                    description: 'the shoulder joint (upper arm) of the robot arm'
                }),
                value: 'shoulder'
            },
            {
                text: formatMessage({
                    id: 'robotArm.jointMenu.elbow',
                    default: 'elbow',
                    description: 'the elbow joint (forearm) of the robot arm'
                }),
                value: 'elbow'
            },
            {
                text: formatMessage({
                    id: 'robotArm.jointMenu.gripper',
                    default: 'gripper',
                    description: 'the gripper (claw) of the robot arm'
                }),
                value: 'gripper'
            }
        ];
    }

    /**
     * @returns {Array.<object>} open / close menu items.
     */
    get GRIPPER_MENU () {
        return [
            {
                text: formatMessage({
                    id: 'robotArm.gripperMenu.open',
                    default: 'open',
                    description: 'open the robot arm gripper'
                }),
                value: 'open'
            },
            {
                text: formatMessage({
                    id: 'robotArm.gripperMenu.close',
                    default: 'close',
                    description: 'close the robot arm gripper'
                }),
                value: 'close'
            }
        ];
    }

    /**
     * @returns {object} metadata for this extension and its blocks.
     */
    getInfo () {
        return {
            id: Scratch3RobotArmBlocks.EXTENSION_ID,
            name: formatMessage({
                id: 'robotArm.categoryName',
                default: 'Robot Arm',
                description: 'name of the robot arm extension category'
            }),
            blockIconURI: blockIconURI,
            menuIconURI: blockIconURI,
            showStatusButton: true,
            color1: '#0FA87F',
            color2: '#0C9670',
            color3: '#0A7D5D',
            blocks: [
                {
                    opcode: 'moveJointTo',
                    text: formatMessage({
                        id: 'robotArm.moveJointTo',
                        default: 'move [JOINT] to [ANGLE] degrees',
                        description: 'move a single joint of the robot arm to an angle'
                    }),
                    blockType: BlockType.COMMAND,
                    arguments: {
                        JOINT: {type: ArgumentType.STRING, menu: 'joints', defaultValue: 'base'},
                        ANGLE: {type: ArgumentType.NUMBER, defaultValue: 90}
                    }
                },
                {
                    opcode: 'moveJointToAndWait',
                    text: formatMessage({
                        id: 'robotArm.moveJointToAndWait',
                        default: 'move [JOINT] to [ANGLE] degrees and wait',
                        description: 'move a joint of the robot arm to an angle and wait until it gets there'
                    }),
                    blockType: BlockType.COMMAND,
                    arguments: {
                        JOINT: {type: ArgumentType.STRING, menu: 'joints', defaultValue: 'base'},
                        ANGLE: {type: ArgumentType.NUMBER, defaultValue: 90}
                    }
                },
                {
                    opcode: 'moveJointBy',
                    text: formatMessage({
                        id: 'robotArm.moveJointBy',
                        default: 'turn [JOINT] by [DEGREES] degrees',
                        description: 'change the angle of a robot arm joint by some degrees'
                    }),
                    blockType: BlockType.COMMAND,
                    arguments: {
                        JOINT: {type: ArgumentType.STRING, menu: 'joints', defaultValue: 'base'},
                        DEGREES: {type: ArgumentType.NUMBER, defaultValue: 10}
                    }
                },
                {
                    opcode: 'setSpeed',
                    text: formatMessage({
                        id: 'robotArm.setSpeed',
                        default: 'set arm speed to [SPEED] %',
                        description: 'set how fast the robot arm moves, as a percentage'
                    }),
                    blockType: BlockType.COMMAND,
                    arguments: {
                        SPEED: {type: ArgumentType.NUMBER, defaultValue: 50}
                    }
                },
                {
                    opcode: 'gripper',
                    text: formatMessage({
                        id: 'robotArm.gripper',
                        default: '[OPEN_CLOSE] gripper',
                        description: 'open or close the robot arm gripper'
                    }),
                    blockType: BlockType.COMMAND,
                    arguments: {
                        OPEN_CLOSE: {type: ArgumentType.STRING, menu: 'gripper', defaultValue: 'open'}
                    }
                },
                {
                    opcode: 'goHome',
                    text: formatMessage({
                        id: 'robotArm.goHome',
                        default: 'move arm to home position',
                        description: 'move every joint of the robot arm to its home angle'
                    }),
                    blockType: BlockType.COMMAND
                },
                {
                    opcode: 'stopArm',
                    text: formatMessage({
                        id: 'robotArm.stopArm',
                        default: 'stop arm',
                        description: 'stop the robot arm moving at once'
                    }),
                    blockType: BlockType.COMMAND
                },
                {
                    opcode: 'relaxArm',
                    text: formatMessage({
                        id: 'robotArm.relaxArm',
                        default: 'relax arm',
                        description: 'switch off the robot arm motors so the arm goes limp'
                    }),
                    blockType: BlockType.COMMAND
                },
                '---',
                {
                    opcode: 'jointAngle',
                    text: formatMessage({
                        id: 'robotArm.jointAngle',
                        default: '[JOINT] angle',
                        description: 'the current angle of a robot arm joint'
                    }),
                    blockType: BlockType.REPORTER,
                    arguments: {
                        JOINT: {type: ArgumentType.STRING, menu: 'joints', defaultValue: 'base'}
                    }
                },
                {
                    opcode: 'isMoving',
                    text: formatMessage({
                        id: 'robotArm.isMoving',
                        default: 'arm moving?',
                        description: 'true while the robot arm is moving'
                    }),
                    blockType: BlockType.BOOLEAN
                },
                {
                    opcode: 'whenMoveDone',
                    text: formatMessage({
                        id: 'robotArm.whenMoveDone',
                        default: 'when arm finishes moving',
                        description: 'runs when the robot arm stops moving'
                    }),
                    blockType: BlockType.HAT
                }
            ],
            menus: {
                joints: {
                    acceptReporters: true,
                    items: this.JOINT_MENU
                },
                gripper: {
                    acceptReporters: false,
                    items: this.GRIPPER_MENU
                }
            }
        };
    }

    /**
     * @param {object} args - JOINT, ANGLE.
     * @returns {Promise} resolves shortly after sending.
     */
    moveJointTo (args) {
        return this._peripheral.moveJoint(Cast.toString(args.JOINT), Cast.toNumber(args.ANGLE), false);
    }

    /**
     * @param {object} args - JOINT, ANGLE.
     * @returns {Promise} resolves when the joint gets there.
     */
    moveJointToAndWait (args) {
        return this._peripheral.moveJoint(Cast.toString(args.JOINT), Cast.toNumber(args.ANGLE), true);
    }

    /**
     * @param {object} args - JOINT, DEGREES.
     * @returns {Promise} resolves shortly after sending.
     */
    moveJointBy (args) {
        return this._peripheral.turnJoint(Cast.toString(args.JOINT), Cast.toNumber(args.DEGREES));
    }

    /**
     * @param {object} args - SPEED (percent).
     * @returns {Promise} resolves shortly after sending.
     */
    setSpeed (args) {
        return this._peripheral.setSpeed(Cast.toNumber(args.SPEED));
    }

    /**
     * @param {object} args - OPEN_CLOSE.
     * @returns {Promise} resolves shortly after sending.
     */
    gripper (args) {
        return this._peripheral.gripper(Cast.toString(args.OPEN_CLOSE));
    }

    /**
     * @returns {Promise} resolves shortly after sending.
     */
    goHome () {
        return this._peripheral.goHome(false);
    }

    /**
     * @returns {Promise} resolves shortly after sending.
     */
    stopArm () {
        return this._peripheral.stop();
    }

    /**
     * @returns {Promise} resolves shortly after sending.
     */
    relaxArm () {
        return this._peripheral.relax();
    }

    /**
     * @param {object} args - JOINT.
     * @returns {number} the joint's angle, or 0 when not connected.
     */
    jointAngle (args) {
        return this._peripheral.jointAngle(Cast.toString(args.JOINT));
    }

    /**
     * @returns {boolean} true while the arm is moving.
     */
    isMoving () {
        return this._peripheral.isMoving();
    }

    /**
     * Edge-triggered hat: true for a moment after DONE ALL.
     * @returns {boolean} true just after the arm stops.
     */
    whenMoveDone () {
        return this._peripheral.justFinished();
    }
}

module.exports = Scratch3RobotArmBlocks;
