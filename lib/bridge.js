'use strict';

/**
 * Connection to the ESP bridge (ESPHome) and the sequence of a meter reading via the optical interface.
 *
 * The bridge provides two things:
 *  - stream_server (TCP): transparent connection to the UART of the IR reading head (2400 baud)
 *  - a template select in the ESPHome web server that switches the character format:
 *    "8N1" to wake the meter up, "8E1" for the M-Bus communication.
 *
 * Sequence: 8N1 -> 0x55 for about 2.2 s -> wait until sent -> 8E1 -> application reset -> REQ_UD2
 * -> receive the long frame. A connection with fixed 8E1 cannot wake the meter up:
 * the parity bit sits where the meter expects the stop bit (0x55 has even parity = 0).
 */

const net = require('node:net');
const { EventEmitter } = require('node:events');
const { APP_RESET, reqUd2, findLongFrame } = require('./mbus');

/** 2400 Baud 8N1 = 240 Byte/s, 8E1 = 218 Byte/s */
const BYTES_PER_S_8N1 = 240;
const WAKE_CHUNK = 24;
/** feed data a bit faster than it is sent, so the wake-up signal has no gaps */
const WAKE_CHUNK_MS = 90;

/**
 * Timer functions of the adapter instance (js-controller clears them automatically on unload).
 *
 * @typedef {Pick<ioBroker.Adapter, 'setTimeout' | 'clearTimeout' | 'setInterval' | 'clearInterval' | 'delay'>} Timers
 */

/**
 * Fallback timers for use without an adapter (unit tests). In the adapter the instance's own
 * timer functions are passed in, so js-controller can clean them up on unload.
 */
const DEFAULT_TIMERS = /** @type {Timers} */ (
    /** @type {unknown} */ ({
        setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
        clearTimeout: t => globalThis.clearTimeout(t),
        setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
        clearInterval: t => globalThis.clearInterval(t),
        delay: ms => new Promise(r => globalThis.setTimeout(r, ms)),
    })
);

/**
 * ESPHome object ID (old URL format up to ESPHome 2026.6) from the name.
 *
 * @param {string} name - name of the entity
 * @returns {string} object_id
 */
function objectId(name) {
    return name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
}

/**
 * ESP bridge with stream_server and switchable UART format.
 */
class Bridge extends EventEmitter {
    /**
     * @param {object} opts - options
     * @param {string} opts.host - IP address or host name of the ESP
     * @param {number} opts.tcpPort - port of the stream_server
     * @param {number} opts.httpPort - port of the ESPHome web server
     * @param {string} opts.selectName - name of the "UART format" select in the ESPHome YAML
     * @param {string} [opts.httpUser] - user (web server basic auth)
     * @param {string} [opts.httpPassword] - password
     * @param {number} [opts.heartbeatMs] - interval of the heartbeat check (default 30 s)
     * @param {number} [opts.reconnectMs] - delay before a new connection attempt (default 15 s)
     * @param {{ debug: (m: string) => void, info: (m: string) => void, warn: (m: string) => void }} log - Logger
     * @param {Timers} [timers] - Timer functions, usually the adapter itself
     */
    constructor(opts, log, timers) {
        super();
        this.opts = opts;
        this.log = log;
        /** @type {Timers} */
        this.timers = timers || DEFAULT_TIMERS;
        this._startTimer = null;
        /** @type {net.Socket | null} */
        this.socket = null;
        this.connected = false;
        this.rx = Buffer.alloc(0);
        this._stopped = false;
        this._reconnectTimer = null;
        /** URL format that worked last ("name" | "objectId") */
        this._urlStyle = 'name';
        /** bridge reachable (TCP connected AND web server answers); null = not known yet */
        this.online = null;
        this._httpFails = 0;
        this._lastProblem = '';
        this._busy = false;
        this._heartbeat = null;
    }

    /**
     * Open the connection and start the heartbeat.
     */
    start() {
        this.connect();
        const ms = this.opts.heartbeatMs || 30_000;
        this._heartbeat = this.timers.setInterval(() => this._beat(), ms);
        // first check, even if the bridge is not reachable at start
        this._startTimer = this.timers.setTimeout(() => this._beat(), Math.min(ms, 5_000));
    }

    /**
     * Heartbeat: query the web server of the bridge (this does not wake up the meter).
     * After two failures in a row the bridge counts as offline; the TCP socket is then closed
     * actively, because a powered-off ESP would otherwise only be noticed after minutes (TCP keepalive).
     */
    async _beat() {
        if (this._stopped || this._busy) {
            return;
        }
        try {
            await this.getFormat();
            this._httpFails = 0;
            if (this.connected) {
                this._lastProblem = '';
            }
        } catch (e) {
            this._httpFails++;
            this._lastProblem = `web server: ${e.message}`;
            this.log.debug(`Heartbeat failed (${this._httpFails}x): ${e.message}`);
            if (this._httpFails >= 2 && this.socket) {
                this.socket.destroy();
            }
        }
        if (!this.connected && !this._lastProblem) {
            this._lastProblem = 'no TCP connection';
        }
        this._setOnline(this.connected && this._httpFails < 2);
    }

    /**
     * @param {boolean} v - reachable
     */
    _setOnline(v) {
        if (v === this.online) {
            return;
        }
        this.online = v;
        if (v) {
            this._lastProblem = '';
        }
        this.emit('online', v, v ? '' : this._lastProblem || 'not reachable');
    }

    /**
     * Open the TCP connection (and again after 15 s if it drops).
     */
    connect() {
        if (this._stopped || this.socket) {
            return;
        }
        const s = new net.Socket();
        this.socket = s;
        s.setNoDelay(true);
        s.setKeepAlive(true, 30_000);
        // do not let a connection attempt to a powered-off ESP hang for minutes
        s.setTimeout(10_000, () => {
            if (!this.connected) {
                this._lastProblem = 'TCP: timeout while connecting';
                s.destroy();
            }
        });
        s.on('connect', () => {
            s.setTimeout(0);
            this.connected = true;
            this.log.debug(`TCP connected to ${this.opts.host}:${this.opts.tcpPort}`);
            this._beat();
        });
        s.on('data', d => {
            this.rx = Buffer.concat([this.rx, d]);
            if (this.rx.length > 4096) {
                this.rx = this.rx.subarray(this.rx.length - 4096);
            }
        });
        s.on('error', e => {
            this._lastProblem = `TCP: ${e.message}`;
            this.log.debug(`TCP: ${e.message}`);
        });
        s.on('close', () => {
            const was = this.connected;
            this.connected = false;
            this.socket = null;
            if (was) {
                this.log.debug('TCP connection closed');
                if (!this._lastProblem) {
                    this._lastProblem = 'TCP connection closed';
                }
            }
            if (!this._stopped) {
                this._setOnline(false);
                this._reconnectTimer = this.timers.setTimeout(() => this.connect(), this.opts.reconnectMs || 15_000);
            }
        });
        s.connect(this.opts.tcpPort, this.opts.host);
    }

    /**
     * Close the connection.
     */
    async close() {
        this._stopped = true;
        if (this._heartbeat) {
            this.timers.clearInterval(this._heartbeat);
            this._heartbeat = null;
        }
        if (this._startTimer) {
            this.timers.clearTimeout(this._startTimer);
            this._startTimer = null;
        }
        if (this._reconnectTimer) {
            this.timers.clearTimeout(this._reconnectTimer);
            this._reconnectTimer = null;
        }
        if (this.socket) {
            this.socket.destroy();
            this.socket = null;
        }
        this.connected = false;
    }

    /**
     * @param {Buffer} data - bytes to send
     * @returns {Promise<void>}
     */
    _write(data) {
        return new Promise((resolve, reject) => {
            if (!this.socket || !this.connected) {
                reject(new Error('no connection to the bridge'));
                return;
            }
            this.socket.write(data, err => (err ? reject(err) : resolve()));
        });
    }

    /** Empty the receive buffer and return its content. */
    _takeRx() {
        const b = this.rx;
        this.rx = Buffer.alloc(0);
        return b;
    }

    /**
     * Base URL and headers for the ESPHome web server.
     *
     * @returns {{ base: string, headers: Record<string, string> }} data
     */
    _http() {
        /** @type {Record<string, string>} */
        const headers = {};
        if (this.opts.httpUser) {
            headers.Authorization = `Basic ${Buffer.from(`${this.opts.httpUser}:${this.opts.httpPassword || ''}`).toString('base64')}`;
        }
        return { base: `http://${this.opts.host}:${this.opts.httpPort}`, headers };
    }

    /**
     * Entity path in the selected URL format.
     *
     * @param {string} style - "name" (from ESPHome 2026.1) or "objectId" (up to 2026.6)
     * @returns {string} path
     */
    _selectPath(style) {
        const n = this.opts.selectName;
        return `/select/${style === 'name' ? encodeURIComponent(n) : objectId(n)}`;
    }

    /**
     * Read the current UART format from the bridge.
     *
     * @returns {Promise<string | null>} "8N1" / "8E1" or null
     */
    async getFormat() {
        const { base, headers } = this._http();
        for (const style of [this._urlStyle, this._urlStyle === 'name' ? 'objectId' : 'name']) {
            try {
                const res = await fetch(base + this._selectPath(style), { headers, signal: AbortSignal.timeout(3000) });
                if (res.status === 404) {
                    continue;
                }
                if (!res.ok) {
                    throw new Error(`HTTP ${res.status}`);
                }
                this._urlStyle = style;
                const j = /** @type {{ value?: string, state?: string }} */ (await res.json());
                return j.value || j.state || null;
            } catch (e) {
                if (e.name === 'TimeoutError') {
                    throw new Error('ESPHome web server does not answer');
                }
                throw e;
            }
        }
        throw new Error(
            `Select "${this.opts.selectName}" not found on the bridge - flash the ESP with the configuration from esphome/`,
        );
    }

    /**
     * Switch the UART format and wait until the bridge has applied it.
     *
     * @param {'8N1' | '8E1'} fmt - format
     */
    async setFormat(fmt) {
        const { base, headers } = this._http();
        let ok = false;
        for (const style of [this._urlStyle, this._urlStyle === 'name' ? 'objectId' : 'name']) {
            const res = await fetch(`${base}${this._selectPath(style)}/set?option=${fmt}`, {
                method: 'POST',
                headers,
                signal: AbortSignal.timeout(3000),
            });
            if (res.status === 404) {
                continue;
            }
            if (!res.ok) {
                throw new Error(`Switching to ${fmt}: HTTP ${res.status}`);
            }
            this._urlStyle = style;
            ok = true;
            break;
        }
        if (!ok) {
            throw new Error(
                `Select "${this.opts.selectName}" not found on the bridge - flash the ESP with the configuration from esphome/`,
            );
        }
        // the bridge applies the selection in its main loop - check shortly after
        for (let i = 0; i < 10; i++) {
            if ((await this.getFormat()) === fmt) {
                return;
            }
            await this.timers.delay(50);
        }
        throw new Error(`Bridge did not apply the format ${fmt}`);
    }

    /**
     * Read the meter.
     *
     * @param {object} p - parameters
     * @param {number} p.wakeupMs - duration of the wake-up signal
     * @param {number} p.pauseMs - pause after switching to 8E1
     * @param {boolean} p.appReset - send an application reset before REQ_UD2
     * @param {number} p.timeoutMs - time to wait for the answer
     * @param {(m: string) => void} [p.trace] - sequence log (debug)
     * @returns {Promise<Buffer>} Long Frame
     */
    async readMeter(p) {
        const trace = p.trace || (() => {});
        if (!this.connected) {
            throw new Error('no connection to the bridge');
        }
        this._busy = true;
        try {
            // 1. wake up with 8N1
            await this.setFormat('8N1');
            const total = Math.ceil((p.wakeupMs / 1000) * BYTES_PER_S_8N1);
            trace(`Wake-up: ${total} x 0x55 (8N1)`);
            const t0 = Date.now();
            const chunk = Buffer.alloc(WAKE_CHUNK, 0x55);
            for (let sent = 0; sent < total; sent += WAKE_CHUNK) {
                await this._write(sent + WAKE_CHUNK <= total ? chunk : chunk.subarray(0, total - sent));
                const due = t0 + ((sent + WAKE_CHUNK) / WAKE_CHUNK) * WAKE_CHUNK_MS;
                await this.timers.delay(Math.max(0, due - Date.now()));
            }
            // wait until the UART has sent everything (switching discards bytes not sent yet)
            const drained = t0 + (total / BYTES_PER_S_8N1) * 1000 + 150;
            await this.timers.delay(Math.max(0, drained - Date.now()));

            // 2. switch to 8E1
            await this.setFormat('8E1');
            await this.timers.delay(p.pauseMs);
            const echo = this._takeRx();
            trace(`8E1 active after ${Date.now() - t0} ms (${echo.length} byte echo discarded)`);

            // 3. Application Reset
            if (p.appReset) {
                await this._write(APP_RESET);
                await this.timers.delay(300);
                const ack = this._takeRx();
                trace(
                    `Application reset: ${ack.includes(0xe5) ? 'E5 received' : `no acknowledgement (${ack.length} byte)`}`,
                );
            }

            // 4. REQ_UD2 and collect the answer
            await this._write(reqUd2());
            const until = Date.now() + p.timeoutMs;
            while (Date.now() < until) {
                await this.timers.delay(50);
                const r = findLongFrame(this.rx);
                if (r.status === 'ok') {
                    const frame = Buffer.from(r.frame);
                    this._takeRx();
                    trace(`Answer: ${frame.length} byte after ${Date.now() - t0} ms`);
                    this._httpFails = 0;
                    return frame;
                }
            }
            const got = this._takeRx();
            throw new Error(
                got.length
                    ? `incomplete or invalid answer (${got.length} byte: ${got.toString('hex').slice(0, 80)})`
                    : 'no answer from the meter (is the reading head placed correctly?)',
            );
        } finally {
            // always leave the bridge in M-Bus format
            try {
                if ((await this.getFormat()) !== '8E1') {
                    await this.setFormat('8E1');
                }
            } catch (e) {
                this.log.debug(`Switching back to 8E1: ${e.message}`);
            }
            this._busy = false;
        }
    }
}

module.exports = { Bridge, objectId };
