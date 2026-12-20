'use strict';

/**
 * Consumption from the meter readings: today/yesterday, month/previous month, year/previous year.
 * The meter readings at the start of each period are stored in states, so a restart of the adapter
 * does not interrupt the values. (Taken from ioBroker.siemens-power, the kinds of meter are configurable.)
 *
 * The class does not know ioBroker: all output goes through put(). This keeps it testable.
 * State IDs stay German for compatibility; names are English and translated by the adapter.
 */

const PERIODS = [
    { id: 'Tag', cur: 'heute', prev: 'gestern', key: d => ymd(d), unit: 'day', txt: ['today', 'yesterday'] },
    {
        id: 'Monat',
        cur: 'Monat',
        prev: 'Vormonat',
        key: d => ymd(d).slice(0, 7),
        unit: 'month',
        txt: ['current month', 'previous month'],
    },
    {
        id: 'Jahr',
        cur: 'Jahr',
        prev: 'Vorjahr',
        key: d => ymd(d).slice(0, 4),
        unit: 'year',
        txt: ['current year', 'previous year'],
    },
];
/** default: heat energy (name = part of the state ID, label = English name) */
const DEFAULT_KINDS = [{ id: 'heat', name: 'Waerme', label: 'Heat' }];

const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const r3 = x => Math.round(x * 1000) / 1000;

/**
 * Consumption per day, month and year from the meter readings.
 */
class Statistics {
    /**
     * @param {(rel: string, val: ioBroker.StateValue, name: string, unit?: string, role?: string) => void} put - output of a value
     * @param {{ id: string, name: string, label: string }[]} [kinds] - kinds of meter
     */
    constructor(put, kinds = DEFAULT_KINDS) {
        this.put = put;
        this.kinds = kinds;
        /** current meter readings */
        this.counter = {};
        /** a smaller value is only accepted when it arrives twice in a row */
        this.pending = {};
        /** start per kind and period: { heat: { Tag: { key, start } } } */
        this.start = Object.fromEntries(kinds.map(k => [k.id, {}]));
    }

    /**
     * Restore the stored start values.
     *
     * @param {Record<string, ioBroker.StateValue>} st - own states (relative ID -> value)
     */
    restore(st) {
        for (const k of this.kinds) {
            for (const p of PERIODS) {
                const start = st[`Verbrauch.Intern.${k.name}_Start_${p.id}`];
                const key = st[`Verbrauch.Intern.${k.name}_Zeitraum_${p.id}`];
                if (typeof start === 'number' && typeof key === 'string' && key) {
                    this.start[k.id][p.id] = { key, start };
                }
            }
        }
    }

    /**
     * Take over a meter reading.
     *
     * @param {string} kind - kind of meter (id)
     * @param {number} kwh - meter reading
     */
    onCounter(kind, kwh) {
        const prev = this.counter[kind];
        if (prev == null || kwh >= prev) {
            this.counter[kind] = kwh;
            delete this.pending[kind];
            return;
        }
        if (this.pending[kind] === kwh) {
            this.counter[kind] = kwh;
            delete this.pending[kind];
        } else {
            this.pending[kind] = kwh;
        }
    }

    /**
     * Calculate the consumption values.
     *
     * @param {number} [nowMs] - point in time (for tests)
     */
    update(nowMs) {
        const now = new Date(nowMs ?? Date.now());
        for (const k of this.kinds) {
            const c = this.counter[k.id];
            if (c == null) {
                continue;
            }
            for (const p of PERIODS) {
                const key = p.key(now);
                const s = this.start[k.id][p.id];
                const base = `Verbrauch.${k.name}_`;
                if (!s || s.key !== key || c < s.start) {
                    if (s && s.key !== key && c >= s.start) {
                        this.put(`${base}${p.prev}`, r3(c - s.start), `${k.label} ${p.txt[1]}`, 'kWh', 'value.energy');
                    }
                    this.start[k.id][p.id] = { key, start: c };
                    this.put(
                        `Verbrauch.Intern.${k.name}_Start_${p.id}`,
                        c,
                        `${k.label} meter reading at the start of the ${p.unit}`,
                        'kWh',
                        'value.energy',
                    );
                    this.put(
                        `Verbrauch.Intern.${k.name}_Zeitraum_${p.id}`,
                        key,
                        `Period of the start values (${p.unit})`,
                        '',
                        'text',
                    );
                }
                this.put(
                    `${base}${p.cur}`,
                    r3(c - this.start[k.id][p.id].start),
                    `${k.label} ${p.txt[0]}`,
                    'kWh',
                    'value.energy',
                );
            }
        }
    }
}

module.exports = { Statistics };
