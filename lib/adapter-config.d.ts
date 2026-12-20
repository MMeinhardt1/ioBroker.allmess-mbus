// Extends the AdapterConfig type with the native configuration from io-package.json (type check only).

declare global {
    // eslint-disable-next-line @typescript-eslint/no-namespace
    namespace ioBroker {
        interface AdapterConfig {
            model: string;
            host: string;
            tcpPort: number;
            httpPort: number;
            selectName: string;
            httpUser: string;
            httpPassword: string;
            intervalNormal: number;
            intervalFast: number;
            fastTriggerState: string;
            wakeupMs: number;
            pauseMs: number;
            responseTimeoutMs: number;
            appReset: boolean;
            logRawFrames: boolean;
            createUnknownRecords: boolean;
        }
    }
}

export {};
