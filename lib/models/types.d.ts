// Types of telegrams and model definitions (type check only, no effect at runtime)

export interface MbusHeader {
    /** identification number (BCD, 8 digits) */
    id: string;
    /** manufacturer code, 3 letters */
    manufacturer: string;
    version: number;
    medium: number;
    mediumText: string;
    /** access counter */
    access: number;
    status: number;
    statusText: string;
    signature: number;
}

export interface MbusRecord {
    /** DIF(+DIFE) VIF(+VIFE) as hex, e.g. "0406" */
    key: string;
    /** complete data record as hex */
    raw: string;
    dif: number;
    vif: number;
    vife: number[];
    storage: number;
    tariff: number;
    subunit: number;
    func: 'inst' | 'max' | 'min' | 'error';
    /** meaning from the VIF, e.g. "energy", "volume", "flowTemperature" */
    quantity: string;
    /** base unit from the VIF, e.g. "Wh", "m³", "W", "m³/h", "°C" */
    unit: string;
    value: number | string | null;
    /** point in time in ms (only date/time) */
    time?: number;
}

export interface MbusTelegram {
    c: number;
    address: number;
    ci: number;
    header: MbusHeader | null;
    records: MbusRecord[];
    manufacturerData?: Buffer;
}

export interface ValueDef {
    /** meaning from the VIF (see MbusRecord.quantity) */
    quantity: string;
    /** storage number (0 = current value), default 0 */
    storage?: number;
    /** tariff, default 0 */
    tariff?: number;
    /** function, default "inst" */
    func?: MbusRecord['func'];
    /** target state (relative to the instance) */
    state: string;
    name: string;
    role: string;
    /** target unit (converted from the base unit) */
    unit?: string;
    /** data type of the state; "time" = point in time in ms */
    type?: 'number' | 'string' | 'time';
    /** decimal places (rounding after the conversion) */
    decimals?: number;
    /** meter reading for the daily/monthly/yearly values */
    counter?: boolean;
}

export interface ModelDef {
    id: string;
    label: string;
    manufacturer: string;
    /** send an application reset before REQ_UD2 (some meters return no data otherwise) */
    appReset: boolean;
    values: ValueDef[];
    /** known data records that are not output on purpose (no "unknown" message) */
    ignore?: { quantity: string; storage?: number }[];
}
