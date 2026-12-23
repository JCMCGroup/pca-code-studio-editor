const test = require('tap').test;
const EventEmitter = require('events');
const RobotArmBlocks = require('../../src/extensions/scratch3_robot_arm/index.js');
const {LineSplitter, WebSocketTransport, SerialTransport, BleTransport} =
    require('../../src/extensions/scratch3_robot_arm/transports.js');

class FakeRuntime extends EventEmitter {
    registerPeripheralExtension (id, peripheral) {
        this.peripheralExtensions = {[id]: peripheral};
    }
}
FakeRuntime.PERIPHERAL_LIST_UPDATE = 'PERIPHERAL_LIST_UPDATE';
FakeRuntime.PERIPHERAL_CONNECTED = 'PERIPHERAL_CONNECTED';
FakeRuntime.PERIPHERAL_DISCONNECTED = 'PERIPHERAL_DISCONNECTED';
FakeRuntime.PERIPHERAL_REQUEST_ERROR = 'PERIPHERAL_REQUEST_ERROR';
FakeRuntime.PERIPHERAL_CONNECTION_LOST_ERROR = 'PERIPHERAL_CONNECTION_LOST_ERROR';

/**
 * A transport that records what is written and answers HELLO like the firmware.
 */
class FakeTransport {
    constructor (type, address, options = {}) {
        this.type = type;
        this.address = address;
        this.lines = [];
        this.opened = false;
        this.closed = false;
        this.onLine = null;
        this.onDisconnect = null;
        this.answerHello = options.answerHello !== false;
        this.failOpen = options.failOpen || false;
    }
    open () {
        this.opened = true;
        return this.failOpen ? Promise.reject(new Error('cancelled')) : Promise.resolve();
    }
    writeLine (text) {
        this.lines.push(text);
        if (text === 'HELLO' && this.answerHello) {
            setTimeout(() => this.receive(
                'READY ARM 1.0.0 JOINTS 4 NAMES base,shoulder,elbow,gripper CONTROL HOST NAME PCA-Arm-1A2B'), 0);
        }
        return Promise.resolve();
    }
    close () {
        this.closed = true;
        return Promise.resolve();
    }
    receive (line) {
        if (this.onLine) this.onLine(line);
    }
    /**
     * @returns {Array.<string>} lines written, without the handshake and keepalive.
     */
    commands () {
        return this.lines.filter(l => l !== 'HELLO' && l !== 'PING' && l !== 'GET POS');
    }
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Make the extension with a fake transport factory.
 * @param {object} [options] - FakeTransport options.
 * @returns {object} runtime, blocks, peripheral and the transports created.
 */
const setup = function (options) {
    const runtime = new FakeRuntime();
    const blocks = new RobotArmBlocks(runtime);
    const peripheral = blocks._peripheral;
    const created = [];
    peripheral._createTransport = (type, address) => {
        const t = new FakeTransport(type, address, options);
        created.push(t);
        return t;
    };
    return {runtime, blocks, peripheral, created};
};

/**
 * Make the extension and connect it over USB.
 * @returns {Promise.<object>} as setup(), once connected.
 */
const connected = function () {
    const s = setup();
    const done = new Promise(resolve => s.runtime.once('PERIPHERAL_CONNECTED', resolve));
    s.peripheral.connect('usb');
    return done.then(() => {
        s.transport = s.created[0];
        return s;
    });
};

const finish = s => s.peripheral.disconnect();

test('spec', t => {
    const {blocks} = setup();
    const info = blocks.getInfo();
    t.equal(info.id, 'robotArm');
    t.equal(info.showStatusButton, true);
    const opcodes = info.blocks.filter(b => typeof b === 'object').map(b => b.opcode);
    for (const op of ['moveJointTo', 'moveJointToAndWait', 'moveJointBy', 'setSpeed', 'gripper', 'goHome',
        'stopArm', 'relaxArm', 'jointAngle', 'isMoving', 'whenMoveDone']) {
        t.ok(opcodes.includes(op), `has ${op}`);
        t.type(blocks[op], 'function', `${op} is implemented`);
    }
    t.same(info.menus.joints.items.map(i => i.value), ['base', 'shoulder', 'elbow', 'gripper']);
    t.end();
});

test('scan lists USB first, then Bluetooth, then Wi-Fi', t => {
    const saved = Object.getOwnPropertyDescriptor(global, 'navigator');
    Object.defineProperty(global, 'navigator', {value: {serial: {}, bluetooth: {}}, configurable: true});
    const {runtime, peripheral} = setup();
    let list = null;
    runtime.on('PERIPHERAL_LIST_UPDATE', l => {
        list = l;
    });
    peripheral.scan();
    if (saved) Object.defineProperty(global, 'navigator', saved);
    else delete global.navigator;
    t.same(Object.keys(list), ['usb', 'ble', 'wifi']);
    t.equal(list.usb.peripheralId, 'usb');
    t.end();
});

test('scan without Web Serial or Web Bluetooth still offers Wi-Fi', t => {
    const saved = Object.getOwnPropertyDescriptor(global, 'navigator');
    Object.defineProperty(global, 'navigator', {value: {}, configurable: true});
    const {runtime, peripheral} = setup();
    let list = null;
    runtime.on('PERIPHERAL_LIST_UPDATE', l => {
        list = l;
    });
    peripheral.scan();
    if (saved) Object.defineProperty(global, 'navigator', saved);
    else delete global.navigator;
    t.same(Object.keys(list), ['wifi']);
    t.end();
});

test('connect opens the transport synchronously and completes the handshake', t => {
    const s = setup();
    s.runtime.once('PERIPHERAL_CONNECTED', () => {
        t.equal(s.peripheral.isConnected(), true);
        t.equal(s.created[0].lines[0], 'HELLO');
        finish(s);
        t.end();
    });
    s.peripheral.connect('usb');
    t.equal(s.created.length, 1);
    t.equal(s.created[0].type, 'usb');
    t.equal(s.created[0].opened, true, 'open() called inside connect()');
});

test('connect picks the right transport', t => {
    const s = setup();
    s.peripheral.connect('ble');
    t.equal(s.created[0].type, 'ble');
    s.peripheral.connectWifi('192.168.4.1');
    t.equal(s.created[1].type, 'wifi');
    t.equal(s.created[1].address, '192.168.4.1');
    return wait(10).then(() => {
        t.equal(s.created[0].closed, true, 'previous transport closed');
        finish(s);
    });
});

test('connect("wifi") asks for the address', t => {
    const s = setup();
    const savedWindow = global.window;
    global.window = {prompt: () => ' 10.0.0.7 '};
    s.peripheral.connect('wifi');
    global.window = savedWindow;
    t.equal(s.created[0].type, 'wifi');
    t.equal(s.created[0].address, '10.0.0.7');
    finish(s);
    t.end();
});

test('a cancelled chooser reports a request error', t => {
    const s = setup({failOpen: true});
    s.runtime.once('PERIPHERAL_REQUEST_ERROR', err => {
        t.equal(err.extensionId, 'robotArm');
        t.equal(s.peripheral.isConnected(), false);
        t.end();
    });
    s.peripheral.connect('usb');
});

test('blocks do nothing quietly when not connected', t => {
    const {blocks, peripheral} = setup();
    t.equal(peripheral.isConnected(), false);
    return Promise.all([
        blocks.moveJointTo({JOINT: 'base', ANGLE: 45}),
        blocks.moveJointToAndWait({JOINT: 'base', ANGLE: 45}),
        blocks.moveJointBy({JOINT: 'base', DEGREES: 10}),
        blocks.setSpeed({SPEED: 50}),
        blocks.gripper({OPEN_CLOSE: 'open'}),
        blocks.goHome(),
        blocks.stopArm(),
        blocks.relaxArm()
    ]).then(() => {
        t.equal(blocks.jointAngle({JOINT: 'base'}), 0);
        t.equal(blocks.isMoving(), false);
        t.equal(blocks.whenMoveDone(), false);
    });
});

test('move block sends MOVE with cast arguments', t => connected().then(s => {
    s.blocks.moveJointTo({JOINT: 'elbow', ANGLE: '45.4'});
    t.same(s.transport.commands(), ['MOVE elbow 45']);
    s.blocks.moveJointTo({JOINT: 2, ANGLE: 100});
    t.same(s.transport.commands(), ['MOVE elbow 45', 'MOVE shoulder 100'], 'joint number 2 = shoulder');
    s.blocks.moveJointTo({JOINT: 'Claw', ANGLE: 120});
    t.equal(s.transport.commands()[2], 'MOVE gripper 120', 'Keyestudio name accepted');
    s.blocks.moveJointTo({JOINT: 'nose', ANGLE: 10});
    t.equal(s.transport.commands().length, 3, 'unknown joint ignored');
    finish(s);
}));

test('moves on one joint are throttled and the latest target wins', t => connected().then(s => {
    s.blocks.moveJointTo({JOINT: 'base', ANGLE: 10});
    s.blocks.moveJointTo({JOINT: 'base', ANGLE: 20});
    s.blocks.moveJointTo({JOINT: 'base', ANGLE: 30});
    s.blocks.moveJointTo({JOINT: 'shoulder', ANGLE: 120});
    t.same(s.transport.commands(), ['MOVE base 10', 'MOVE shoulder 120'], 'only the first is sent at once');
    return wait(80).then(() => {
        t.same(s.transport.commands(), ['MOVE base 10', 'MOVE shoulder 120', 'MOVE base 30']);
        finish(s);
    });
}));

test('turn block sends TURN and queued turns add up', t => connected().then(s => {
    s.blocks.moveJointBy({JOINT: 'base', DEGREES: 10});
    s.blocks.moveJointBy({JOINT: 'base', DEGREES: 5});
    s.blocks.moveJointBy({JOINT: 'base', DEGREES: '-2'});
    return wait(80).then(() => {
        t.same(s.transport.commands(), ['TURN base 10', 'TURN base 3']);
        finish(s);
    });
}));

test('"and wait" resolves on DONE after the arm accepted the move', t => connected().then(s => {
    let resolved = false;
    const p = s.blocks.moveJointToAndWait({JOINT: 'elbow', ANGLE: 60}).then(() => {
        resolved = true;
    });
    return wait(10)
        .then(() => {
            t.same(s.transport.commands(), ['MOVE elbow 60']);
            s.transport.receive('DONE elbow'); // stale DONE from an earlier move, before OK
            return wait(10);
        })
        .then(() => {
            t.equal(resolved, false, 'DONE before OK is ignored');
            s.transport.receive('OK MOVE');
            s.transport.receive('DONE shoulder');
            return wait(10);
        })
        .then(() => {
            t.equal(resolved, false, 'DONE for another joint is ignored');
            s.transport.receive('DONE elbow');
            return p;
        })
        .then(() => {
            t.equal(resolved, true);
            finish(s);
        });
}));

test('ERR RANGE does not count as the reply', t => connected().then(s => {
    let resolved = false;
    const p = s.blocks.moveJointToAndWait({JOINT: 'elbow', ANGLE: 200}).then(() => {
        resolved = true;
    });
    return wait(10)
        .then(() => {
            s.transport.receive('ERR RANGE elbow 200 > max 160');
            s.transport.receive('DONE elbow');
            return wait(10);
        })
        .then(() => {
            t.equal(resolved, false);
            s.transport.receive('OK MOVE');
            s.transport.receive('DONE elbow');
            return p;
        })
        .then(() => {
            t.equal(resolved, true);
            finish(s);
        });
}));

test('other command blocks send the right lines', t => connected().then(s => Promise.all([
    s.blocks.setSpeed({SPEED: '50'}),
    s.blocks.gripper({OPEN_CLOSE: 'close'}),
    s.blocks.goHome(),
    s.blocks.relaxArm()
]).then(() => s.blocks.stopArm())
    .then(() => {
        t.same(s.transport.commands(), ['SPEED 125', 'GRIP CLOSE', 'HOME', 'RELAX', 'STOP']);
        return s.blocks.setSpeed({SPEED: 500});
    })
    .then(() => {
        t.equal(s.transport.commands()[5], 'SPEED 250', 'speed is capped at 100%');
        finish(s);
    })));

test('stop sign sends STOP and releases waiting blocks', t => connected().then(s => {
    const p = s.blocks.moveJointToAndWait({JOINT: 'base', ANGLE: 0});
    s.runtime.emit('PROJECT_STOP_ALL');
    return p.then(() => {
        t.equal(s.transport.commands()[1], 'STOP');
        finish(s);
    });
}));

test('reporters follow POS and DONE ALL', t => connected().then(s => {
    s.blocks.moveJointTo({JOINT: 'base', ANGLE: 45});
    t.equal(s.blocks.isMoving(), true);
    s.transport.receive('OK MOVE');
    s.transport.receive('POS 60 90 90 120');
    t.equal(s.blocks.jointAngle({JOINT: 'base'}), 60);
    t.equal(s.blocks.jointAngle({JOINT: 'gripper'}), 120);
    t.equal(s.blocks.whenMoveDone(), false);
    s.transport.receive('DONE base');
    s.transport.receive('POS 45 90 90 120');
    s.transport.receive('DONE ALL');
    t.equal(s.blocks.isMoving(), false);
    t.equal(s.blocks.jointAngle({JOINT: 'base'}), 45);
    t.equal(s.blocks.whenMoveDone(), true, 'hat fires just after DONE ALL');
    return wait(200).then(() => {
        t.equal(s.blocks.whenMoveDone(), false, 'and then turns off again');
        finish(s);
    });
}));

test('losing the link reports a connection lost error', t => connected().then(s => {
    const lost = new Promise(resolve => s.runtime.once('PERIPHERAL_CONNECTION_LOST_ERROR', resolve));
    s.transport.onDisconnect();
    return lost.then(err => {
        t.equal(err.extensionId, 'robotArm');
        t.equal(s.peripheral.isConnected(), false);
        t.equal(s.blocks.jointAngle({JOINT: 'base'}), 0);
    });
}));

test('disconnect sends BYE, closes and reports it', t => connected().then(s => {
    const gone = new Promise(resolve => s.runtime.once('PERIPHERAL_DISCONNECTED', resolve));
    s.peripheral.disconnect();
    return gone.then(() => wait(10)).then(() => {
        t.equal(s.transport.lines[s.transport.lines.length - 1], 'BYE');
        t.equal(s.transport.closed, true);
        t.equal(s.peripheral.isConnected(), false);
    });
}));

test('if the arm restarts, the extension takes control again', t => connected().then(s => {
    const before = s.transport.lines.filter(l => l === 'HELLO').length;
    s.transport.receive('READY ARM 1.0.0 JOINTS 4 NAMES base,shoulder,elbow,gripper CONTROL REMOTE NAME x');
    t.equal(s.transport.lines.filter(l => l === 'HELLO').length, before + 1);
    finish(s);
}));

test('LineSplitter joins chunks into lines', t => {
    const lines = [];
    const s = new LineSplitter(l => lines.push(l));
    s.push('REA');
    s.push('DY ARM\r\nPOS 1 2');
    s.push(' 3 4\n\nDONE ALL\n');
    t.same(lines, ['READY ARM', 'POS 1 2 3 4', 'DONE ALL']);
    t.end();
});

test('WebSocketTransport address handling', t => {
    t.equal(WebSocketTransport.toUrl('192.168.4.1'), 'ws://192.168.4.1:81/');
    t.equal(WebSocketTransport.toUrl('ws://10.0.0.5:9000'), 'ws://10.0.0.5:9000/');
    t.equal(WebSocketTransport.toUrl('wss://arm.example.org/arm'), 'wss://arm.example.org/arm');
    t.throws(() => WebSocketTransport.toUrl(''));
    const blocked = new WebSocketTransport('192.168.4.1', {WebSocket: function () {}, location: {protocol: 'https:'}});
    return blocked.open().then(
        () => t.fail('should be blocked'),
        err => t.match(err.message, /https/)
    );
});

test('SerialTransport asks only for the CP2102 and opens at 115200', t => {
    let requested = null;
    let opened = null;
    const port = {
        open: options => {
            opened = options;
            return Promise.resolve();
        },
        setSignals: () => Promise.resolve(),
        readable: null,
        writable: {getWriter: () => ({write: () => Promise.resolve(), releaseLock: () => {}})},
        close: () => Promise.resolve()
    };
    const serial = {
        requestPort: options => {
            requested = options;
            return Promise.resolve(port);
        },
        addEventListener: () => {},
        removeEventListener: () => {}
    };
    const transport = new SerialTransport({serial});
    const p = transport.open();
    t.same(requested, {filters: [{usbVendorId: 0x10C4, usbProductId: 0xEA60}]}, 'requestPort called synchronously');
    return p.then(() => {
        t.same(opened, {baudRate: 115200});
        return transport.close();
    });
});

test('BleTransport splits writes into 20-byte chunks', t => {
    const writes = [];
    const transport = new BleTransport({bluetooth: {}});
    transport._rx = {writeValueWithResponse: chunk => {
        writes.push(chunk.length);
        return Promise.resolve();
    }};
    return transport.writeLine('MOVEALL 90 90 90 90 100').then(() => {
        t.same(writes, [20, 4]);
    });
});
