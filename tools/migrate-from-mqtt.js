// Migration from the previous ESP solution (values via MQTT below mqtt.0.mbus-meter.sensor.*) to allmess-mbus.0
// Type: JavaScript (ioBroker script). Requirement: "Enable command setObject" in the javascript instance.
//
// Steps:
//  1. Flash the ESP with esphome/wmz-bridge.yaml, set up allmess-mbus.0 and wait for one poll
//     (creates the states).
//  2. Run this script with DRY_RUN = true, check the log, then run it again with DRY_RUN = false.
//
// What the script does: for every previous MQTT state the InfluxDB setting (including the alias,
// e.g. WMZ_Energie) is moved to the new state and disabled at the old one. Same alias =
// Grafana keeps working unchanged.
//
// Note on InfluxDB: a field keeps its data type. If the MQTT adapter wrote the values as text (string),
// InfluxDB rejects the new numbers under the same alias. The script checks the type of the current old
// value and moves nothing in that case (message in the log) - then use a new alias or delete the old
// series in InfluxDB.

const DRY_RUN = true;
const OLD = 'mqtt.0.mbus-meter.sensor.';
const NEW = 'allmess-mbus.0.';
const INFLUX = 'influxdb.0';

// old MQTT state -> new state
const TARGET = {
    energie_kwh: 'Energie',
    volumen_m3: 'Volumen',
    leistung_kw: 'Leistung',
    durchfluss_l_h: 'Durchfluss',
    vorlauf_grad_c: 'Vorlauf',
    ruecklauf_grad_c: 'Ruecklauf',
    spreizung_k: 'Spreizung',
    betriebszeit_d: 'Betriebszeit',
    fabrikationsnummer: 'Geraet.Fabrikationsnummer',
    firmware_version: 'Geraet.Firmware',
    software_version: 'Geraet.Software',
    zugriffszaehler: 'Geraet.Zugriffszaehler',
    status: 'Geraet.Status',
    status_byte: 'Geraet.Statusbyte',
    fehlversuche: 'info.failures',
};

(async () => {
    let moved = 0;
    for (const [old, target] of Object.entries(TARGET)) {
        const oldId = OLD + old;
        const oldObj = await getObjectAsync(oldId);
        const cust = oldObj && oldObj.common && oldObj.common.custom && oldObj.common.custom[INFLUX];
        if (!cust || !cust.enabled) {
            continue;
        }
        const newId = NEW + target;
        const newObj = await getObjectAsync(newId);
        if (!newObj) {
            log(`${newId} missing - set up the adapter and wait for one poll`, 'warn');
            continue;
        }
        const oldState = await getStateAsync(oldId);
        const oldType = oldState && oldState.val !== null ? typeof oldState.val : newObj.common.type;
        if (oldType !== newObj.common.type) {
            log(
                `${oldId}: values of type ${oldType} ≠ ${newObj.common.type} (${newId}) - InfluxDB would reject the new values ` +
                    `under the alias ${cust.aliasId || '-'}. Not moved.`,
                'warn',
            );
            continue;
        }
        log(`${DRY_RUN ? '[DRY] ' : ''}${oldId} -> ${newId} (Alias ${cust.aliasId || '-'})`);
        if (!DRY_RUN) {
            await extendObjectAsync(newId, { common: { custom: { [INFLUX]: cust } } });
            await extendObjectAsync(oldId, { common: { custom: { [INFLUX]: { ...cust, enabled: false } } } });
        }
        moved++;
    }
    log(`${DRY_RUN ? '[DRY] ' : ''}${moved} Influx settings moved`);
    stopScript();
})();
