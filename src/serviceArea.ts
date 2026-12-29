/**
 * Matter Service Area metadata and per-cleaning-job progress.
 *
 * @file serviceArea.ts
 * @license Apache-2.0
 */

import { CommonAreaNamespaceTag as Area } from 'matterbridge/matter';
import { ServiceArea } from 'matterbridge/matter/clusters';

import { MovaState, MovaStatus, type DeviceStatus, type RoomCleaningResult, type RoomInfo, type RoomTracking } from './types.js';
import { RvcOperationalStateValue as Operational, RvcRunModeValue as Mode } from './rvcModes.js';

const Progress = ServiceArea.OperationalStatus;
const START_CONFIRMATION_MS = 120_000;
// Includes the trip back to the dock. The S70 sends its record after charging starts.
const RESULT_WINDOW_MS = 10 * 60_000;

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
  selectedAreas?: number[];
  currentArea: number | null;
  progress?: ServiceArea.Progress[];
}

const dockBreaks = new Set([MovaStatus.ReturningWashing, MovaStatus.Washing, MovaStatus.SelfWashing, MovaStatus.BackWashing, MovaStatus.AutoEmptying, MovaStatus.FillingWater]);

function newJob(targets: number[]) {
  return {
    targets: [...targets],
    unrestricted: targets.length === 0,
    startedAt: Date.now(),
    cleaning: false,
    segment: false,
    serviced: new Set<number>(),
    completed: new Set<number>(),
    hasProgress: false,
  };
}

/** Keep the requested work separate from physical location. Never infer a route from selection order. */
export class RoomProgress {
  private job?: ReturnType<typeof newJob> & {
    // A live app plan is temporary. Keep the controller's next Start selection separate.
    external?: { previousSelection?: number[]; plan: Set<number> };
    singleTarget?: number;
    awaitingStartUntil?: number;
    firstMap?: RoomTracking;
    lastActive?: number;
    returningAt?: number;
  };
  // Omitted position means no new sample. An explicit null invalidates the last one.
  private position?: number | null;

  constructor(private supported: number[]) {}

  // Expire on the next input. The last published list remains available in
  // Matter even if no record ever arrives. No timer or extra poll is needed.
  private expireResult(): void {
    if (this.job?.returningAt !== undefined && Date.now() - this.job.returningAt > RESULT_WINDOW_MS) this.job = undefined;
  }

  start(targets: number[], startedAt = Date.now()): AreaReport {
    // A live report before the cloud acknowledgement can look like an external start.
    const selection = this.restoreSelection();
    this.position = undefined;
    // Allow a stale immediate refresh, but never attach a much later scheduled run to this command.
    this.job = { ...newJob(targets), startedAt, singleTarget: targets.length === 1 ? targets[0] : undefined, awaitingStartUntil: Date.now() + START_CONFIRMATION_MS };
    return { ...this.report(), ...selection };
  }

  controllerSelection(current: readonly number[]): readonly number[] {
    return this.job?.external?.previousSelection ?? current;
  }

  selectionChanged(): void {
    // A successful SelectAreas takes precedence over a temporary app selection.
    if (this.job?.external) this.job.external.previousSelection = undefined;
  }

  private restoreSelection(): Pick<AreaReport, 'selectedAreas'> {
    const previous = this.job?.external?.previousSelection;
    if (!previous) return {};
    this.selectionChanged();
    return { selectedAreas: previous };
  }

  updateRooms(supported: number[]): void {
    this.supported = supported;
    if (this.position != null && !supported.includes(this.position)) this.position = null;
    if (this.job) {
      const external = this.job.external;
      if (external) {
        external.previousSelection = external.previousSelection?.filter((id) => supported.includes(id));
        for (const id of external.plan) if (!supported.includes(id)) external.plan.delete(id);
      }
      this.job.targets = this.job.targets.filter((id) => supported.includes(id));
      if (!this.job.unrestricted && !this.job.targets.length) this.job = undefined;
    }
  }

  pause(): AreaReport | undefined {
    if (this.job) this.job.cleaning = false;
    return this.job && this.report();
  }

  /** Map messages can arrive between status packets, or after the job has ended. */
  observeMap(sample: RoomTracking): AreaReport | undefined {
    this.expireResult();
    const job = this.job;
    if (!job || sample.receivedAt < job.startedAt) return;
    const returning = job.returningAt !== undefined;
    if (!job.cleaning && !returning) {
      if (job.awaitingStartUntil !== undefined) job.firstMap = sample;
      return;
    }
    const { completed, pending, currentArea } = sample;
    if (!returning && currentArea !== undefined) this.position = currentArea !== null && this.supported.includes(currentArea) ? currentArea : null;
    if (!returning && job.unrestricted) {
      for (const id of [...(completed ?? []), ...(pending ?? [])]) {
        if (!this.supported.includes(id)) continue;
        job.external?.plan.add(id);
        if (!job.targets.includes(id)) job.targets.push(id);
      }
      this.addObservedRoom();
    }
    // A doorway crossing does not complete a room. Require explicit evidence.
    const previousCount = job.completed.size;
    for (const id of completed ?? []) {
      if (job.targets.includes(id) && !pending?.includes(id)) job.completed.add(id);
    }
    // Status is processed first for a combined MQTT packet. Accept explicit
    // completions from its map, but never activate rooms crossed on the way home.
    if (returning) return job.completed.size > previousCount ? this.report() : undefined;
    if (completed?.length || pending?.length) job.hasProgress = true;
    if (currentArea === undefined && this.position != null && job.completed.has(this.position)) this.position = null;
    return this.report(this.position ?? job.singleTarget);
  }

  /** Match the cleaning record to the previous run, never an active or future one. */
  applyResult(result: RoomCleaningResult): AreaReport | undefined {
    this.expireResult();
    const job = this.job;
    if (job?.returningAt === undefined) return;
    // The device reports whole seconds and may start several seconds after the command.
    const earliest = Math.floor(job.startedAt / 1000) * 1000;
    const latest = Math.min(job.startedAt + START_CONFIRMATION_MS, job.returningAt);
    if (result.startedAt < earliest || result.startedAt > latest) return;
    if (result.outcome !== 1) return this.finish(true);

    // A job outcome alone is not per-room evidence. Only fill the one gap left
    // by the S70 when the last room it operated in never moves to the done list.
    const remaining = job.targets.filter((id) => !job.completed.has(id) && !result.blocked.includes(id));
    if (remaining.length === 1 && remaining[0] === job.lastActive) job.completed.add(remaining[0]);
    return this.finish(false, null, result.blocked);
  }

  finish(cancelled: boolean, currentArea: number | null = null, blocked: number[] = []): AreaReport | undefined {
    this.expireResult();
    if (!this.job) return;
    const { targets, serviced, completed, hasProgress, segment } = this.job;
    // Keep the existing fallback for generic cleans without per-room progress.
    if (!cancelled && !segment && !hasProgress) {
      for (const id of serviced) completed.add(id);
    }
    const selection = this.restoreSelection();
    this.position = undefined;
    this.job = undefined;
    return {
      ...selection,
      currentArea,
      progress: targets.map((areaId) => ({
        areaId,
        status: completed.has(areaId) ? Progress.Completed : cancelled || blocked.includes(areaId) ? Progress.Skipped : Progress.Pending,
        totalOperationalTime: null,
      })),
    };
  }

  update(status: DeviceStatus, runMode: number, operational: number, failed: boolean, selection: number[]): AreaReport | undefined {
    this.expireResult();
    const { state, status: activity, currentArea } = status;
    if (failed || operational === Operational.Error || state === MovaState.Error || activity === MovaStatus.Error) return this.finish(true);

    // On the S70 state=1 can persist throughout status=18 (segment cleaning).
    const paused = operational === Operational.Paused;
    const dockBreak = dockBreaks.has(activity) || state === MovaState.Washing || state === MovaState.ReturningAutoEmpty;
    const returning = activity === MovaStatus.BackHome || state === MovaState.GoCharging || state === MovaState.Returning;
    const cleaning = runMode === Mode.Cleaning && operational === Operational.Running && !dockBreak && !returning;
    if (this.job?.returningAt !== undefined) {
      if (!cleaning) return;
      this.job = undefined;
    }
    if (this.job?.awaitingStartUntil !== undefined && Date.now() > this.job.awaitingStartUntil) {
      this.job = undefined;
      this.position = undefined;
    }
    if (cleaning && !this.job) {
      // App, scheduled and already-running jobs have no confirmed Matter target.
      this.position = undefined;
      this.job = { ...newJob([]), external: { previousSelection: [...selection], plan: new Set() } };
    }
    const job = this.job;
    if (job) {
      job.cleaning = cleaning;
      if (cleaning && job.firstMap) {
        this.observeMap(job.firstMap);
        job.firstMap = undefined;
      }
    }
    if (currentArea !== undefined) {
      this.position = currentArea !== null && this.supported.includes(currentArea) ? currentArea : null;
      // Location can also be known outside a job. Leave the last progress list intact.
      if (!job) return { currentArea: this.position };
    }
    if (!job) return;
    if (dockBreak) this.position = undefined;
    if (paused || dockBreak) return this.report();

    if (cleaning) {
      if (activity === MovaStatus.SegmentCleaning && !job.segment) {
        job.segment = true;
        // Generic cleaning can precede status 18. Discard rooms known only from transit.
        if (job.external) {
          job.targets = [...job.external.plan];
          job.lastActive = undefined;
        }
      }
      job.awaitingStartUntil = undefined;
      this.addObservedRoom();
      const active = this.position ?? job.singleTarget;
      if (active !== undefined && job.targets.includes(active)) job.serviced.add(active);
      // Only a confirmed segment clean can corroborate an inferred room location.
      // Generic cleaning can still identify the requested service without locating the robot.
      const inferred = this.position === undefined && activity === MovaStatus.SegmentCleaning ? job.singleTarget : undefined;
      return this.report(active, inferred);
    }

    // The immediate post-command read can still show the previous idle state.
    if (job.awaitingStartUntil !== undefined || (state === MovaState.Unknown && activity === MovaStatus.Unknown)) return;
    if (job.segment) {
      job.returningAt = Date.now();
      this.position = undefined;
      return { ...this.report(), ...this.restoreSelection() };
    }
    return this.finish(false, currentArea === undefined ? null : this.position);
  }

  private addObservedRoom(): void {
    const job = this.job;
    // During a MOVAhome segment clean only the task lists identify targets.
    if (!job?.unrestricted || (job.external && job.segment)) return;
    if (this.position != null && !job.targets.includes(this.position)) job.targets.push(this.position);
  }

  private report(active?: number, inferred?: number): AreaReport {
    if (active !== undefined && this.job?.targets.includes(active) && !this.job.completed.has(active)) this.job.lastActive = active;
    const report: AreaReport = {
      currentArea: this.position ?? inferred ?? null,
      progress: (this.job?.targets ?? []).map((areaId) => ({
        areaId,
        status: this.job?.completed.has(areaId) ? Progress.Completed : areaId === active ? Progress.Operating : Progress.Pending,
        totalOperationalTime: null,
      })),
    };
    if (this.job?.external?.previousSelection) report.selectedAreas = this.job.segment ? [...this.job.targets] : [];
    return report;
  }
}
