'use strict';

const assert = require('node:assert');
const { findLongFrame, parseLongFrame, reqUd2, bcd, int, statusText } = require('../lib/mbus');
const { MODELS, convert, findValue, isIgnored } = require('../lib/models');
const { Bridge, objectId } = require('../lib/bridge');
const { Statistics } = require('../lib/statistics');
const { lookup, LANGUAGES } = require('../lib/i18n');
const { startSimulator, FRAME_HEX } = require('./simulator');

const frame = Buffer.from(FRAME_HEX, 'hex');

describe('M-Bus telegrams', () => {
    it('REQ_UD2 to 0xFE', () => {
        assert.strictEqual(reqUd2().toString('hex'), '105bfe5916');
    });
    it('finds the long frame behind echo and E5', () => {
        const r = findLongFrame(Buffer.concat([Buffer.from([0x55, 0x55, 0xe5]), frame]));
        assert.strictEqual(r.status, 'ok');
        assert.strictEqual(r.start, 3);
        assert.strictEqual(findLongFrame(frame.subarray(0, 40)).status, 'incomplete');
        const bad = Buffer.from(frame);
        bad[30] ^= 1;
        assert.notStrictEqual(findLongFrame(bad).status, 'ok');
    });
    it('BCD, integers, status', () => {
        assert.strictEqual(bcd(Buffer.from([0x25, 0x28, 0x81, 0x26])), 26812825);
        assert.strictEqual(bcd(Buffer.from([0x12, 0xf0])), -12);
        assert.ok(Number.isNaN(bcd(Buffer.from([0x1a]))));
        assert.strictEqual(int(Buffer.from([0xff, 0xff])), -1);
        assert.strictEqual(int(Buffer.from([0x6d, 0x05, 0x00, 0x00])), 1389);
        assert.strictEqual(statusText(0), 'OK');
        assert.strictEqual(statusText(0x04), 'Battery low');
    });
    it('decodes the telegram of an UltraLite PRO', () => {
        const tg = parseLongFrame(frame);
        assert.strictEqual(tg.header.id, '26812825');
        assert.strictEqual(tg.header.manufacturer, 'ITR');
        assert.strictEqual(tg.header.mediumText, 'Heat (return)');
        assert.strictEqual(tg.header.access, 0x77);
        const q = Object.fromEntries(tg.records.map(r => [r.quantity, r]));
        assert.strictEqual(q.energy.value, 1389000);
        assert.strictEqual(q.energy.unit, 'Wh');
        assert.strictEqual(q.volume.value, 591.95);
        assert.strictEqual(q.volumeFlow.value, 0.683);
        assert.strictEqual(q.flowTemperature.value, 32.3);
        assert.strictEqual(q.returnTemperature.value, 32.3);
        assert.strictEqual(q.temperatureDifference.value, 0.01);
        assert.strictEqual(q.operatingTime.value, 76);
        assert.strictEqual(q.operatingTime.unit, 'd');
        assert.strictEqual(q.fabricationNumber.value, '26812825');
        assert.strictEqual(q.firmwareVersion.value, 8);
        assert.strictEqual(q.softwareVersion.value, 11);
        assert.strictEqual(q.dateTime.value, '2026-11-16 22:12');
        assert.strictEqual(q.dateTime.time, new Date(2026, 10, 16, 22, 12).getTime());
    });
});

describe('Model UltraLite PRO', () => {
    const m = MODELS[0];
    it('maps all data records and converts them', () => {
        const tg = parseLongFrame(frame);
        const out = {};
        for (const r of tg.records) {
            const d = findValue(m, r);
            assert.ok(d || isIgnored(m, r), `ohne Zuordnung: ${r.raw}`);
            if (d && typeof r.value === 'number') {
                out[d.state] = convert(r.value, r.unit, d.unit);
            }
        }
        assert.strictEqual(out.Energie, 1389);
        assert.strictEqual(out.Volumen, 591.95);
        assert.strictEqual(out.Durchfluss, 683);
        assert.strictEqual(out.Leistung, 0);
        assert.strictEqual(out.Betriebszeit, 76);
    });
    it('unique states', () => {
        const s = m.values.map(v => v.state);
        assert.strictEqual(new Set(s).size, s.length);
    });
    it('conversion MWh/W/J', () => {
        assert.strictEqual(convert(2500, 'W', 'kW'), 2.5);
        assert.strictEqual(convert(1, 'm³/h', 'l/h'), 1000);
        assert.strictEqual(convert(5, 'bar', 'kW'), null);
    });
});

describe('ESPHome object ID', () => {
    it('old URL format', () => {
        assert.strictEqual(objectId('UART Format'), 'uart_format');
        assert.strictEqual(objectId('WMZ UART-Format'), 'wmz_uart_format');
    });
});

describe('Bridge against the simulator', function () {
    this.timeout(20_000);
    const log = { debug: () => {}, info: () => {}, warn: () => {} };

    /**
     * @param {boolean} legacy - old URL format
     */
    async function run(legacy) {
        const sim = await startSimulator({
            tcpPort: 15700 + (legacy ? 1 : 0),
            httpPort: 15710 + (legacy ? 1 : 0),
            legacyUrls: legacy,
        });
        const b = new Bridge(
            {
                host: '127.0.0.1',
                tcpPort: 15700 + (legacy ? 1 : 0),
                httpPort: 15710 + (legacy ? 1 : 0),
                selectName: 'UART Format',
            },
            log,
        );
        try {
            b.connect();
            for (let i = 0; i < 40 && !b.connected; i++) {
                await new Promise(r => setTimeout(r, 25));
            }
            assert.ok(b.connected, 'TCP verbunden');
            const steps = [];
            const f = await b.readMeter({
                wakeupMs: 2200,
                pauseMs: 50,
                appReset: true,
                timeoutMs: 2000,
                trace: m => steps.push(m),
            });
            assert.strictEqual(f.toString('hex').toUpperCase(), FRAME_HEX);
            assert.deepStrictEqual(sim.state.formatLog, ['8N1', '8E1']);
            assert.strictEqual(sim.state.format, '8E1');
            assert.ok(
                steps.some(s => s.includes('E5 received')),
                steps.join(' | '),
            );
        } finally {
            await b.close();
            sim.close();
        }
    }

    it('reads the meter (name URLs from ESPHome 2026.1)', () => run(false));
    it('reads the meter (old object_id URLs)', () => run(true));

    it('without wake-up in 8N1 the meter does not answer, the format stays 8E1', async () => {
        const sim = await startSimulator({ tcpPort: 15702, httpPort: 15712 });
        const b = new Bridge({ host: '127.0.0.1', tcpPort: 15702, httpPort: 15712, selectName: 'UART Format' }, log);
        try {
            b.connect();
            for (let i = 0; i < 40 && !b.connected; i++) {
                await new Promise(r => setTimeout(r, 25));
            }
            await assert.rejects(
                b.readMeter({ wakeupMs: 500, pauseMs: 10, appReset: true, timeoutMs: 1000 }),
                /no answer/,
            );
            assert.strictEqual(sim.state.format, '8E1');
        } finally {
            await b.close();
            sim.close();
        }
    });
});

describe('Reachability of the bridge', function () {
    this.timeout(20_000);
    const log = { debug: () => {}, info: () => {}, warn: () => {} };
    const wait = ms => new Promise(r => setTimeout(r, ms));

    /**
     * Wait for an online event.
     *
     * @param {import('../lib/bridge').Bridge} b - Bridge
     * @param {boolean} want - expected state
     * @returns {Promise<string>} reason
     */
    function next(b, want) {
        return new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error(`no online=${want}`)), 8_000);
            const h = (ok, reason) => {
                if (ok === want) {
                    clearTimeout(t);
                    b.off('online', h);
                    resolve(reason);
                }
            };
            b.on('online', h);
        });
    }

    it('detects failure and recovery (TCP closed)', async () => {
        let sim = await startSimulator({ tcpPort: 15720, httpPort: 15721 });
        const b = new Bridge(
            {
                host: '127.0.0.1',
                tcpPort: 15720,
                httpPort: 15721,
                selectName: 'UART Format',
                heartbeatMs: 200,
                reconnectMs: 200,
            },
            log,
        );
        try {
            const up = next(b, true);
            b.start();
            await up;
            assert.strictEqual(b.online, true);
            const down = next(b, false);
            sim.close();
            assert.match(await down, /TCP/);
            await wait(300);
            const back = next(b, true);
            sim = await startSimulator({ tcpPort: 15720, httpPort: 15721 });
            await back;
        } finally {
            await b.close();
            sim.close();
        }
    });

    it('detects a hanging ESP (TCP open, web server does not answer)', async () => {
        const sim = await startSimulator({ tcpPort: 15722, httpPort: 15723 });
        const b = new Bridge(
            {
                host: '127.0.0.1',
                tcpPort: 15722,
                httpPort: 15723,
                selectName: 'UART Format',
                heartbeatMs: 200,
                reconnectMs: 5_000,
            },
            log,
        );
        try {
            const up = next(b, true);
            b.start();
            await up;
            const down = next(b, false);
            sim.closeHttp();
            assert.match(await down, /web server/);
            await wait(100);
            assert.strictEqual(b.connected, false, 'TCP socket is closed actively');
        } finally {
            await b.close();
            sim.close();
        }
    });

    it('reports offline when the bridge is not reachable at start', async () => {
        const b = new Bridge(
            {
                host: '127.0.0.1',
                tcpPort: 15724,
                httpPort: 15725,
                selectName: 'UART Format',
                heartbeatMs: 200,
                reconnectMs: 200,
            },
            log,
        );
        try {
            const down = next(b, false);
            b.start();
            await down;
            assert.strictEqual(b.online, false);
        } finally {
            await b.close();
        }
    });
});

describe('Heat statistics', () => {
    it('today/yesterday', () => {
        const out = {};
        const s = new Statistics((rel, val) => (out[rel] = val));
        s.onCounter('heat', 1000);
        s.update(new Date(2026, 10, 30, 23, 0).getTime());
        s.onCounter('heat', 1012.5);
        s.update(new Date(2026, 10, 30, 23, 59).getTime());
        assert.strictEqual(out['Verbrauch.Waerme_heute'], 12.5);
        s.onCounter('heat', 1013);
        s.update(new Date(2026, 11, 1, 0, 1).getTime());
        assert.strictEqual(out['Verbrauch.Waerme_gestern'], 13);
        assert.strictEqual(out['Verbrauch.Waerme_Vormonat'], 13);
        assert.strictEqual(out['Verbrauch.Waerme_heute'], 0);
    });
});

describe('Translations of object names', () => {
    it('every object name has all languages', () => {
        /** @type {string[]} */
        const names = MODELS.flatMap(m => m.values.map(v => v.name));
        const stats = new Statistics((_rel, _val, name) => names.push(name));
        stats.onCounter('heat', 10);
        stats.update(Date.UTC(2026, 0, 15, 12));
        names.push(
            'Device',
            'Consumption',
            'Internal',
            'Further data records',
            'Control',
            'Identification number (telegram header)',
            'Manufacturer code',
            'Medium',
            'Device version',
            'Meter status',
            'Status byte (telegram header)',
            'Access counter',
            'Selected model',
            'Last reading successful',
            'Time of the last reading',
            'Time of the last successful reading',
            'Last error',
            'Readings since installation',
            'Failed readings since installation',
            'Duration of the last reading',
            'Current polling mode (normal/schnell = fast)',
            'Current polling interval',
            'Next scheduled reading',
            'Last telegram (hex)',
            'Bridge unreachable since (empty = reachable)',
            'Reason why the bridge is unreachable',
            'Read the meter now',
            'Measuring phase: allow fast polling',
            'Request fast polling (e.g. while the heat pump is running)',
        );
        const missing = [];
        for (const name of new Set(names)) {
            const t = lookup(name);
            for (const lang of LANGUAGES) {
                if (!t || !t[lang]) {
                    missing.push(`${name} (${lang})`);
                }
            }
        }
        assert.deepStrictEqual(missing, []);
    });
});

describe('Names of versions before 0.4.0', () => {
    it('every old German name maps to a translated English name', () => {
        /** @type {Record<string, string>} */
        const legacy = require('../lib/legacy-names.json');
        const missing = Object.entries(legacy).filter(([, en]) => !lookup(en));
        assert.deepStrictEqual(missing, []);
    });
});
