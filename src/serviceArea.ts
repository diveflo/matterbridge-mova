/**
 * Matter Service Area metadata and per-cleaning-job progress.
 *
 * @file serviceArea.ts
 * @license Apache-2.0
 */

import { CommonAreaNamespaceTag as Area } from 'matterbridge/matter';
import { ServiceArea } from 'matterbridge/matter/clusters';

import { MovaState, MovaStatus, type DeviceStatus, type RoomInfo } from './types.js';
import { RvcOperationalStateValue as Operational, RvcRunModeValue as Mode } from './rvcModes.js';

const Progress = ServiceArea.OperationalStatus;
const START_CONFIRMATION_MS = 120_000;

// MOVA seg_inf.type values use a different namespace from Matter's Common Area tags.
const areaTypes: Partial<Record<number, number>> = {
  1: Area.LivingRoom.tag,
  2: Area.PrimaryBedroom.tag,
  3: Area.Study.tag,
  4: Area.Kitchen.tag,
  5: Area.Dining.tag,
  6: Area.Bathroom.tag,
  7: Area.Balcony.tag,
  8: Area.Corridor.tag,
  9: Area.UtilityRoom.tag,
  10: Area.Closet.tag,
  12: Area.Office.tag,
  13: Area.Gym.tag,
  14: Area.RecreationRoom.tag,
  15: Area.Bedroom.tag,
};

export function serviceAreas(rooms: RoomInfo[]): ServiceArea.Area[] {
  return rooms.map(({ id, name, roomType, floorNumber }) => ({
    areaId: id,
    mapId: null,
    areaInfo: {
      locationInfo: { locationName: name, floorNumber: floorNumber ?? null, areaType: areaTypes[roomType ?? 0] ?? null },
      landmarkInfo: null,
    },
  }));
}

export interface AreaReport {
  currentArea: number | null;
  progress?: ServiceArea.Progress[];
}

const dockBreaks = new Set([MovaStatus.ReturningWashing, MovaStatus.Washing, MovaStatus.SelfWashing, MovaStatus.BackWashing, MovaStatus.AutoEmptying, MovaStatus.FillingWater]);

/** Keep the requested work separate from physical location. Never infer a route from selection order. */
export class RoomProgress {
  private job?: { targets: number[]; singleTarget?: number; awaitingStartUntil?: number; serviced: Set<number> };
  // Omitted position means no new sample. An explicit null invalidates the last one.
  private position?: number | null;

  constructor(private supported: number[]) {}

  start(targets: number[]): AreaReport {
    this.position = undefined;
    // Allow a stale immediate refresh, but never attach a much later scheduled run to this command.
    this.job = { targets: [...targets], singleTarget: targets.length === 1 ? targets[0] : undefined, awaitingStartUntil: Date.now() + START_CONFIRMATION_MS, serviced: new Set() };
    return this.report();
  }

  updateRooms(supported: number[]): void {
    this.supported = supported;
    if (this.position != null && !supported.includes(this.position)) this.position = null;
    if (this.job) {
      this.job.targets = this.job.targets.filter((id) => supported.includes(id));
      if (!this.job.targets.length) this.job = undefined;
    }
  }

  pause(): AreaReport | undefined {
    return this.job && this.report();
  }

  finish(cancelled: boolean, currentArea: number | null = null): AreaReport | undefined {
    if (!this.job) return;
    const { targets, serviced } = this.job;
    this.position = undefined;
    this.job = undefined;
    return {
      currentArea,
      progress: targets.map((areaId) => ({
        areaId,
        status: cancelled ? Progress.Skipped : serviced.has(areaId) ? Progress.Completed : Progress.Pending,
        totalOperationalTime: null,
      })),
    };
  }

  update(status: DeviceStatus, runMode: number, operational: number, failed: boolean, selection: number[]): AreaReport | undefined {
    const { state, status: activity, currentArea } = status;
    if (failed || operational === Operational.Error || state === MovaState.Error || activity === MovaStatus.Error) return this.finish(true);

    const paused = operational === Operational.Paused || state === MovaState.Paused;
    const dockBreak = dockBreaks.has(activity) || state === MovaState.Washing || state === MovaState.ReturningAutoEmpty;
    const returning = activity === MovaStatus.BackHome || state === MovaState.GoCharging || state === MovaState.Returning;
    const cleaning = runMode === Mode.Cleaning && operational === Operational.Running && !paused && !dockBreak && !returning;
    if (this.job?.awaitingStartUntil !== undefined && Date.now() > this.job.awaitingStartUntil) {
      this.job = undefined;
      this.position = undefined;
    }
    if (cleaning && !this.job) {
      // App, scheduled and already-running jobs have no confirmed Matter target.
      this.position = undefined;
      this.job = { targets: [...selection], serviced: new Set() };
    }
    const job = this.job;
    if (currentArea !== undefined) {
      this.position = currentArea !== null && this.supported.includes(currentArea) ? currentArea : null;
      // Location can also be known outside a job. Leave the last progress list intact.
      if (!job) return { currentArea: this.position };
    }
    if (!job) return;
    if (dockBreak) this.position = undefined;
    if (paused || dockBreak) return this.report();

    if (cleaning) {
      job.awaitingStartUntil = undefined;
      // With an unrestricted selection, add rooms as they are observed.
      if (!selection.length && this.position != null && !job.targets.includes(this.position)) job.targets.push(this.position);
      const active = this.position ?? job.singleTarget;
      if (active !== undefined && job.targets.includes(active)) job.serviced.add(active);
      // Only a confirmed segment clean can corroborate an inferred room location.
      // Generic cleaning can still identify the requested service without locating the robot.
      const inferred = this.position === undefined && activity === MovaStatus.SegmentCleaning ? job.singleTarget : undefined;
      return this.report(active, inferred);
    }

    // The immediate post-command read can still show the previous idle state.
    if (job.awaitingStartUntil !== undefined || (state === MovaState.Unknown && activity === MovaStatus.Unknown)) return;
    return this.finish(false, currentArea === undefined ? null : this.position);
  }

  private report(active?: number, inferred?: number): AreaReport {
    return {
      currentArea: this.position ?? inferred ?? null,
      progress: (this.job?.targets ?? []).map((areaId) => ({
        areaId,
        status: areaId === active ? Progress.Operating : Progress.Pending,
        totalOperationalTime: null,
      })),
    };
  }
}
