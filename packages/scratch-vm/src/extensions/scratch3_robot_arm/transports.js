/**
 * Connection types for the Robot Arm extension.
 *
 * Every transport has the same interface, so the arm logic never knows which one is in use:
 *     open ()          -> Promise. USB and Bluetooth must be called inside the user's click.
 *     writeLine (text) -> Promise. Appends '\n'.
 *     close ()         -> Promise
 *     onLine           callback (line) for each complete received line
 *     onDisconnect     callback () when the link drops unexpectedly
 *
 * Only this file touches navigator.serial, navigator.bluetooth and WebSocket.
 * No require()s, so the test harness page can load this file directly.
 */

/** USB vendor / product ID of the CP2102 USB-serial chip on the Keyestudio ESP32 board. */
const USB_FILTERS = [{usbVendorId: 0x10C4, usbProductId: 0xEA60}];
const BAUD_RATE = 115200;

/** Nordic UART Service. */
const NUS_SERVICE = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
const NUS_RX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e'; // host -> arm
const NUS_TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e'; // arm -> host
const BLE_NAME_PREFIX = 'PCA-Arm-';
const BLE_CHUNK = 20;

const WS_DEFAULT_PORT = 81;
const WS_OPEN_TIMEOUT = 8000;

const getNavigator = function () {
    return (typeof navigator === 'undefined') ? null : navigator; // eslint-disable-line no-undef
};

/**
 * Joins received text chunks into lines.
 */
class LineSplitter {
    /**
     * @param {function(string)} onLine - called for each complete, non-empty line.
     */
    constructor (onLine) {
        this._onLine = onLine;
        this._buffer = '';
    }

    /**
     * Add received text.
     * @param {string} text - a chunk of text, possibly part of a line.
     */
    push (text) {
        this._buffer += text;
        let i = this._buffer.indexOf('\n');
        while (i >= 0) {
            const line = this._buffer.slice(0, i).replace(/\r$/, '');
            this._buffer = this._buffer.slice(i + 1);
            if (line.length > 0) this._onLine(line);
            i = this._buffer.indexOf('\n');
        }
        // Never let a stream without newlines grow without limit.
        if (this._buffer.length > 1024) this._buffer = '';
    }

    /**
     * Drop any partial line.
     */
    reset () {
        this._buffer = '';
    }
}

/**
 * Shared parts of every transport.
 */
class BaseTransport {
    constructor () {
        this.onLine = null;
        this.onDisconnect = null;
        this._closing = false;
        this._splitter = new LineSplitter(line => {
            if (this.onLine) this.onLine(line);
        });
    }

    /**
     * Report an unexpected disconnect once (not after close()).
     */
    _emitDisconnect () {
        if (this._closing) return;
        this._closing = true;
        if (this.onDisconnect) this.onDisconnect();
    }
}

/**
 * USB cable, using Web Serial.
 */
class SerialTransport extends BaseTransport {
    /**
     * @param {object} [options] - options.
     * @param {object} [options.serial] - navigator.serial (for tests).
     * @param {Array} [options.filters] - requestPort filters; [] shows every port.
     */
    constructor (options = {}) {
        super();
        const nav = getNavigator();
        this._serial = options.serial || (nav && nav.serial) || null;
        this._filters = options.filters || USB_FILTERS;
        this._port = null;
        this._reader = null;
        this._writer = null;
        this._encoder = new TextEncoder();
        this._handlePortDisconnect = this._handlePortDisconnect.bind(this);
    }

    /**
     * @returns {boolean} true if this browser has Web Serial.
     */
    static isSupported () {
        const nav = getNavigator();
        return !!(nav && nav.serial);
    }

    /**
     * Ask for the port and open it. Must run inside the user's click: requestPort() is
     * called synchronously, before anything else is awaited.
     * @returns {Promise} resolves when the port is open.
     */
    open () {
        if (!this._serial) return Promise.reject(new Error('This browser does not support USB (Web Serial).'));
        let request;
        try {
            request = this._serial.requestPort({filters: this._filters});
        } catch (e) {
            return Promise.reject(e);
        }
        return request
            .then(port => {
                this._port = port;
                return port.open({baudRate: BAUD_RATE});
            })
            .then(() => {
                // Release DTR/RTS so the CP2102 auto-reset circuit leaves the ESP32 running.
                // The board may still reset as the port opens; the handshake allows for that.
                if (this._port.setSignals) {
                    return this._port.setSignals({dataTerminalReady: false, requestToSend: false})
                        .catch(() => {});
                }
            })
            .then(() => {
                this._serial.addEventListener('disconnect', this._handlePortDisconnect);
                this._writer = this._port.writable.getWriter();
                this._readLoop();
            });
    }

    /**
     * The cable was pulled out.
     * @param {Event} event - the serial disconnect event.
     */
    _handlePortDisconnect (event) {
        if (event.target === this._port || event.port === this._port) this._emitDisconnect();
    }

    /**
     * Read from the port until it closes.
     */
    _readLoop () {
        const decoder = new TextDecoder();
        const readStream = () => {
            if (this._closing || !this._port || !this._port.readable) {
                this._emitDisconnect();
                return;
            }
            this._reader = this._port.readable.getReader();
            const pump = () => this._reader.read().then(({value, done}) => {
                if (done) {
                    this._reader.releaseLock();
                    this._reader = null;
                    this._emitDisconnect();
                    return;
                }
                if (value) this._splitter.push(decoder.decode(value, {stream: true}));
                return pump();
            });
            pump().catch(() => {
                // Framing / break errors are not fatal: Web Serial gives a new readable stream.
                if (this._reader) {
                    try {
                        this._reader.releaseLock();
                    } catch (e) { /* already released */ }
                    this._reader = null;
                }
                this._splitter.reset();
                if (!this._closing && this._port && this._port.readable) {
                    readStream();
                } else {
                    this._emitDisconnect();
                }
            });
        };
        readStream();
    }

    /**
     * @param {string} text - one protocol line without '\n'.
     * @returns {Promise} resolves when written.
     */
    writeLine (text) {
        if (!this._writer) return Promise.reject(new Error('USB port is not open.'));
        return this._writer.write(this._encoder.encode(`${text}\n`));
    }

    /**
     * Close the port.
     * @returns {Promise} resolves when closed.
     */
    close () {
        this._closing = true;
        if (this._serial) this._serial.removeEventListener('disconnect', this._handlePortDisconnect);
        const reader = this._reader;
        const writer = this._writer;
        const port = this._port;
        this._reader = null;
        this._writer = null;
        this._port = null;
        return Promise.resolve()
            .then(() => reader && reader.cancel())
            .catch(() => {})
            .then(() => writer && writer.releaseLock())
            .catch(() => {})
            .then(() => port && port.close())
            .catch(() => {});
    }
}

/**
 * Bluetooth LE, using Web Bluetooth and the Nordic UART Service.
 */
class BleTransport extends BaseTransport {
    /**
     * @param {object} [options] - options.
     * @param {object} [options.bluetooth] - navigator.bluetooth (for tests).
     * @param {string} [options.namePrefix] - device name prefix to filter on.
     */
    constructor (options = {}) {
        super();
        const nav = getNavigator();
        this._bluetooth = options.bluetooth || (nav && nav.bluetooth) || null;
        this._namePrefix = options.namePrefix || BLE_NAME_PREFIX;
        this._device = null;
        this._rx = null;
        this._tx = null;
        this._queue = Promise.resolve();
        this._encoder = new TextEncoder();
        this._decoder = new TextDecoder();
        this._handleGattDisconnect = () => this._emitDisconnect();
        this._handleNotify = event => {
            this._splitter.push(this._decoder.decode(event.target.value, {stream: true}));
        };
    }

    /**
     * @returns {boolean} true if this browser has Web Bluetooth.
     */
    static isSupported () {
        const nav = getNavigator();
        return !!(nav && nav.bluetooth);
    }

    /**
     * Show the device chooser and connect. Must run inside the user's click.
     * @returns {Promise} resolves when notifications are on.
     */
    open () {
        if (!this._bluetooth) return Promise.reject(new Error('This browser does not support Bluetooth.'));
        let request;
        try {
            request = this._bluetooth.requestDevice({
                filters: [{namePrefix: this._namePrefix}],
                optionalServices: [NUS_SERVICE]
            });
        } catch (e) {
            return Promise.reject(e);
        }
        return request
            .then(device => {
                this._device = device;
                device.addEventListener('gattserverdisconnected', this._handleGattDisconnect);
                return device.gatt.connect();
            })
            .then(server => server.getPrimaryService(NUS_SERVICE))
            .then(service => Promise.all([service.getCharacteristic(NUS_RX), service.getCharacteristic(NUS_TX)]))
            .then(([rx, tx]) => {
                this._rx = rx;
                this._tx = tx;
                tx.addEventListener('characteristicvaluechanged', this._handleNotify);
                return tx.startNotifications();
            });
    }

    /**
     * Write one chunk of at most BLE_CHUNK bytes.
     * @param {Uint8Array} chunk - bytes.
     * @returns {Promise} resolves when written.
     */
    _writeChunk (chunk) {
        if (this._rx.writeValueWithResponse) return this._rx.writeValueWithResponse(chunk);
        return this._rx.writeValue(chunk);
    }

    /**
     * @param {string} text - one protocol line without '\n'.
     * @returns {Promise} resolves when every chunk is written.
     */
    writeLine (text) {
        if (!this._rx) return Promise.reject(new Error('Bluetooth is not connected.'));
        const bytes = this._encoder.encode(`${text}\n`);
        let p = this._queue;
        for (let off = 0; off < bytes.length; off += BLE_CHUNK) {
            const chunk = bytes.slice(off, off + BLE_CHUNK);
            p = p.then(() => this._writeChunk(chunk));
        }
        this._queue = p.catch(() => {});
        return p;
    }

    /**
     * Disconnect.
     * @returns {Promise} resolves when done.
     */
    close () {
        this._closing = true;
        if (this._tx) this._tx.removeEventListener('characteristicvaluechanged', this._handleNotify);
        if (this._device) {
            this._device.removeEventListener('gattserverdisconnected', this._handleGattDisconnect);
            if (this._device.gatt && this._device.gatt.connected) this._device.gatt.disconnect();
        }
        this._rx = null;
        this._tx = null;
        this._device = null;
        return Promise.resolve();
    }
}

/**
 * Wi-Fi, using a WebSocket to the arm (port 81). EXPERIMENTAL: see HANDBACK.md.
 */
class WebSocketTransport extends BaseTransport {
    /**
     * @param {string} address - IP address, host name or full ws:// / wss:// URL.
     * @param {object} [options] - options.
     * @param {Function} [options.WebSocket] - WebSocket constructor (for tests).
     * @param {object} [options.location] - page location (for tests).
     */
    constructor (address, options = {}) {
        super();
        this._url = WebSocketTransport.toUrl(address);
        /* eslint-disable no-undef */
        this._WebSocket = options.WebSocket || ((typeof WebSocket === 'undefined') ? null : WebSocket);
        this._location = options.location || ((typeof location === 'undefined') ? null : location);
        /* eslint-enable no-undef */
        this._ws = null;
    }

    /**
     * @returns {boolean} true if this browser has WebSocket.
     */
    static isSupported () {
        return typeof WebSocket !== 'undefined'; // eslint-disable-line no-undef
    }

    /**
     * Turn what a user typed into a WebSocket URL: "192.168.4.1" -> "ws://192.168.4.1:81/".
     * @param {string} address - what the user typed.
     * @returns {string} the URL.
     */
    static toUrl (address) {
        let a = String(address || '').trim();
        if (!a) throw new Error('No Wi-Fi address given.');
        if (!/^wss?:\/\//i.test(a)) a = `ws://${a}`;
        const m = /^(wss?):\/\/(\[[^\]]+\]|[^/:]+)(:\d+)?(\/.*)?$/i.exec(a);
        if (!m) throw new Error(`"${address}" is not a valid address.`);
        const scheme = m[1].toLowerCase();
        const port = m[3] || (scheme === 'ws' ? `:${WS_DEFAULT_PORT}` : '');
        return `${scheme}://${m[2]}${port}${m[4] || '/'}`;
    }

    /**
     * @returns {boolean} true if the browser will block this URL as mixed content.
     */
    _blockedAsMixedContent () {
        if (!this._location || this._location.protocol !== 'https:') return false;
        if (!/^ws:/i.test(this._url)) return false;
        return !/^ws:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/)/i.test(this._url);
    }

    /**
     * Connect. Does not need a user click.
     * @returns {Promise} resolves when the socket is open.
     */
    open () {
        if (!this._WebSocket) return Promise.reject(new Error('This browser does not support WebSocket.'));
        if (this._blockedAsMixedContent()) {
            return Promise.reject(new Error(
                'This page is served over https, so the browser blocks the unencrypted ws:// connection ' +
                'to the arm. Use USB or Bluetooth, or open the editor over http.'));
        }
        return new Promise((resolve, reject) => {
            let ws;
            try {
                ws = new this._WebSocket(this._url);
            } catch (e) {
                reject(e);
                return;
            }
            this._ws = ws;
            let opened = false;
            const timer = setTimeout(() => {
                if (opened) return;
                try {
                    ws.close();
                } catch (e) { /* ignore */ }
                reject(new Error(`No answer from ${this._url}.`));
            }, WS_OPEN_TIMEOUT);
            ws.onopen = () => {
                opened = true;
                clearTimeout(timer);
                resolve();
            };
            ws.onmessage = event => {
                if (typeof event.data !== 'string') return;
                this._splitter.push(event.data.endsWith('\n') ? event.data : `${event.data}\n`);
            };
            ws.onerror = () => {};
            ws.onclose = () => {
                clearTimeout(timer);
                if (opened) {
                    this._emitDisconnect();
                } else {
                    reject(new Error(`Could not connect to ${this._url}.`));
                }
            };
        });
    }

    /**
     * @param {string} text - one protocol line without '\n'.
     * @returns {Promise} resolves once queued.
     */
    writeLine (text) {
        if (!this._ws || this._ws.readyState !== 1) return Promise.reject(new Error('Wi-Fi is not connected.'));
        this._ws.send(`${text}\n`);
        return Promise.resolve();
    }

    /**
     * Close the socket.
     * @returns {Promise} resolves when done.
     */
    close () {
        this._closing = true;
        if (this._ws) {
            try {
                this._ws.close();
            } catch (e) { /* ignore */ }
        }
        this._ws = null;
        return Promise.resolve();
    }
}

module.exports = {
    SerialTransport,
    BleTransport,
    WebSocketTransport,
    LineSplitter,
    USB_FILTERS,
    NUS_SERVICE,
    NUS_RX,
    NUS_TX,
    BLE_NAME_PREFIX,
    WS_DEFAULT_PORT
};
