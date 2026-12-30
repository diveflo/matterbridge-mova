/**
 * MIOT command encoding, device replies and partial status reports.
 *
 * @file miot.ts
 * @license Apache-2.0
 */

import { MIOT_ACTION_PARAMS, MIOT_PROPERTIES, MOVA_STATUS_VALUES } from './constants.js';
import { type DeviceStatus, type MiotProperty, MovaCleaningMode, MovaErrorCode, MovaFanSpeed, MovaState, MovaStatus, MovaWaterFlow } from './types.js';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function matchesDevice(result: Record<string, unknown>, did: string): boolean {
  return result.did === undefined || String(result.did) === did;
}

// The cloud expects the same device and request IDs on the envelope and the nested RPC.
export function buildCommandRequest(did: string, id: number, method: string, params: unknown[]) {
  let payload: unknown = params;
  if (method === 'action' && params.length >= 2) {
    payload = { did, siid: params[0], aiid: params[1], in: params[2] || [] };
  } else if (method === 'set_properties') {
    payload = (params as MiotProperty[]).map(({ siid, piid, value }) => ({ did, siid, piid, value }));
  }
  return { did, id, data: { did, id, method, params: payload } };
}

export function roomCleaningPayload(roomIds: number[], repeat: number, mode: MovaCleaningMode, suction: MovaFanSpeed) {
  // The room command takes a coarse water level. Roller wetness (28.1) is a separate setting.
  const water = mode === MovaCleaningMode.VacuumOnly ? 0 : MovaWaterFlow.Medium;
  const selects = roomIds.map((id, index) => [id, repeat, suction, water, index + 1]);
  return [
    { piid: MIOT_ACTION_PARAMS.status, value: MOVA_STATUS_VALUES.segmentCleaning },
    { piid: MIOT_ACTION_PARAMS.cleaningProperties, value: JSON.stringify({ selects }) },
  ];
}

// The cloud code only acknowledges the RPC. The S70 reports the device outcome
// in data.result, with one result per property or a single action result.
export function checkDeviceReply(data: unknown, did: string, id: number, method: string, params: unknown[]): void {
  if (record(data) && (data.error != null || (data.code !== undefined && data.code !== 0) || (data.id !== undefined && data.id !== id) || !matchesDevice(data, did))) {
    throw new Error(`Invalid or failed ${method} response for request ${id}`);
  }
  const result = record(data) && 'result' in data ? data.result : data;
  if (method === 'action') {
    if (
      !record(result) ||
      result.error != null ||
      result.code !== 0 ||
      !matchesDevice(result, did) ||
      (result.siid !== undefined && result.siid !== params[0]) ||
      (result.aiid !== undefined && result.aiid !== params[1])
    ) {
      throw new Error(`Device did not acknowledge action ${params[0]}.${params[1]} (code=${record(result) ? result.code : 'missing'})`);
    }
  } else if (method === 'set_properties') {
    if (!Array.isArray(result) || !params.length || result.length !== params.length) throw new Error('Incomplete set_properties response');
    for (const prop of params as MiotProperty[]) {
      const match = result.find((item) => record(item) && item.siid === prop.siid && item.piid === prop.piid);
      if (!match || match.error != null || match.code !== 0 || !matchesDevice(match, did)) {
        throw new Error(`Device did not acknowledge property ${prop.siid}.${prop.piid} (code=${match?.code ?? 'missing'})`);
      }
    }
  }
}

// Missing or failed fields carry no information. In particular only an explicit
// zero may clear an existing fault. MQTT notifications can omit the result code.
export function mergeStatus(did: string, input: unknown, source: 'mqtt' | 'poll', cached?: DeviceStatus): DeviceStatus | null {
  const values = record(input) ? input.result : input;
  if (!Array.isArray(values)) return null;
  const props = values.filter(record).filter((p) => matchesDevice(p, did) && p.error == null && (p.code === 0 || (source === 'mqtt' && p.code === undefined)));
  let found = false;
  function read({ siid, piid }: MiotProperty, max = Number.MAX_SAFE_INTEGER, min = 0): number | undefined {
    const value = props.find((p) => p.siid === siid && p.piid === piid)?.value;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) return;
    found = true;
    return value;
  }
  const state = read(MIOT_PROPERTIES.operatingMode);
  const status = read(MIOT_PROPERTIES.deviceStatus);
  const partial = state === undefined && status === undefined;
  if (partial && !cached) return null;
  const next: DeviceStatus = {
    ...cached,
    state: state ?? cached?.state ?? MovaState.Unknown,
    status: status ?? cached?.status ?? MovaStatus.Unknown,
    battery: read(MIOT_PROPERTIES.batteryLevel, 100) ?? cached?.battery ?? 0,
    fanSpeed: read(MIOT_PROPERTIES.suctionLevel, MovaFanSpeed.Max) ?? cached?.fanSpeed ?? MovaFanSpeed.Standard,
    waterFlow: read(MIOT_PROPERTIES.waterFlow, MovaWaterFlow.High, MovaWaterFlow.Low) ?? cached?.waterFlow ?? MovaWaterFlow.Medium,
    cleaningMode: read(MIOT_PROPERTIES.cleaningMode, MovaCleaningMode.VacuumThenMop) ?? cached?.cleaningMode,
    errorCode: read(MIOT_PROPERTIES.deviceFault) ?? cached?.errorCode ?? MovaErrorCode.None,
    chargingState: read(MIOT_PROPERTIES.chargingState) ?? cached?.chargingState,
    taskStatus: read(MIOT_PROPERTIES.taskStatus) ?? cached?.taskStatus,
    cleaningPaused: read(MIOT_PROPERTIES.cleaningPaused, 1) ?? cached?.cleaningPaused,
    selfWashBaseStatus: read(MIOT_PROPERTIES.selfWashBaseStatus) ?? cached?.selfWashBaseStatus,
    autoEmptyStatus: read(MIOT_PROPERTIES.autoEmptyStatus) ?? cached?.autoEmptyStatus,
    batteryChargeLevel: read(MIOT_PROPERTIES.batteryChargeLevel, 100, 1) ?? cached?.batteryChargeLevel,
  };
  if (!found || (source === 'mqtt' && partial && cached && (Object.keys(next) as (keyof DeviceStatus)[]).every((key) => next[key] === cached[key]))) return null;
  return next;
}
