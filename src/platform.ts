/**
 * Matterbridge platform for Mova vacuum cleaners.
 * Extends MatterbridgeDynamicPlatform to provide Matter 1.4 RVC support.
 *
 * @file platform.ts
 * @license Apache-2.0
 */

import { isDeepStrictEqual } from 'node:util';

import { MatterbridgeDynamicPlatform, type PlatformMatterbridge, PlatformConfig } from 'matterbridge';
import { AnsiLogger, LogLevel } from 'matterbridge/logger';

import { MovaCloudProtocol } from './movaCloud.js';
import { discoverAndRegisterDevices, type MovaVacuumDevice } from './mova.js';
import type { MovaCountry, MovaDevice, DeviceStatus, RoomInfo } from './types.js';
import { MovaState, MovaStatus } from './types.js';

const MOVA_COUNTRIES = new Set<MovaCountry>(['cn', 'eu', 'us', 'sg', 'ru']);

function isMovaCountry(value: unknown): value is MovaCountry {
  return typeof value === 'string' && MOVA_COUNTRIES.has(value as MovaCountry);
}

// Storage keys for persistence
const STORAGE_KEYS = {
  rooms: (did: string) => `rooms_${did}`,
} as const;

// Adaptive polling configuration
const POLLING_INTERVALS = {
  // MQTT delivers live updates. Periodically reconcile with the cloud.
  mqtt: 15 * 60,
  // Active states: cleaning, returning, etc. - poll more frequently
  active: 15, // seconds
  // Idle states: docked, charging, sleeping - poll less frequently
  idle: 120, // seconds (use configured refreshInterval as default)
} as const;

// States considered "active" for adaptive polling
const ACTIVE_STATES = new Set([
  MovaState.Cleaning,
  MovaState.Mopping,
  MovaState.GoCharging,
  MovaState.Returning,
  MovaState.Washing,
  MovaState.Drying,
  MovaState.Defecating,
  MovaState.Building,
  MovaState.ManualCleaning,
  MovaState.ZonedCleaning,
  MovaState.SpotCleaning,
  MovaState.FastMapping,
  MovaState.SecondCleaning,
  MovaState.StationCleaning,
  MovaState.Emptying,
  MovaState.ReturningAutoEmpty,
  MovaState.CleaningAutoEmpty,
]);

export class MovaPlatform extends MatterbridgeDynamicPlatform {
  private cloud: MovaCloudProtocol;
  private devices: Map<string, MovaVacuumDevice> = new Map();
  private cloudDevices: Map<string, MovaDevice> = new Map(); // Store original cloud device data
  private statusInterval: NodeJS.Timeout | null = null;
  // A null timer means the poll is in flight and must not be duplicated.
  private devicePollingTimers = new Map<string, NodeJS.Timeout | null>();
  private mqttConnected = new Set<string>();
  private roomSaves = new Map<string, { rooms: RoomInfo[]; done: Promise<void> }>();
  private pendingCommandRefresh = new Set<string>();
  private refreshInterval: number;
  private lastDeviceStatus = new Map<string, DeviceStatus>();
  private pollingStopped = false;

  constructor(matterbridge: PlatformMatterbridge, log: AnsiLogger, config: PlatformConfig) {
    super(matterbridge, log, config);

    // Verify Matterbridge version
    if (this.verifyMatterbridgeVersion === undefined || typeof this.verifyMatterbridgeVersion !== 'function' || !this.verifyMatterbridgeVersion('3.10.12')) {
      throw new Error(`This plugin requires Matterbridge version >= "3.10.12". Please update Matterbridge from ${this.matterbridge.matterbridgeVersion} to the latest version.`);
    }

    // Initialize cloud protocol
    this.cloud = new MovaCloudProtocol(log, config.diagnostics === true);

    // Get refresh interval from config (default 120 seconds)
    const configuredRefreshInterval = config.refreshInterval;
    this.refreshInterval = typeof configuredRefreshInterval === 'number' && Number.isFinite(configuredRefreshInterval) ? configuredRefreshInterval : 120;
    if (configuredRefreshInterval !== undefined && this.refreshInterval === 120 && configuredRefreshInterval !== 120) {
      this.log.warn('Invalid refresh interval, using 120 seconds');
    } else if (this.refreshInterval < 30) {
      this.refreshInterval = 30;
      this.log.warn('Refresh interval too low, setting to 30 seconds');
    }

    this.log.info('Mova Platform initialized');
    this.log.info('Room tracking enabled for live MOVA maps');
  }

  override async onStart(reason?: string): Promise<void> {
    this.pollingStopped = false;
    this.log.info(`onStart called with reason: ${reason ?? 'none'}`);

    // Wait for platform to be ready
    await this.ready;

    // Validate configuration
    const { username, password, country } = this.config;
    if (typeof username !== 'string' || username.length === 0 || typeof password !== 'string' || password.length === 0) {
      this.log.error('Missing username or password in configuration');
      return;
    }

    if (!isMovaCountry(country)) {
      this.log.error('Missing or unsupported country/region in configuration');
      return;
    }

    // Login to Mova Cloud
    const loginResult = await this.cloud.login(username, password, country);

    if (!loginResult.success) {
      this.log.error(`Failed to login to Mova Cloud: ${loginResult.error}`);
      return;
    }

    // Discover and register devices
    await this.discoverDevices();
  }

  override async onConfigure(): Promise<void> {
    await super.onConfigure();
    this.log.info('onConfigure called');
    if (this.statusInterval || this.pollingStopped) return;

    // Start status polling
    this.startStatusPolling();

    // Configure each device
    for (const [did, device] of this.devices) {
      if (this.pollingStopped) return;
      this.log.info(`Configuring device: ${device.name} (${did})`);

      // Register callbacks before subscribing so we don't miss the first update.
      this.cloud.onDeviceStatus(did, (status: DeviceStatus) => {
        this.handleDeviceStatus(did, status);
      });

      this.cloud.onRoomCleaningResult(did, (result) => {
        if (!this.pollingStopped) device.updateRoomCleaningResult(result);
      });

      // Register room update callback (for when rooms are received via MQTT)
      this.cloud.onRoomUpdate(did, (rooms, tracking) => {
        if (this.pollingStopped) return;
        device.updateRooms(rooms, tracking);
        if (!rooms.length) return; // A live position can arrive without a new room list.
        // Persist rooms to storage for future startups
        this.saveCachedRooms(did, rooms).catch((err) => this.log.debug(`Failed to save rooms: ${err}`));
      });

      const cloudDevice = this.cloudDevices.get(did);
      if (cloudDevice) {
        // Discovery already read the status. Later subscriptions can miss changes
        // during an outage, including when the initial subscription failed.
        let initialAttempt = true;
        const connected = await this.cloud.connectMqtt(cloudDevice, (ready) => {
          if (this.pollingStopped || this.mqttConnected.has(did) === ready) return;
          if (ready) {
            this.mqttConnected.add(did);
            // Share the post-command refresh queue so concurrent requests collapse into one read.
            if (!initialAttempt) this.pendingCommandRefresh.add(did);
          } else this.mqttConnected.delete(did);
          this.log.info(`MQTT ${ready ? 'connected' : 'disconnected'} for ${device.name}, polling every ${this.pollInterval(did)}s`);
          this.scheduleDevicePoll(did);
        });
        initialAttempt = false;
        if (!connected) this.log.info(`Using cloud polling for ${device.name}`);
      }
    }
  }

  override async onChangeLoggerLevel(logLevel: LogLevel): Promise<void> {
    this.log.info(`onChangeLoggerLevel called with: ${logLevel}`);
  }

  override async onShutdown(reason?: string): Promise<void> {
    this.pollingStopped = true;
    await super.onShutdown(reason);
    this.log.info(`onShutdown called with reason: ${reason ?? 'none'}`);

    // Stop status polling
    if (this.statusInterval) {
      clearInterval(this.statusInterval);
      this.statusInterval = null;
    }

    // Stop all device polling timers
    for (const [did, timer] of this.devicePollingTimers) {
      if (timer) clearTimeout(timer);
      this.log.debug(`Stopped polling timer for ${did}`);
    }
    this.devicePollingTimers.clear();
    this.mqttConnected.clear();
    this.pendingCommandRefresh.clear();
    this.lastDeviceStatus.clear();

    // Cancel downloads before waiting for outstanding room cache writes.
    await this.cloud.disconnect();
    await Promise.all([...this.roomSaves.values()].map(({ done }) => done));
    this.roomSaves.clear();

    // Unregister devices if configured
    if (this.config.unregisterOnShutdown === true) {
      await this.unregisterAllDevices();
    }
  }

  /**
   * Load cached rooms from persistent storage.
   */
  private async loadCachedRooms(did: string): Promise<RoomInfo[]> {
    try {
      if (!this.context) {
        return [];
      }
      const key = STORAGE_KEYS.rooms(did);
      const cached = await this.context.get<(RoomInfo & { floorId?: number })[]>(key);
      if (cached && Array.isArray(cached) && cached.length > 0) {
        this.log.info(`Loaded ${cached.length} cached rooms from storage for ${did}`);
        // Avoid writing back a cache read unless the legacy room type needs migrating.
        if (cached.every((room) => room.floorId === undefined)) this.roomSaves.set(did, { rooms: cached, done: Promise.resolve() });
        // Older versions stored MOVA room types in floorId.
        return cached.map(({ floorId, ...room }) => (floorId === undefined ? room : { ...room, roomType: room.roomType ?? floorId }));
      }
    } catch (error) {
      this.log.debug(`Failed to load cached rooms: ${error}`);
    }
    return [];
  }

  /**
   * Save rooms to persistent storage.
   */
  private async saveCachedRooms(did: string, rooms: RoomInfo[]): Promise<void> {
    const context = this.context;
    if (!context || !rooms.length) return;
    const previous = this.roomSaves.get(did);
    if (previous && isDeepStrictEqual(previous.rooms, rooms)) return previous.done;

    // Serialize different lists so a slow older write cannot replace a rename.
    const snapshot = rooms.map((room) => ({ ...room }));
    const write = async () => {
      if (previous) await previous.done;
      await context.set(STORAGE_KEYS.rooms(did), snapshot);
      this.log.info(`Saved ${snapshot.length} rooms to storage for ${did}`);
    };
    const done = write().catch((error) => {
      if (this.roomSaves.get(did)?.rooms === snapshot) this.roomSaves.delete(did);
      this.log.debug(`Failed to save cached rooms: ${error}`);
    });
    this.roomSaves.set(did, { rooms: snapshot, done });
    return done;
  }

  /**
   * Discover Mova vacuums and register them as Matter devices.
   */
  private async discoverDevices(): Promise<void> {
    this.log.info('Discovering Mova vacuums...');

    // Get devices from cloud
    const cloudDevices = await this.cloud.getDevices();
    if (cloudDevices.length === 0) {
      this.log.warn('No Mova vacuums found');
      return;
    }

    // Register each device
    for (const cloudDevice of cloudDevices) {
      try {
        this.log.info(`Found vacuum: ${cloudDevice.name} (${cloudDevice.model})`);

        // Get room info for ServiceArea cluster
        // Priority: 1. MQTT cache, 2. Cloud storage, 3. Persistent storage, 4. Manual config
        let rooms = await this.cloud.getRoomInfo(cloudDevice.did);

        // If no cached rooms from MQTT, try proactive cloud storage fetch
        if (rooms.length === 0) {
          this.log.info(`No cached rooms, trying proactive cloud storage fetch for ${cloudDevice.name}...`);
          const fetchedRooms = await this.cloud.tryFetchMapOnStartup(cloudDevice.did);
          if (fetchedRooms) {
            rooms = this.cloud.getCachedRooms(cloudDevice.did);
          }
        }

        // If still no rooms, try loading from persistent storage
        if (rooms.length === 0) {
          this.log.info(`Trying to load rooms from persistent storage for ${cloudDevice.name}...`);
          rooms = await this.loadCachedRooms(cloudDevice.did);
        }

        if (rooms.length === 0) {
          this.log.warn(`No rooms found for ${cloudDevice.name}. Device may be sleeping.`);
          this.log.warn('Tip: Start a cleaning cycle to wake the device and fetch room data.');
        } else {
          // Save rooms to persistent storage for future use
          await this.saveCachedRooms(cloudDevice.did, rooms);
        }

        this.log.info(`Found ${rooms.length} rooms for ${cloudDevice.name}`);

        // Get initial device status
        const status = await this.cloud.getDeviceProperties(cloudDevice.did);

        // Create and register Matter device
        const device = await discoverAndRegisterDevices(this, this.cloud, cloudDevice, rooms, status);

        if (device) {
          this.devices.set(cloudDevice.did, device);
          if (status) this.lastDeviceStatus.set(cloudDevice.did, status);
          this.cloudDevices.set(cloudDevice.did, cloudDevice); // Store original cloud device data
        }
      } catch (error) {
        this.log.error(`Failed to register device ${cloudDevice.name}: ${error}`);
      }
    }

    this.log.info(`Registered ${this.devices.size} Mova vacuum(s)`);
  }

  /**
   * Start periodic status polling with adaptive intervals.
   * Each device gets its own polling timer that adjusts based on state.
   */
  private startStatusPolling(): void {
    this.log.info('Starting adaptive status polling');

    // Start polling for each device
    for (const [did] of this.devices) {
      this.scheduleDevicePoll(did);
    }

    // Also keep a fallback interval to ensure all devices are polled periodically
    this.statusInterval = setInterval(() => {
      if (this.pollingStopped) return;
      for (const [did] of this.devices) {
        // Only poll if no device-specific timer is active (safety net)
        if (!this.devicePollingTimers.has(did)) {
          this.scheduleDevicePoll(did);
        }
      }
    }, this.refreshInterval * 1000);
  }

  private isActive(did: string): boolean {
    const report = this.lastDeviceStatus.get(did);
    if (!report) return false;
    if (this.cloudDevices.get(did)?.model === 'mova.vacuum.r5769a') {
      // On the S70, state 1 persists through room cleaning and the start of
      // the return trip. State 13 also occurs while asleep at the dock.
      if (report.status === MovaStatus.SegmentCleaning || report.status === MovaStatus.Cleaning || report.status === MovaStatus.BackHome) return true;
      if (report.state === 13 && (report.status === MovaStatus.Sleeping || report.status === MovaStatus.Charging)) return false;
    }
    return ACTIVE_STATES.has(report.state);
  }

  private pollInterval(did: string): number {
    if (this.mqttConnected.has(did)) return POLLING_INTERVALS.mqtt;
    if (this.isActive(did)) return POLLING_INTERVALS.active;
    return Math.max(this.refreshInterval, POLLING_INTERVALS.idle);
  }

  /** Refresh once after the complete Matter command, including any setup actions. */
  refreshAfterCommand(did: string): void {
    if (this.pollingStopped || !this.devices.has(did)) return;
    this.pendingCommandRefresh.add(did);
    this.scheduleDevicePoll(did);
  }

  private scheduleDevicePoll(did: string): void {
    if (this.pollingStopped || !this.devices.has(did)) return;

    const existingTimer = this.devicePollingTimers.get(did);
    if (existingTimer === null) return; // The running poll will schedule the next one.
    if (existingTimer) clearTimeout(existingTimer);

    // Reuse the one device timer. If the immediate read still reports the old
    // dock state, check once at the deadline instead of waiting 15 minutes.
    const deadline = this.devices.get(did)?.startConfirmationDeadline;
    const remaining = deadline === undefined ? 0 : deadline - Date.now();
    const intervalMs = this.pendingCommandRefresh.has(did) ? 0 : this.pollInterval(did) * 1000;
    const delay = remaining > 0 ? Math.min(remaining, intervalMs) : intervalMs;
    const timer = setTimeout(async () => {
      if (this.pollingStopped) return;
      this.devicePollingTimers.set(did, null);
      this.pendingCommandRefresh.delete(did);

      // Each accepted report is a new snapshot, even for an unchanged operating
      // mode. A superseded poll must not publish or reset the live polling state.
      const before = this.lastDeviceStatus.get(did);
      const superseded = () => this.pollingStopped || this.pendingCommandRefresh.has(did) || this.lastDeviceStatus.get(did) !== before;
      try {
        const status = await this.cloud.getDeviceProperties(did);
        if (superseded()) return;
        if (status) {
          this.handleDeviceStatus(did, status);
        } else {
          this.lastDeviceStatus.delete(did);
        }
      } catch (error) {
        if (superseded()) return;
        this.log.error(`Failed to get status for ${did}: ${error}`);
        this.lastDeviceStatus.delete(did);
      } finally {
        this.devicePollingTimers.delete(did);
        this.scheduleDevicePoll(did);
      }
    }, delay);

    this.devicePollingTimers.set(did, timer);
  }

  /**
   * Handle device status updates.
   *
   * @param did
   * @param status
   */
  private handleDeviceStatus(did: string, status: DeviceStatus): void {
    if (this.pollingStopped) return;

    const device = this.devices.get(did);
    if (!device) {
      return;
    }

    const previousInterval = this.pollInterval(did);
    const deadline = device.startConfirmationDeadline;
    this.lastDeviceStatus.set(did, status);
    const nextInterval = this.pollInterval(did);
    if (previousInterval !== nextInterval) {
      this.log.info(`Device ${did} state changed: polling interval now ${nextInterval}s (${this.isActive(did) ? 'active' : 'idle'})`);
    }

    this.log.debug(`Status update for ${device.name}: state=${status.state}, status=${status.status}, battery=${status.battery}%`);

    // Update Matter device attributes
    void device.updateStatus(status);
    if (previousInterval !== nextInterval || deadline !== device.startConfirmationDeadline) this.scheduleDevicePoll(did);
  }
}
