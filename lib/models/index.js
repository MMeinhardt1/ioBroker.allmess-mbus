'use strict';

/**
 * List of all supported meters. To add a model:
 *  1. Create a file in lib/models/ (template: allmess-ultralite-pro.js).
 *  2. Add it to MODELS here.
 *  3. Add it to the "model" dropdown in admin/jsonConfig.json.
 */

/** @type {import('./types').ModelDef[]} */
const MODELS = [require('./allmess-ultralite-pro')];

/**
 * Get a model by its ID.
 *
 * @param {string} id - model ID from the configuration
 * @returns {import('./types').ModelDef | undefined} model
 */
function getModel(id) {
    return MODELS.find(m => m.id === id);
}

/** conversion base unit (from the VIF) -> target unit */
const CONVERT = {
    Wh: { kWh: 1e-3, MWh: 1e-6 },
    J: { kWh: 1 / 3.6e6, MWh: 1 / 3.6e9, GJ: 1e-9 },
    W: { kW: 1e-3 },
    'J/h': { kW: 1 / 3.6e6, W: 1 / 3600 },
    'm³/h': { 'l/h': 1e3 },
    'm³/min': { 'm³/h': 60, 'l/h': 6e4 },
    'm³/s': { 'm³/h': 3600, 'l/h': 3.6e6 },
    'm³': { l: 1e3 },
    s: { d: 1 / 86400, h: 1 / 3600, min: 1 / 60 },
    min: { d: 1 / 1440, h: 1 / 60 },
    h: { d: 1 / 24 },
    d: { h: 24 },
};

/**
 * Convert a value into the target unit.
 *
 * @param {number} value - value in the base unit
 * @param {string} from - base unit
 * @param {string} [to] - target unit
 * @returns {number | null} converted value, or null if no conversion is known
 */
function convert(value, from, to) {
    if (!to || from === to) {
        return value;
    }
    const f = CONVERT[from] && CONVERT[from][to];
    return f === undefined ? null : value * f;
}

/**
 * Find the value definition that matches a data record.
 *
 * @param {import('./types').ModelDef} model - model
 * @param {import('./types').MbusRecord} rec - data record
 * @returns {import('./types').ValueDef | undefined} definition
 */
function findValue(model, rec) {
    return model.values.find(
        v =>
            v.quantity === rec.quantity &&
            (v.storage ?? 0) === rec.storage &&
            (v.tariff ?? 0) === rec.tariff &&
            (v.func ?? 'inst') === rec.func &&
            rec.subunit === 0,
    );
}

/**
 * Ignore the data record on purpose?
 *
 * @param {import('./types').ModelDef} model - model
 * @param {import('./types').MbusRecord} rec - data record
 * @returns {boolean} true = do not output, do not report as unknown
 */
function isIgnored(model, rec) {
    return (model.ignore || []).some(i => i.quantity === rec.quantity && (i.storage ?? rec.storage) === rec.storage);
}

module.exports = { MODELS, getModel, convert, findValue, isIgnored };
