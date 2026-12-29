import { connect, type MqttClient } from 'mqtt';
import type { AnsiLogger } from 'matterbridge/logger';

import type { CloudSession, MovaDevice } from './types.js';

const INITIAL_DELAY = 5_000;
const MAX_DELAY = 300_000;

interface MqttOptions {
  device: MovaDevice;
  bindDomain: string;
  log: AnsiLogger;
  getSession: (rejected?: CloudSession) => Promise<CloudSession | null>;
  onConnectionChange?: (ready: boolean) => void;
  onReady: (client: MqttClient, signal: AbortSignal) => void;
  onMessage: (topic: string, payload: string, signal: AbortSignal) => void;
}

// Own retries per vacuum so each attempt can await the latest credentials.
// Only the first outcome blocks platform configuration. Later changes switch polling modes.
export function startMqttConnection({ device, bindDomain, log, getSession, onConnectionChange, onReady, onMessage }: MqttOptions) {
  const [host, portStr] = bindDomain.split(':');
  const port = parseInt(portStr, 10) || 8883;
  let delay = INITIAL_DELAY;
  let retry: NodeJS.Timeout | undefined;
  let attempt: AbortController;
  let rejected: CloudSession | undefined;
  let refreshedAfterRefusal = false;
  let resolveFirst: (ready: boolean) => void;
  const first = new Promise<boolean>((resolve) => {
    resolveFirst = resolve;
  });

  async function open() {
    attempt = new AbortController();
    const { signal } = attempt;
    let client: MqttClient | undefined;
    let deadline: NodeJS.Timeout | undefined;
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(deadline);
        client?.end(true);
      },
      { once: true },
    );

    function failed(reason: string) {
      // MQTT.js can report error, close and a pending subscription callback for one failure.
      if (signal.aborted) return;
      attempt.abort();
      log.warn(`MQTT ${reason} for ${device.name}, retrying in ${delay / 1000}s`);
      retry = setTimeout(open, delay);
      delay = Math.min(delay * 2, MAX_DELAY);
      resolveFirst(false);
      onConnectionChange?.(false);
    }

    try {
      const session = await getSession(rejected);
      if (signal.aborted) return;
      if (!session?.userId || !session.mqttKey) return failed('credentials unavailable');
      if (rejected) refreshedAfterRefusal = true;
      rejected = undefined;
      const { userId: uid, country } = session;
      log.info(`Connecting MQTT to ${host}:${port}`);
      client = connect({
        host,
        port,
        protocol: 'mqtts',
        username: uid,
        password: session.mqttKey,
        clientId: `p_${uid}_${Math.random().toString(36).substring(2, 15)}_${host}`,
        rejectUnauthorized: false, // MOVA uses a private certificate chain.
        connectTimeout: 15_000,
        keepalive: 60,
        clean: true,
        reconnectPeriod: 0,
        resubscribe: false,
      });
      // Cover both the connection and the subscription acknowledgement.
      deadline = setTimeout(() => failed('connection or subscription timeout'), 20_000);
      client.on('error', (error) => {
        if (signal.aborted) return;
        // MQTT 3.1.1 CONNACK 4/5. Avoid a login loop if the account lacks access.
        const code = 'code' in error ? error.code : undefined;
        if (code === 4 || code === 5) {
          if (!refreshedAfterRefusal) rejected = session;
          failed('authentication refused');
        } else {
          failed('connection error');
        }
      });
      client.on('offline', () => failed('offline'));
      client.on('close', () => failed('connection closed'));
      client.on('end', () => failed('connection ended'));
      client.on('message', (topic, payload) => {
        if (!signal.aborted) onMessage(topic, payload.toString(), signal);
      });
      client.once('connect', () => {
        if (signal.aborted || !client) return;
        const topics = [`/status/${device.did}/${uid}/${device.model}/${country}/`, `/status/${device.did}/#`, `+/${device.did}/#`];
        client.subscribe(topics, { qos: 0 }, (error, grants, packet) => {
          if (signal.aborted || !client?.connected) return;
          // A denied wildcard makes MQTT.js report an error even if the exact topic succeeded.
          const ready = error ? packet?.granted.some((code) => code === 0) : grants?.some((grant) => grant.qos === 0);
          if (!ready) return failed('status subscription failed');
          clearTimeout(deadline);
          delay = INITIAL_DELAY;
          refreshedAfterRefusal = false;
          resolveFirst(true);
          onConnectionChange?.(true);
          onReady(client, signal);
        });
      });
    } catch {
      failed('connection failed');
    }
  }

  void open();
  return {
    first,
    stop() {
      clearTimeout(retry);
      attempt.abort();
      resolveFirst(false);
    },
  };
}
