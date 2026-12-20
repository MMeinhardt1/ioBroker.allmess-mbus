'use strict';

/*
 * ioBroker.allmess-mbus
 * Allmess heat meters via the optical M-Bus interface and an ESP bridge (ESPHome).
 */

const utils = require('@iobroker/adapter-core');
const { Bridge } = require('./lib/bridge');
const { parseLongFrame } = require('./lib/mbus');
const { getModel, convert, findValue, isIgnored } = require('./lib/models');
const { Statistics } = require('./lib/statistics');
const { translateName } = require('./lib/i18n');

/** German names of versions before 0.4.0 -> English names, used once by _migrateNames() */
const LEGACY_NAMES = /** @type {Record<string, string>} */ (require('./lib/legacy-names.json'));

/** English names of the folders (IDs stay German for compatibility) */
const FOLDER_NAMES = /** @type {Record<string, string>} */ ({
    Geraet: 'Device',
    Verbrauch: 'Consumption',
    'Verbrauch.Intern': 'Internal',
    Weitere: 'Further data records',
    control: 'Control',
});

/**
 * Check an IPv4 address or host name (same rule as the validator in admin/jsonConfig.json).
 *
 * @param {string} host - cleaned-up host
 * @returns {boolean} true if usable
 */
function isValidHost(host) {
    const ipv4 = /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
    const name =
        /^(?=.{1,253}$)(?!\d+(\.\d+)*$)([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
    return ipv4.test(host) || name.test(host);
}

/**
 * "True" in the sense of a trigger: true, number > 0, "true"/"on"/"1".
 *
 * @param {ioBroker.StateValue} v - value
 * @returns {boolean} active
 */
function truthy(v) {
    if (typeof v === 'number') {
        return v > 0;
    }
    if (typeof v === 'string') {
        return ['true', 'on', '1', 'ein'].includes(v.trim().toLowerCase());
    }
    return v === true;
}

const SCHEDULER_MS = 5_000;
const FIRST_READ_DELAY_MS = 10_000;
const MIN_INTERVAL_S = 15;

/**
 * Adapter for Allmess heat meters.
 */
class AllmessMbus extends utils.Adapter {
    /**
     * @param {Partial<utils.AdapterOptions>} [options] - adapter options
     */
    constructor(options) {
        super({ ...options, name: 'allmess-mbus' });
        /** @type {Bridge | null} */
        this.bridge = null;
        /** @type {import('./lib/models/types').ModelDef | undefined} */
        this.model = undefined;
        /** @type {Statistics | null} */
        this.stats = null;
        this._stopped = false;
        this._busy = false;
        this._timer = null;
        this._lastStart = 0;
        this._nextDue = 0;
        this._trigger = false;
        this._last = new Map();
        this._objects = new Map();
        /** unknown data records that were already reported */
        this._reportedUnknown = new Set();
        this._counters = { reads: 0, failures: 0, consecutive: 0 };
        this._offlineSince = 0;

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    /**
     * The adapter has started.
     */
    async onReady() {
        const cfg = this.config;
        cfg.host = String(cfg.host || '')
            .trim()
            .replace(/^[a-z]+:\/\//i, '')
            .replace(/^[\s,;]+|[\s,;/]+$/g, '');
        await this.setStateAsync('info.connection', { val: false, ack: true });
        this.model = getModel(cfg.model);
        if (!this.model) {
            this.log.error(`Unknown model "${cfg.model}" - please select a model in the instance settings`);
            return;
        }
        if (!isValidHost(cfg.host)) {
            this.log.warn(
                cfg.host
                    ? `Invalid IP address / host name "${cfg.host}" – please check the instance configuration`
                    : 'No IP address configured – please configure the instance',
            );
            return;
        }
        this.log.info(`Model: ${this.model.label}`);

        await this._createObjects();
        await this._migrateNames();

        this.stats = new Statistics((rel, val, name, unit, role) => this._put(rel, val, { name, unit, role }));
        await this._restoreStatistics();
        await this._restoreCounters();

        await this.subscribeStatesAsync('control.*');
        if (cfg.fastTriggerState) {
            await this.subscribeForeignStatesAsync(cfg.fastTriggerState);
            try {
                const st = await this.getForeignStateAsync(cfg.fastTriggerState);
                this._trigger = !!st && truthy(st.val);
            } catch (e) {
                this.log.warn(`Trigger ${cfg.fastTriggerState}: ${e.message}`);
            }
        }

        this.bridge = new Bridge(
            {
                host: cfg.host,
                tcpPort: Number(cfg.tcpPort) || 8888,
                httpPort: Number(cfg.httpPort) || 80,
                selectName: String(cfg.selectName || 'UART Format').trim(),
                httpUser: cfg.httpUser || '',
                httpPassword: cfg.httpPassword || '',
            },
            this.log,
            this,
        );
        this.bridge.on('online', (ok, reason) => this._onBridgeOnline(ok, reason));
        this.bridge.start();

        this._nextDue = Date.now() + FIRST_READ_DELAY_MS;
        await this._updateMode();
        this._timer = this.setInterval(() => this._checkDue(), SCHEDULER_MS);
    }

    /**
     * Create the states.
     */
    async _createObjects() {
        for (const v of this.model.values) {
            await this._ensureObject(v.state, {
                name: v.name,
                type: v.type === 'string' ? 'string' : 'number',
                role: v.role,
                unit: v.unit,
                read: true,
                write: false,
            });
        }
        /** @type {[string, string, ioBroker.CommonType, string, string?][]} */
        const meta = [
            ['Geraet.Identnummer', 'Identification number (telegram header)', 'string', 'info.serial'],
            ['Geraet.Hersteller', 'Manufacturer code', 'string', 'info.manufacturer'],
            ['Geraet.Medium', 'Medium', 'string', 'text'],
            ['Geraet.Version', 'Device version', 'number', 'value'],
            ['Geraet.Status', 'Meter status', 'string', 'text'],
            ['Geraet.Statusbyte', 'Status byte (telegram header)', 'number', 'value'],
            ['Geraet.Zugriffszaehler', 'Access counter', 'number', 'value'],
            ['info.model', 'Selected model', 'string', 'info.name'],
            ['info.readOk', 'Last reading successful', 'boolean', 'indicator'],
            ['info.lastRead', 'Time of the last reading', 'number', 'date'],
            ['info.lastSuccess', 'Time of the last successful reading', 'number', 'date'],
            ['info.lastError', 'Last error', 'string', 'text'],
            ['info.reads', 'Readings since installation', 'number', 'value'],
            ['info.failures', 'Failed readings since installation', 'number', 'value'],
            ['info.cycleMs', 'Duration of the last reading', 'number', 'value', 'ms'],
            ['info.mode', 'Current polling mode (normal/schnell = fast)', 'string', 'text'],
            ['info.intervalS', 'Current polling interval', 'number', 'value.interval', 's'],
            ['info.nextRead', 'Next scheduled reading', 'number', 'date'],
            ['info.rawFrame', 'Last telegram (hex)', 'string', 'text'],
            ['info.offlineSince', 'Bridge unreachable since (empty = reachable)', 'number', 'date'],
            ['info.offlineReason', 'Reason why the bridge is unreachable', 'string', 'text'],
        ];
        for (const [id, name, type, role, unit] of meta) {
            await this._ensureObject(id, { name, type, role, unit, read: true, write: false });
        }
        await this._ensureObject('control.auslesen', {
            name: 'Read the meter now',
            type: 'boolean',
            role: 'button',
            read: false,
            write: true,
        });
        await this._ensureObject('control.messphase', {
            name: 'Measuring phase: allow fast polling',
            type: 'boolean',
            role: 'switch.enable',
            read: true,
            write: true,
            def: false,
        });
        await this._ensureObject('control.schnellabfrage', {
            name: 'Request fast polling (e.g. while the heat pump is running)',
            type: 'boolean',
            role: 'switch',
            read: true,
            write: true,
            def: false,
        });
        await this.setStateAsync('info.model', { val: this.model.label, ack: true });
    }

    /**
     * Versions before 0.4.0 created objects with German names (plain strings). Replace them once with the
     * English name translated into all languages. Names that are already translated or were changed by the
     * user are not touched.
     */
    async _migrateNames() {
        const prefix = `${this.namespace}.`;
        const list = await this.getObjectListAsync({ startkey: prefix, endkey: `${prefix}\u9999` });
        let count = 0;
        for (const row of list.rows) {
            const obj = row.value;
            const name = obj && obj.common ? obj.common.name : undefined;
            if (typeof name !== 'string') {
                continue;
            }
            const rel = row.id.slice(prefix.length);
            const en = (obj.type === 'folder' && FOLDER_NAMES[rel]) || LEGACY_NAMES[name] || name;
            const translated = translateName(en);
            if (translated === name) {
                continue;
            }
            await this.extendObjectAsync(rel, { common: { name: translated } });
            count++;
        }
        if (count) {
            this.log.info(`Translated the names of ${count} existing objects`);
        }
    }

    /**
     * Create or update an object (and missing folders above it), once per ID and start.
     *
     * @param {string} id - relative ID
     * @param {Partial<ioBroker.StateCommon>} common - common
     * @returns {Promise<void>}
     */
    _ensureObject(id, common) {
        let p = this._objects.get(id);
        if (!p) {
            p = (async () => {
                const parts = id.split('.');
                for (let i = 1; i < parts.length; i++) {
                    const fid = parts.slice(0, i).join('.');
                    if (fid === 'info' || this._objects.has(`#${fid}`)) {
                        continue;
                    }
                    this._objects.set(`#${fid}`, Promise.resolve());
                    await this.extendObjectAsync(fid, {
                        type: 'folder',
                        common: { name: translateName(FOLDER_NAMES[fid] || parts[i - 1]) },
                        native: {},
                    });
                }
                const c = { ...common };
                if (c.name !== undefined) {
                    c.name = translateName(c.name);
                }
                if (!c.unit) {
                    delete c.unit;
                }
                await this.extendObjectAsync(id, {
                    type: 'state',
                    common: /** @type {ioBroker.StateCommon} */ (c),
                    native: {},
                });
            })();
            this._objects.set(id, p);
        }
        return p;
    }

    /**
     * Write a calculated value (creating the object if needed), only when it changed.
     *
     * @param {string} rel - relative ID
     * @param {ioBroker.StateValue} val - value
     * @param {{ name: string, unit?: string, role?: string }} meta - description
     */
    _put(rel, val, meta) {
        if (this._last.get(rel) === val) {
            return;
        }
        this._last.set(rel, val);
        const type = typeof val === 'number' ? 'number' : typeof val === 'boolean' ? 'boolean' : 'string';
        this._ensureObject(rel, {
            name: meta.name,
            type,
            role: meta.role || 'value',
            unit: meta.unit,
            read: true,
            write: false,
        })
            .then(() => this.setStateAsync(rel, { val, ack: true }))
            .catch(e => this.log.warn(`State ${rel}: ${e.message}`));
    }

    /**
     * Write the value of an existing state. Measured values are written on every reading
     * (even when unchanged), so the timestamp shows the last reading.
     *
     * @param {string} rel - relative ID
     * @param {ioBroker.StateValue} val - value
     */
    _set(rel, val) {
        this._last.set(rel, val);
        this.setStateAsync(rel, { val, ack: true }).catch(e => this.log.warn(`State ${rel}: ${e.message}`));
    }

    /**
     * The reachability of the bridge changed: set the states and log it once.
     *
     * @param {boolean} ok - reachable
     * @param {string} reason - reason (only when offline)
     */
    _onBridgeOnline(ok, reason) {
        const host = `${this.config.host}`;
        this.setState('info.connection', { val: ok, ack: true });
        if (ok) {
            const since = this._offlineSince;
            this._offlineSince = 0;
            this._set('info.offlineSince', null);
            this._set('info.offlineReason', '');
            if (since) {
                const min = Math.round((Date.now() - since) / 60_000);
                this.log.info(`Bridge ${host} reachable again (was offline for ${min} min)`);
            } else {
                this.log.info(`Bridge ${host} reachable`);
            }
            return;
        }
        this._offlineSince = Date.now();
        this._set('info.offlineSince', this._offlineSince);
        this._set('info.offlineReason', reason);
        this.log.warn(`Bridge ${host} not reachable: ${reason}`);
    }

    /**
     * Read the start values of the consumption statistics from the own states.
     */
    async _restoreStatistics() {
        try {
            const states = await this.getStatesAsync('Verbrauch.Intern.*');
            /** @type {Record<string, ioBroker.StateValue>} */
            const rel = {};
            for (const [id, st] of Object.entries(states || {})) {
                if (st) {
                    rel[id.slice(this.namespace.length + 1)] = st.val;
                }
            }
            this.stats.restore(rel);
        } catch (e) {
            this.log.warn(`Could not restore the consumption values: ${e.message}`);
        }
    }

    /**
     * Take over the counters (readings/failures) from the states.
     */
    async _restoreCounters() {
        for (const [id, key] of [
            ['info.reads', 'reads'],
            ['info.failures', 'failures'],
        ]) {
            const st = await this.getStateAsync(id);
            if (st && typeof st.val === 'number') {
                this._counters[key] = st.val;
            }
        }
    }

    /**
     * Fast polling active? (measuring phase enabled AND requested, by state or trigger)
     *
     * @returns {Promise<boolean>} fast
     */
    async _isFast() {
        const phase = await this.getStateAsync('control.messphase');
        if (!phase || !phase.val) {
            return false;
        }
        const req = await this.getStateAsync('control.schnellabfrage');
        return (!!req && !!req.val) || this._trigger;
    }

    /**
     * Determine the interval, set the info states and bring the next reading forward if needed.
     */
    async _updateMode() {
        const fast = await this._isFast();
        const normal = Math.max(MIN_INTERVAL_S, Number(this.config.intervalNormal) || 1800);
        const quick = Math.max(MIN_INTERVAL_S, Number(this.config.intervalFast) || 60);
        const intervalS = fast ? Math.min(quick, normal) : normal;
        const mode = fast ? 'schnell' : 'normal';
        if (this._last.get('info.mode') !== mode) {
            this.log.info(`Polling interval: ${mode} (${intervalS} s)`);
        }
        this._set('info.mode', mode);
        this._set('info.intervalS', intervalS);
        if (this._lastStart) {
            this._nextDue = this._lastStart + intervalS * 1000;
        }
        this._set('info.nextRead', this._nextDue);
    }

    /**
     * Check whether a reading is due.
     */
    _checkDue() {
        if (this._stopped || this._busy || !this.bridge || !this.bridge.online) {
            return;
        }
        if (Date.now() >= this._nextDue) {
            this._read().catch(e => this.log.error(`Reading: ${e.message}`));
        }
    }

    /**
     * One reading.
     */
    async _read() {
        if (this._busy) {
            this.log.info('A reading is already running');
            return;
        }
        this._busy = true;
        const t0 = Date.now();
        this._lastStart = t0;
        await this._updateMode();
        const cfg = this.config;
        try {
            const frame = await this.bridge.readMeter({
                wakeupMs: Math.max(500, Number(cfg.wakeupMs) || 2200),
                pauseMs: Math.max(0, Number(cfg.pauseMs ?? 100)),
                appReset: cfg.appReset !== false && this.model.appReset,
                timeoutMs: Math.max(1000, Number(cfg.responseTimeoutMs) || 3000),
                trace: m => this.log.debug(m),
            });
            const hex = frame.toString('hex').toUpperCase();
            if (cfg.logRawFrames) {
                this.log.info(`Telegramm: ${hex}`);
            }
            this._set('info.rawFrame', hex);
            this._handleTelegram(parseLongFrame(frame));
            this._counters.consecutive = 0;
            this._set('info.readOk', true);
            this._set('info.lastSuccess', Date.now());
            this._set('info.lastError', '');
        } catch (e) {
            this._counters.failures++;
            this._counters.consecutive++;
            this._set('info.failures', this._counters.failures);
            this._set('info.readOk', false);
            this._set('info.lastError', e.message);
            // first errors only as info, from the third one in a row as warning
            if (this._counters.consecutive >= 3) {
                this.log.warn(`Reading failed (${this._counters.consecutive}x in a row): ${e.message}`);
            } else {
                this.log.info(`Reading failed: ${e.message}`);
            }
        } finally {
            this._counters.reads++;
            this._set('info.reads', this._counters.reads);
            this._set('info.lastRead', t0);
            this._set('info.cycleMs', Date.now() - t0);
            this._busy = false;
            await this._updateMode();
        }
    }

    /**
     * Write a decoded telegram into the states.
     *
     * @param {import('./lib/models/types').MbusTelegram} tg - telegram
     */
    _handleTelegram(tg) {
        const h = tg.header;
        if (h) {
            this._set('Geraet.Identnummer', h.id);
            this._set('Geraet.Hersteller', h.manufacturer);
            this._set('Geraet.Medium', h.mediumText);
            this._set('Geraet.Version', h.version);
            this._set('Geraet.Status', h.statusText);
            this._set('Geraet.Statusbyte', h.status);
            this._set('Geraet.Zugriffszaehler', h.access);
            if (h.status & 0x04 && this._last.get('#battery') !== true) {
                this.log.warn('The meter reports: battery low');
            }
            this._last.set('#battery', !!(h.status & 0x04));
        }
        let n = 0;
        for (const rec of tg.records) {
            const def = findValue(this.model, rec);
            if (def) {
                const val = this._valueFor(def, rec);
                if (val !== null) {
                    this._set(def.state, val);
                    n++;
                    if (def.counter && typeof val === 'number') {
                        this.stats.onCounter('heat', val);
                    }
                }
                continue;
            }
            if (isIgnored(this.model, rec) || rec.quantity === 'manufacturerSpecific') {
                continue;
            }
            if (!this._reportedUnknown.has(rec.key)) {
                this._reportedUnknown.add(rec.key);
                this.log.info(
                    `Data record without mapping: ${rec.raw} (${rec.quantity}, storage ${rec.storage}, tariff ${rec.tariff}, value ${rec.value}${rec.unit ? ` ${rec.unit}` : ''})`,
                );
            }
            if (this.config.createUnknownRecords && rec.value !== null) {
                const unit = rec.unit || undefined;
                this._put(`Weitere.${rec.key}`, rec.value, {
                    name: `${rec.quantity}${rec.storage ? ` (storage ${rec.storage})` : ''}${rec.tariff ? ` (tariff ${rec.tariff})` : ''}`,
                    unit,
                    role: 'value',
                });
            }
        }
        this.stats.update();
        this.log.debug(`Reading ok: ${n} values, meter ${h ? h.id : '?'}`);
    }

    /**
     * Calculate the value for a definition from the data record.
     *
     * @param {import('./lib/models/types').ValueDef} def - definition
     * @param {import('./lib/models/types').MbusRecord} rec - data record
     * @returns {ioBroker.StateValue} value (null = not usable)
     */
    _valueFor(def, rec) {
        if (def.type === 'time') {
            return rec.time ?? null;
        }
        if (def.type === 'string') {
            return rec.value === null ? null : String(rec.value);
        }
        if (typeof rec.value !== 'number') {
            return null;
        }
        const v = convert(rec.value, rec.unit, def.unit);
        if (v === null) {
            if (!this._reportedUnknown.has(`unit:${def.state}`)) {
                this._reportedUnknown.add(`unit:${def.state}`);
                this.log.warn(`${def.state}: no conversion from ${rec.unit} to ${def.unit}`);
            }
            return null;
        }
        const d = def.decimals ?? 3;
        return Math.round(v * 10 ** d) / 10 ** d;
    }

    /**
     * @param {string} id - state ID
     * @param {ioBroker.State | null | undefined} state - state
     */
    async onStateChange(id, state) {
        if (!state) {
            return;
        }
        if (id === this.config.fastTriggerState) {
            const t = truthy(state.val);
            if (t !== this._trigger) {
                this._trigger = t;
                this.log.debug(`Trigger ${id}: ${t ? 'active' : 'inactive'}`);
                await this._onModeInput();
            }
            return;
        }
        if (state.ack || !id.startsWith(`${this.namespace}.control.`)) {
            return;
        }
        const rel = id.slice(this.namespace.length + 1);
        if (rel === 'control.auslesen') {
            await this.setStateAsync(rel, { val: false, ack: true });
            if (state.val) {
                if (this._busy) {
                    this.log.info('A reading is already running');
                } else if (!this.bridge || !this.bridge.online) {
                    this.log.warn('Reading not possible: no connection to the bridge');
                } else {
                    this._read().catch(e => this.log.error(`Reading: ${e.message}`));
                }
            }
            return;
        }
        if (rel === 'control.messphase' || rel === 'control.schnellabfrage') {
            await this.setStateAsync(rel, { val: truthy(state.val), ack: true });
            await this._onModeInput();
        }
    }

    /**
     * Measuring phase/fast polling changed: determine the interval again.
     */
    async _onModeInput() {
        await this._updateMode();
        this._checkDue();
    }

    /**
     * @param {() => void} callback - callback
     */
    async onUnload(callback) {
        this._stopped = true;
        try {
            if (this._timer) {
                this.clearInterval(this._timer);
            }
            if (this.bridge) {
                await this.bridge.close();
            }
            await this.setStateAsync('info.connection', { val: false, ack: true });
        } catch {
            // ignore
        } finally {
            callback();
        }
    }
}

if (require.main !== module) {
    module.exports = options => new AllmessMbus(options);
} else {
    new AllmessMbus();
}
