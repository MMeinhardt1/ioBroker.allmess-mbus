'use strict';

/**
 * Allmess Integral-V UltraLite PRO (also sold as "comfort by Sanibal") - ultrasonic heat meter.
 *
 * Optical interface according to EN 60870-5 with the M-Bus protocol (EN 13757-3), 2400 baud.
 * Wake-up with 0x55 in 8N1 (about 2.2 s), then 8E1. The meter only returns its data after an
 * application reset (68 04 04 68 53 FE 50 00 A1 16) and REQ_UD2.
 *
 * Telegram of a real meter (firmware 8, software 11, November 2026):
 *   0C78 fabrication number · 0406 energy (kWh) · 0C14 volume (0.01 m³) · 0B2D power (100 W)
 *   0B3B flow (l/h) · 0A5A flow temperature (0.1 °C) · 0A5E return temperature (0.1 °C) · 0B61 difference (0.01 K)
 *   046D meter time · 0227 operating days · 09FD0E firmware · 09FD0F software
 * The mapping uses the meaning (VIF), not fixed bytes - so other scalings
 * (e.g. energy in MWh) are converted correctly as well.
 *
 * @type {import('./types').ModelDef}
 */
module.exports = {
    id: 'allmess-ultralite-pro',
    label: 'Allmess Integral-V UltraLite PRO (optical)',
    manufacturer: 'Allmess',
    appReset: true,
    values: [
        {
            quantity: 'energy',
            state: 'Energie',
            name: 'Heat energy (meter reading)',
            role: 'value.energy.consumed',
            unit: 'kWh',
            decimals: 3,
            counter: true,
        },
        {
            quantity: 'volume',
            state: 'Volumen',
            name: 'Volume (meter reading)',
            role: 'value.volume',
            unit: 'm³',
            decimals: 3,
        },
        {
            quantity: 'power',
            state: 'Leistung',
            name: 'Heat power',
            role: 'value.power',
            unit: 'kW',
            decimals: 3,
        },
        {
            quantity: 'volumeFlow',
            state: 'Durchfluss',
            name: 'Flow rate',
            role: 'value.flow',
            unit: 'l/h',
            decimals: 1,
        },
        {
            quantity: 'flowTemperature',
            state: 'Vorlauf',
            name: 'Flow temperature',
            role: 'value.temperature',
            unit: '°C',
            decimals: 2,
        },
        {
            quantity: 'returnTemperature',
            state: 'Ruecklauf',
            name: 'Return temperature',
            role: 'value.temperature',
            unit: '°C',
            decimals: 2,
        },
        {
            quantity: 'temperatureDifference',
            state: 'Spreizung',
            name: 'Temperature difference flow/return',
            role: 'value.temperature',
            unit: 'K',
            decimals: 3,
        },
        {
            quantity: 'operatingTime',
            state: 'Betriebszeit',
            name: 'Operating time',
            role: 'value',
            unit: 'd',
            decimals: 2,
        },
        {
            quantity: 'dateTime',
            state: 'Zaehlerzeit',
            name: 'Date/time in the meter',
            role: 'value.time',
            type: 'time',
        },
        {
            quantity: 'fabricationNumber',
            state: 'Geraet.Fabrikationsnummer',
            name: 'Fabrication number',
            role: 'info.serial',
            type: 'string',
        },
        {
            quantity: 'firmwareVersion',
            state: 'Geraet.Firmware',
            name: 'Firmware version',
            role: 'info.firmware',
        },
        {
            quantity: 'softwareVersion',
            state: 'Geraet.Software',
            name: 'Software version',
            role: 'info.firmware',
        },
    ],
    // due date values (storage 1): sent by the meter, but not needed here
    ignore: [
        { quantity: 'energy', storage: 1 },
        { quantity: 'volume', storage: 1 },
        { quantity: 'date', storage: 1 },
    ],
};
