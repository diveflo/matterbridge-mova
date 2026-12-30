/**
 * Constants and mappings for the Matterbridge MOVA plugin.
 * Includes Mova state mappings and cloud API constants.
 *
 * @file constants.ts
 * @license Apache-2.0
 */

import { MovaErrorCode, type MiotProperty, type MiotAction } from './types.js';

// RVC Operational Error IDs (Matter 1.4)
export const RvcOperationalErrorId = {
  NoError: 0,
  UnableToStartOrResume: 1,
  UnableToCompleteOperation: 2,
  CommandInvalidInState: 3,
  FailedToFindChargingDock: 64,
  Stuck: 65,
  DustBinMissing: 66,
  DustBinFull: 67,
  WaterTankEmpty: 68,
  WaterTankMissing: 69,
  WaterTankLidOpen: 70,
  MopCleaningPadMissing: 71,
} as const;

// Mova Error Code to Matter Operational Error mapping
const movaErrorToOperationalError: Partial<Record<MovaErrorCode, number | null>> = {
  [MovaErrorCode.None]: null,
  [MovaErrorCode.Drop]: RvcOperationalErrorId.Stuck,
  [MovaErrorCode.Cliff]: RvcOperationalErrorId.Stuck,
  [MovaErrorCode.Bumper]: RvcOperationalErrorId.Stuck,
  [MovaErrorCode.Gesture]: RvcOperationalErrorId.UnableToStartOrResume,
  [MovaErrorCode.BumperRepeat]: RvcOperationalErrorId.Stuck,
  [MovaErrorCode.DropRepeat]: RvcOperationalErrorId.Stuck,
  [MovaErrorCode.OpticalFlow]: RvcOperationalErrorId.UnableToCompleteOperation,
  [MovaErrorCode.NoBox]: RvcOperationalErrorId.DustBinMissing,
  [MovaErrorCode.NoTankBox]: RvcOperationalErrorId.WaterTankMissing,
  [MovaErrorCode.WaterBoxEmpty]: RvcOperationalErrorId.WaterTankEmpty,
  [MovaErrorCode.BoxFull]: RvcOperationalErrorId.DustBinFull,
  [MovaErrorCode.Brush]: RvcOperationalErrorId.Stuck,
  [MovaErrorCode.SideBrush]: RvcOperationalErrorId.Stuck,
  [MovaErrorCode.Fan]: RvcOperationalErrorId.UnableToCompleteOperation,
  [MovaErrorCode.LeftWheelMotor]: RvcOperationalErrorId.Stuck,
  [MovaErrorCode.RightWheelMotor]: RvcOperationalErrorId.Stuck,
  [MovaErrorCode.TurnSuffocate]: RvcOperationalErrorId.Stuck,
  [MovaErrorCode.ForwardSuffocate]: RvcOperationalErrorId.Stuck,
  [MovaErrorCode.ChargerGet]: RvcOperationalErrorId.FailedToFindChargingDock,
  [MovaErrorCode.BatteryLow]: RvcOperationalErrorId.UnableToStartOrResume,
  [MovaErrorCode.ChargeFault]: RvcOperationalErrorId.UnableToStartOrResume,
  [MovaErrorCode.BatteryPercentage]: RvcOperationalErrorId.UnableToStartOrResume,
  [MovaErrorCode.Heart]: RvcOperationalErrorId.UnableToCompleteOperation,
  [MovaErrorCode.CameraOcclusion]: RvcOperationalErrorId.UnableToCompleteOperation,
  [MovaErrorCode.CameraFault]: RvcOperationalErrorId.UnableToCompleteOperation,
  [MovaErrorCode.EventBattery]: RvcOperationalErrorId.UnableToStartOrResume,
  [MovaErrorCode.ForwardLooking]: RvcOperationalErrorId.UnableToCompleteOperation,
  [MovaErrorCode.Gyroscope]: RvcOperationalErrorId.UnableToCompleteOperation,
  [MovaErrorCode.WheelJammed]: RvcOperationalErrorId.Stuck,
  [MovaErrorCode.DirtyTankFull]: RvcOperationalErrorId.UnableToCompleteOperation,
  [MovaErrorCode.DirtyTankMissing]: RvcOperationalErrorId.UnableToCompleteOperation,
  [MovaErrorCode.WaterTankLidOpen]: RvcOperationalErrorId.WaterTankLidOpen,
  [MovaErrorCode.MopPadMissing]: RvcOperationalErrorId.MopCleaningPadMissing,
  [MovaErrorCode.FilterBlocked]: RvcOperationalErrorId.UnableToCompleteOperation,
  [MovaErrorCode.StationDisconnected]: RvcOperationalErrorId.UnableToCompleteOperation,
  [MovaErrorCode.NavigationBlocked]: RvcOperationalErrorId.Stuck,
  [MovaErrorCode.CannotReachArea]: RvcOperationalErrorId.Stuck,
  [MovaErrorCode.DustBagFull]: RvcOperationalErrorId.DustBinFull,
  [MovaErrorCode.DustBagMissing]: RvcOperationalErrorId.DustBinMissing,
  [MovaErrorCode.WaterPump]: RvcOperationalErrorId.UnableToCompleteOperation,
  [MovaErrorCode.CleanTankMissing]: RvcOperationalErrorId.WaterTankMissing,
  [MovaErrorCode.LidarBlocked]: RvcOperationalErrorId.UnableToCompleteOperation,
  [MovaErrorCode.RouteBlocked]: RvcOperationalErrorId.Stuck,
  [MovaErrorCode.MainBrushJammed]: RvcOperationalErrorId.Stuck,
  [MovaErrorCode.SideBrushJammed]: RvcOperationalErrorId.Stuck,
  [MovaErrorCode.FilterClogged]: RvcOperationalErrorId.UnableToCompleteOperation,
  [MovaErrorCode.DustBinNotInstalled]: RvcOperationalErrorId.DustBinMissing,
  [MovaErrorCode.StationWaterEmpty]: RvcOperationalErrorId.WaterTankEmpty,
  [MovaErrorCode.StationWaterDirty]: RvcOperationalErrorId.UnableToCompleteOperation,
  [MovaErrorCode.StationDustFull]: RvcOperationalErrorId.DustBinFull,
  [MovaErrorCode.ReturnFailed]: RvcOperationalErrorId.FailedToFindChargingDock,
};

// Status properties requested together in one get_properties call (siid/piid pairs).
export const MIOT_PROPERTIES = {
  operatingMode: { siid: 2, piid: 1 } as MiotProperty,
  deviceFault: { siid: 2, piid: 2 } as MiotProperty,
  batteryLevel: { siid: 3, piid: 1 } as MiotProperty,
  chargingState: { siid: 3, piid: 2 } as MiotProperty,
  deviceStatus: { siid: 4, piid: 1 } as MiotProperty,
  suctionLevel: { siid: 4, piid: 4 } as MiotProperty,
  waterFlow: { siid: 4, piid: 5 } as MiotProperty,
  cleaningMode: { siid: 4, piid: 23 } as MiotProperty,
  selfWashBaseStatus: { siid: 4, piid: 25 } as MiotProperty,
  taskStatus: { siid: 4, piid: 7 } as MiotProperty,
  cleaningPaused: { siid: 4, piid: 17 } as MiotProperty,
  autoEmptyStatus: { siid: 15, piid: 5 } as MiotProperty,
  batteryChargeLevel: { siid: 28, piid: 47 } as MiotProperty,
};

// MIOT Action IDs (siid/aiid pairs)
export const MIOT_ACTIONS = {
  startClean: { siid: 2, aiid: 1 } as MiotAction,
  pauseClean: { siid: 2, aiid: 2 } as MiotAction,
  charge: { siid: 3, aiid: 1 } as MiotAction,
  startCustom: { siid: 4, aiid: 1 } as MiotAction,
  stopClean: { siid: 4, aiid: 2 } as MiotAction,
  clearWarning: { siid: 4, aiid: 3 } as MiotAction,
  requestMap: { siid: 6, aiid: 1 } as MiotAction,
  locate: { siid: 7, aiid: 1 } as MiotAction,
};

// Action parameter IDs for START_CUSTOM
export const MIOT_ACTION_PARAMS = {
  status: 1,
  cleaningProperties: 10,
};

// Status values for START_CUSTOM action
export const MOVA_STATUS_VALUES = {
  segmentCleaning: 18,
};

// Mova Cloud API configuration
const MOVA_API_DOMAIN = '.iot.mova-tech.com';
const MOVA_API_PORT = '13267';
const MOVA_USER_AGENT = 'Mova_Smarthome/1.2.4 (iPhone; iOS 18.4.1; Scale/3.00)';
const MOVA_TENANT_ID = '000002';

export const MOVA_AUTH_HEADER = 'Basic ZHJlYW1lX2FwcHYxOkFQXmR2QHpAU1FZVnhOODg=';
export const MOVA_PASSWORD_SALT = 'RAylYC%fmSKp7%Tq';
export const MOVA_CLIENT_ID = 'dreame_appv1';

export const MOVA_AUTH_ENDPOINT = '/dreame-auth/oauth/token';
export const MOVA_DEVICE_LIST_ENDPOINT = '/dreame-user-iot/iotuserbind/device/listV2';
export const MOVA_GET_DEVICE_DATA_ENDPOINT = '/dreame-user-iot/iotuserdata/getDeviceData';
export const MOVA_OSS_DOWNLOAD_ENDPOINT = '/dreame-user-iot/iotfile/getOss1dDownloadUrl';
export const MOVA_DOWNLOAD_ENDPOINT = '/dreame-user-iot/iotfile/getDownloadUrl';

export function getMovaSendCommandEndpoint(bindDomain?: string): string {
  const shard = bindDomain?.split('.', 1)[0] || 'eu';
  return `/dreame-iot-com-${shard}/device/sendCommand`;
}

export function getMovaApiUrl(country: string): string {
  return `https://${country}${MOVA_API_DOMAIN}:${MOVA_API_PORT}`;
}

export function getMovaUserAgent(): string {
  return MOVA_USER_AGENT;
}

export function getMovaTenantId(): string {
  return MOVA_TENANT_ID;
}

export function isSupportedModel(model: string): boolean {
  return model.startsWith('mova.vacuum');
}

/**
 * Map Mova error code to Matter RVC operational error.
 * Error codes 43-99 are device-specific status codes and not treated as errors.
 */
export function getOperationalErrorFromMova(errorCode: MovaErrorCode): number | null {
  if (errorCode === MovaErrorCode.None) {
    return null;
  }

  if (errorCode in movaErrorToOperationalError) {
    return movaErrorToOperationalError[errorCode] ?? null;
  }

  // Unknown codes 1-42 and 100+ are real errors; 43-99 are device-specific status codes
  const code = errorCode as number;
  if ((code >= 1 && code <= 42) || code >= 100) {
    return RvcOperationalErrorId.UnableToCompleteOperation;
  }

  return null;
}
