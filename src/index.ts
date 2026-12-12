import ConfigFile from 'spinal-lib-organ-monitoring';
import {
  Process,
  spinalCore,
  FileSystem,
  Model,
} from 'spinal-core-connectorjs_type';
import {
  SpinalGraphService,
  SpinalNode,
  SpinalGraph,
} from 'spinal-env-viewer-graph-service';
import {
  spinalAnalyticNodeManagerService,
  spinalAnalysisExecutionService,
  spinalAnalysisTriggerService,
  TRIGGER_TYPE,
  loadOrCreateAssignmentFile,
  readAssignment,
  cronScheduledTime,
} from 'spinal-model-analysis';
import type {
  IResolvedTrigger,
  ICOVBindingResult,
  ICOVBindingResolution,
  AnalysisExecutionResult,
  ExecutionMetadata,
  AnalysisAssignmentModel,
} from 'spinal-model-analysis';
import * as analysisModule from 'spinal-model-analysis';
import { CronJob } from 'cron';
import { performance } from 'perf_hooks';
import { covBindingKey, modelSnapshot, planCOVRefresh } from './covBindings';
import { HeldRuns, SkipCounter, formatDuration, isRunSkipped } from './runGuard';

require('dotenv').config();

/**
 * What spinal-model-analysis gives since 3.12.0. Read at run time, so this organ also builds and
 * runs with an older module: without them it holds no COV run before the module skips it (it
 * holds it after), and writes no heartbeat.
 */
const optionalModule = analysisModule as unknown as {
  /** Whether a run of the analysis (on this work node, or on all) would be skipped as overlapping. */
  wouldRunOverlap?: (analysisId: string, workNodeId?: string) => boolean;
  /** Writes this organ's sign of life in its assignment record, for the run health. */
  touchOrganHeartbeat?: (
    model: AnalysisAssignmentModel,
    heartbeat: { everyMs: number; startedAt?: number; moduleVersion?: string; handling?: number }
  ) => void;
  VERSION?: string;
};

// ─────────────────────────────────────────────────────────
//  TYPES
// ─────────────────────────────────────────────────────────

interface COVBinding {
  triggerId?: string;
  inputRegister: string;
  workNode: SpinalNode<any>;
  model: Model;
  bindProcess: Process;
  threshold?: number;
  previousValue: unknown;
}

interface AnalyticHandle {
  /** The analysis node's id: the key of the module's run lock, and of the runs held here. */
  nodeId: string;
  intervals: NodeJS.Timeout[];
  cronJobs: CronJob[];
  bindings: COVBinding[];
  /** The analysis's COV triggers; its binds are re-synced with its work nodes on every sync. */
  covTriggers: IResolvedTrigger[];
  /** Work nodes already reported as not bindable, so a retry each sync doesn't repeat the warning. */
  warnedSkips: Set<string>;
  /** lastUpdate revision the analysis was set up with; used to detect config changes. */
  revision: number;
}

type HandledAnalytics = Map<string, AnalyticHandle>;

/** A COV run held while a run of its analysis is in progress (see runGuard). */
interface HeldCovRun {
  analysisNode: SpinalNode<any>;
  workNode: SpinalNode<any>;
  metadata: ExecutionMetadata;
  /** The setup the bind belongs to: a run held for a setup that was cleared since is dropped. */
  handle: AnalyticHandle;
}

// ─────────────────────────────────────────────────────────
//  CONNECTION ERROR HANDLER
// ─────────────────────────────────────────────────────────

//@ts-ignore
FileSystem.onConnectionError = (error_code: number) => {
  console.error(`[Organ] Connection error (code: ${error_code}). Exiting.`);
  process.exit(error_code);
};

// ─────────────────────────────────────────────────────────
//  MAIN CLASS
// ─────────────────────────────────────────────────────────

class SpinalOrganAnalysis {
  private handledAnalytics: HandledAnalytics = new Map();
  private graph!: SpinalGraph<any>;

  /** This organ's name = key of its assignment file in the hub (/etc/Organs/Analysis/<name>). */
  private readonly organName: string = process.env.ORGAN_NAME ?? 'spinal-organ-analysis';
  /** Who the execution reports say ran the analysis: this organ. */
  private readonly reportSource = { kind: 'organ' as const, name: this.organName };
  /**
   * Live assignment record for this organ, or null if it couldn't be loaded (in which case
   * the organ falls back to running everything). When the record's `enabled` is false, the
   * organ also runs everything — assignment is fully opt-in.
   */
  private assignment: AnalysisAssignmentModel | null = null;

  /** When this process started: part of its heartbeat. */
  private readonly startedAt = Date.now();
  /** Triggers skipped per analysis since its last run ended (a run was still in progress). */
  private readonly skips = new SkipCounter();
  /** COV runs held until the run in progress of their analysis is over. */
  private readonly heldCov = new HeldRuns<HeldCovRun>();
  private warnedHeartbeat = false;

  // ─── INITIALIZATION ──────────────────────────────────

  public async init(): Promise<void> {
    console.log('[Organ] Connecting to hub...');
    const host = process.env.SPINALHUB_PORT
      ? `${process.env.SPINALHUB_IP}:${process.env.SPINALHUB_PORT}`
      : process.env.SPINALHUB_IP;
    const url = `${process.env.SPINALHUB_PROTOCOL}://${process.env.USER_ID}:${process.env.USER_PASSWORD}@${host}/`;
    const conn = spinalCore.connect(url);

    ConfigFile.init(
      conn,
      process.env.ORGAN_NAME ?? 'spinal-organ-analysis',
      process.env.ORGAN_TYPE ?? 'analysis',
      process.env.SPINALHUB_IP!,
      parseInt(process.env.SPINALHUB_PORT ?? '7777')
    );

    this.graph = await new Promise<SpinalGraph<any>>((resolve, reject) => {
      spinalCore.load(
        conn,
        process.env.DIGITALTWIN_PATH ?? '/__users__/admin/Digital twin',
        (graph: any) => resolve(graph),
        () => {
          console.error('[Organ] Failed to load graph. Check config.');
          reject(new Error('Graph load failed'));
        }
      );
    });

    await SpinalGraphService.setGraph(this.graph);
    console.log('[Organ] Graph loaded.');

    // Load (or create) this organ's assignment file. Absent/disabled → run everything.
    try {
      this.assignment = await loadOrCreateAssignmentFile(this.organName, conn);
      const state = readAssignment(this.assignment);
      console.log(
        `[Organ] Assignment ready for "${this.organName}": ` +
        (state.enabled
          ? `ASSIGNED mode — ${state.analytics.length} analytic(s) assigned.`
          : 'run-all mode (assignment disabled).')
      );
    } catch (e: any) {
      console.error(
        `[Organ] Could not load assignment file for "${this.organName}"; running in run-all mode. ${e?.message ?? e}`
      );
      this.assignment = null;
    }
  }

  // ─── POLLING LOOP ─────────────────────────────────────

  /**
   * Scans all analysis contexts and sets up triggers for new/active analyses.
   * Clears triggers for analyses that have been removed or deactivated.
   *
   * Only analyses whose lifecycle status is "Active" are started/bound. Analyses
   * that are "Inactive" (the default) are left parked — present in the database
   * but not running. Flipping the status attribute takes effect on the next sync.
   */
  public async syncAnalytics(): Promise<void> {
    const contexts = await spinalAnalyticNodeManagerService.getContexts(this.graph);
    // Tracks analyses that should currently be running (exist AND status=Active AND assigned).
    const runningIds = new Set<string>();

    // Read the assignment record fresh each sync so api-server changes (enable/disable, add/
    // remove) take effect on the next poll without a restart. Disabled or unloaded → run all.
    const assignment = readAssignment(this.assignment);
    const assignedSet = new Set(assignment.analytics);
    if (assignment.enabled) {
      console.log(
        `[Organ] Assignment mode ON — will handle ${assignedSet.size} assigned Active analytic(s).`
      );
    }

    for (const context of contexts) {
      const analysisNodes = await spinalAnalyticNodeManagerService.getAnalysisNodesByContextNode(context);

      for (const analysisNode of analysisNodes) {
        // server_id is stable per-node across processes in modern BOS — the key assignment
        // uses (matches what the api-server/front send) and our internal handledAnalytics key.
        const id = String(analysisNode._server_id);

        // Gate on lifecycle status — only run Active analyses.
        const isActive = await spinalAnalyticNodeManagerService.isAnalysisActive(analysisNode);
        if (!isActive) continue; // Inactive → leave parked (cleanup below stops it if it was running)

        // Assignment gate (opt-in load splitting): when enabled, only handle assigned analyses.
        // Not added to runningIds when skipped, so the cleanup pass stops it if it was running
        // here before being reassigned to another organ.
        if (assignment.enabled && !assignedSet.has(id)) continue;

        runningIds.add(id);

        const revision = spinalAnalyticNodeManagerService.getLastUpdate(analysisNode);
        const handle = this.handledAnalytics.get(id);

        if (handle) {
          // Already running — re-setup only if the analysis was updated since.
          if (handle.revision !== revision) {
            console.log(
              `[Organ] Analysis "${analysisNode.getName().get()}" (${id}) changed ` +
              `(rev ${handle.revision} → ${revision}). Re-assessing.`
            );
            this.clearAnalytic(id);
            await this.setupAnalysis(analysisNode, revision);
            continue;
          }
          // Same definition, but its work nodes may have changed (e.g. tickets created or
          // deleted since): bind the new ones, unbind the removed ones.
          await this.refreshCOVBindings(analysisNode, handle);
          continue;
        }

        await this.setupAnalysis(analysisNode, revision);
      }
    }

    // Cleanup: stop analyses no longer running — either removed from the graph
    // or deactivated (status flipped to Inactive).
    for (const [id] of this.handledAnalytics) {
      if (!runningIds.has(id)) {
        console.log(`[Organ] Analysis ${id} removed or deactivated. Clearing triggers.`);
        this.clearAnalytic(id);
      }
    }
  }

  // ─── ANALYSIS SETUP ───────────────────────────────────

  private async setupAnalysis(analysisNode: SpinalNode<any>, revision: number = 0): Promise<void> {
    const id = String(analysisNode._server_id);
    const name = analysisNode.getName().get();
    console.log(`[Organ] Setting up analysis: ${name} (${id})`);

    const handle: AnalyticHandle = {
      nodeId: analysisNode.getId().get(),
      intervals: [],
      cronJobs: [],
      bindings: [],
      covTriggers: [],
      warnedSkips: new Set(),
      revision,
    };
    this.handledAnalytics.set(id, handle);

    let triggers: IResolvedTrigger[];
    try {
      triggers = await spinalAnalysisTriggerService.getTriggerConfig(analysisNode);
    } catch (e: any) {
      console.error(`[Organ] Failed to load triggers for ${name}: ${e.message}`);
      return;
    }

    if (triggers.length === 0) {
      console.log(`[Organ] No triggers configured for ${name}. Skipping.`);
      return;
    }

    for (const trigger of triggers) {
      switch (trigger.type) {
        case TRIGGER_TYPE.INTERVAL_TIME:
          this.setupIntervalTrigger(analysisNode, trigger, handle);
          break;
        case TRIGGER_TYPE.CRON:
          this.setupCronTrigger(analysisNode, trigger, handle);
          break;
        case TRIGGER_TYPE.COV:
          this.registerCOVTrigger(analysisNode, trigger, handle);
          break;
        default:
          console.warn(`[Organ] Unknown trigger type: ${(trigger as any).type}`);
      }
    }

    // Bind every COV trigger on the current work nodes (later syncs keep these binds up to date).
    await this.refreshCOVBindings(analysisNode, handle);
  }

  // ─── INTERVAL TRIGGER ─────────────────────────────────

  private setupIntervalTrigger(
    analysisNode: SpinalNode<any>,
    trigger: IResolvedTrigger,
    handle: AnalyticHandle
  ): void {
    const ms = trigger.intervalTimeMs;
    if (!ms || ms <= 0) {
      console.warn(`[Organ] Invalid interval for ${analysisNode.getName().get()}`);
      return;
    }
    console.log(`[Organ]   → Interval trigger: ${ms}ms${trigger.id ? ` (${trigger.id})` : ''}`);

    const interval = setInterval(() => {
      this.executeAnalysis(analysisNode, {
        referenceTime: Date.now(),
        trigger: {
          id: trigger.id,
          type: TRIGGER_TYPE.INTERVAL_TIME,
        },
      });
    }, ms);

    handle.intervals.push(interval);
  }

  // ─── CRON TRIGGER ─────────────────────────────────────

  private setupCronTrigger(
    analysisNode: SpinalNode<any>,
    trigger: IResolvedTrigger,
    handle: AnalyticHandle
  ): void {
    const expression = trigger.cronExpression;
    if (!expression) {
      console.warn(`[Organ] Invalid cron expression for ${analysisNode.getName().get()}`);
      return;
    }
    console.log(`[Organ]   → Cron trigger: "${expression}"${trigger.id ? ` (${trigger.id})` : ''}`);

    let warnedAboutTime = false;
    const cronJob = new CronJob(expression, () => {
      // The run stands for the time it was scheduled for, not the moment the timer fired (a few
      // ms later, more when the organ is busy): its points land exactly on 10:00, "the last hour"
      // is 09:00 → 10:00, and a replay of the same slot overwrites the same point.
      const firedAt = Date.now();
      let referenceTime = firedAt;
      try {
        referenceTime = cronScheduledTime(expression, firedAt);
      } catch (error: any) {
        if (!warnedAboutTime) {
          warnedAboutTime = true;
          console.warn(
            `[Organ] Cannot tell the scheduled time of "${expression}" for ${analysisNode.getName().get()} ` +
            `(${error?.message ?? error}); its runs are stamped with the time they start.`
          );
        }
      }
      this.executeAnalysis(analysisNode, {
        referenceTime,
        trigger: {
          id: trigger.id,
          type: TRIGGER_TYPE.CRON,
        },
      });
    });
    cronJob.start();
    handle.cronJobs.push(cronJob);
  }

  // ─── COV TRIGGER ──────────────────────────────────────

  private registerCOVTrigger(
    analysisNode: SpinalNode<any>,
    trigger: IResolvedTrigger,
    handle: AnalyticHandle
  ): void {
    const registerName = trigger.inputRegister;
    if (!registerName) {
      console.warn(`[Organ] COV trigger without a block to watch for ${analysisNode.getName().get()}`);
      return;
    }
    // Since module 3.11.0 a COV trigger watches a block (blockRef); before, a register.
    console.log(
      `[Organ]   → COV trigger on ${trigger.blockRef ? 'block' : 'register'} "${trigger.blockRef ?? registerName}"` +
      (trigger.threshold !== undefined ? ` (threshold: ${trigger.threshold})` : '') +
      (trigger.id ? ` (${trigger.id})` : '')
    );
    handle.covTriggers.push(trigger);
  }

  /**
   * Brings an analysis's COV binds in line with its CURRENT work nodes. Runs at setup and on every
   * sync, so a work node that appears later (e.g. a ticket created after the organ started) is
   * bound within one poll interval, and one that disappears (a deleted ticket) is unbound. Only the
   * work nodes missing a bind run the input workflow. If the work nodes can't be resolved, the
   * existing binds are kept as they are.
   */
  private async refreshCOVBindings(analysisNode: SpinalNode<any>, handle: AnalyticHandle): Promise<void> {
    if (handle.covTriggers.length === 0) return;
    const name = analysisNode.getName().get();

    let workNodes: SpinalNode<any>[];
    try {
      workNodes = await spinalAnalysisTriggerService.resolveCOVWorkNodes(analysisNode);
    } catch (e: any) {
      console.error(`[Organ] COV work-node resolution failed for ${name}: ${e.message}. Keeping the current binds.`);
      return;
    }

    const { keep, drop, toBind } = planCOVRefresh(handle.bindings, workNodes, handle.covTriggers);
    for (const binding of drop) binding.model.unbind(binding.bindProcess);
    handle.bindings = keep;

    let added = 0;
    if (toBind.length > 0) {
      let resolution: ICOVBindingResolution;
      try {
        resolution = await spinalAnalysisTriggerService.resolveCOVBindings(analysisNode, toBind);
      } catch (e: any) {
        console.error(`[Organ] COV binding resolution failed for ${name}: ${e.message}`);
        resolution = { bindings: [], skipped: [] };
      }

      const bound = new Set(
        handle.bindings.map((b) => covBindingKey(b.workNode, { id: b.triggerId, inputRegister: b.inputRegister }))
      );
      for (const binding of resolution.bindings) {
        const trigger = handle.covTriggers.find(
          (t) => t.id === binding.triggerId && t.inputRegister === binding.inputRegister
        );
        if (!trigger) continue;
        const key = covBindingKey(binding.workNode, trigger);
        if (bound.has(key)) continue;
        if (this.bindCOV(analysisNode, trigger, binding, handle)) {
          bound.add(key);
          added++;
        }
      }
      for (const skip of resolution.skipped) {
        this.warnOnce(
          handle,
          `${skip.workNode.getId().get()}|${skip.triggerId ?? ''}|${skip.inputRegister ?? ''}|${skip.reason}`,
          `[Organ] "${name}": not binding "${skip.workNode.getName().get()}" yet — ${skip.reason}. Retried on every sync.`
        );
      }
    }

    if (added > 0 || drop.length > 0) {
      console.log(`[Organ] "${name}": COV binds +${added} / -${drop.length} → ${handle.bindings.length} active`);
    }
  }

  /** Binds one work node's model for one COV trigger. Returns false if the model can't be bound. */
  private bindCOV(
    analysisNode: SpinalNode<any>,
    trigger: IResolvedTrigger,
    binding: ICOVBindingResult,
    handle: AnalyticHandle
  ): boolean {
    const registerName = trigger.inputRegister!;
    const model = binding.model as Model;
    if (!model || typeof model.bind !== 'function') {
      this.warnOnce(
        handle,
        `${binding.workNode.getId().get()}|${trigger.id ?? ''}|${registerName}|not bindable`,
        `[Organ] COV model of "${registerName}" on "${binding.workNode.getName().get()}" is not bindable. Skipping.`
      );
      return false;
    }

    // Compared by content: an attribute model's get() returns a new object on every call.
    let previousValue: unknown = modelSnapshot(model);

    const bindProcess = model.bind(() => {
      const currentValue = modelSnapshot(model);

      // Threshold check
      if (trigger.threshold !== undefined) {
        const prev = Number(previousValue);
        const curr = Number(currentValue);
        if (!isNaN(prev) && !isNaN(curr) && Math.abs(curr - prev) <= trigger.threshold) {
          return; // Change below threshold, skip
        }
      }

      // Skip if value unchanged
      if (currentValue === previousValue) return;

      previousValue = currentValue;
      // COV fires per bound model, so only run the work node that owns it —
      // not the whole analysis (which would re-run every work node).
      this.executeAnalysisForWorkNode(analysisNode, binding.workNode, {
        referenceTime: Date.now(),
        trigger: {
          id: trigger.id,
          type: TRIGGER_TYPE.COV,
          inputRegister: registerName,
          threshold: trigger.threshold,
        },
      }, handle);
    }, false);

    handle.bindings.push({
      triggerId: trigger.id,
      inputRegister: registerName,
      workNode: binding.workNode,
      model,
      bindProcess,
      threshold: trigger.threshold,
      previousValue,
    });
    return true;
  }

  private warnOnce(handle: AnalyticHandle, key: string, message: string): void {
    if (handle.warnedSkips.has(key)) return;
    handle.warnedSkips.add(key);
    console.warn(message);
  }

  // ─── EXECUTION ────────────────────────────────────────

  /**
   * Runs the analysis on all its work nodes (a time trigger). A trigger that fires while a run of
   * the analysis is still in progress is skipped by the module — not a failure: it is counted,
   * and told once (see noteSkippedTrigger).
   */
  private async executeAnalysis(
    analysisNode: SpinalNode<any>,
    metadata: ExecutionMetadata
  ): Promise<void> {
    const name = analysisNode.getName().get();
    const startTime = performance.now();
    let ran = true;

    try {
      // The run's report is kept with the analysis (its last runs, its last failed ones).
      const result: AnalysisExecutionResult =
        await spinalAnalysisExecutionService.executeAnalysis(analysisNode, { ...metadata, report: this.reportSource });

      const elapsed = (performance.now() - startTime).toFixed(2);
      const succeeded = result.results.filter((r) => r.success).length;
      // Under the 'continue' policy a work node "succeeds" with blocks in error: say so, or a
      // partial run reads as a clean one.
      const blockErrors = countBlockErrors(result);
      console.log(
        `[Organ] Analysis "${name}" complete: ${succeeded}/${result.totalWorkNodes} succeeded` +
        `${blockErrors > 0 ? `, ${blockErrors} block error(s) — see its report` : ''} (${elapsed}ms)`
      );

      // Log failures
      for (const r of result.results) {
        if (!r.success) {
          console.error(`[Organ]   ✗ ${r.workNodeName}: ${r.error}`);
        }
      }
    } catch (e: any) {
      if (isRunSkipped(e)) {
        ran = false;
        this.noteSkippedTrigger(analysisNode, metadata);
        return;
      }
      const elapsed = (performance.now() - startTime).toFixed(2);
      console.error(`[Organ] Analysis "${name}" failed after ${elapsed}ms: ${e.message}`);
    } finally {
      if (ran) await this.afterRun(analysisNode, performance.now() - startTime);
    }
  }

  /**
   * Runs the analysis pipeline for a single work node (used by COV triggers,
   * which fire per bound model rather than for the whole analysis).
   *
   * A change that arrives while a run would overlap — a run on all the work nodes, or one on this
   * work node — is held and runs when that run is over: unlike a time trigger, the change does
   * not come again, and skipping it would leave the analysis on the old value.
   */
  private async executeAnalysisForWorkNode(
    analysisNode: SpinalNode<any>,
    workNode: SpinalNode<any>,
    metadata: ExecutionMetadata,
    handle: AnalyticHandle
  ): Promise<void> {
    const name = analysisNode.getName().get();
    const workNodeName = workNode.getName().get();

    if (optionalModule.wouldRunOverlap?.(analysisNode.getId().get(), workNode.getId().get())) {
      this.holdCovRun({ analysisNode, workNode, metadata, handle });
      return;
    }

    const startTime = performance.now();
    let ran = true;
    try {
      const result: AnalysisExecutionResult =
        await spinalAnalysisExecutionService.executeAnalysisForWorkNode(
          analysisNode,
          workNode,
          { ...metadata, report: this.reportSource }
        );

      const elapsed = (performance.now() - startTime).toFixed(2);
      const r = result.results[0];
      if (r?.success) {
        const blockErrors = countBlockErrors(result);
        console.log(
          `[Organ] Analysis "${name}" on "${workNodeName}" complete` +
          `${blockErrors > 0 ? `, ${blockErrors} block error(s) — see its report` : ''} (${elapsed}ms)`
        );
      } else {
        console.error(
          `[Organ] Analysis "${name}" on "${workNodeName}" failed (${elapsed}ms): ${r?.error}`
        );
      }
    } catch (e: any) {
      if (isRunSkipped(e)) {
        // A module without wouldRunOverlap, or a run that started in between: held all the same.
        ran = false;
        this.holdCovRun({ analysisNode, workNode, metadata, handle });
        return;
      }
      const elapsed = (performance.now() - startTime).toFixed(2);
      console.error(
        `[Organ] Analysis "${name}" on "${workNodeName}" failed after ${elapsed}ms: ${e.message}`
      );
    } finally {
      if (ran) await this.afterRun(analysisNode, performance.now() - startTime);
    }
  }

  // ─── OVERLAPPING TRIGGERS ─────────────────────────────

  /**
   * A time trigger fired while a run of the analysis was still in progress: the module skipped it
   * and kept a `skipped` report. Said once per streak — an interval shorter than its run would
   * otherwise write this line at every tick; the count comes when the run ends (afterRun).
   */
  private noteSkippedTrigger(analysisNode: SpinalNode<any>, metadata: ExecutionMetadata): void {
    if (!this.skips.note(analysisNode.getId().get())) return;
    const trigger = metadata.trigger;
    console.warn(
      `[Organ] Analysis "${analysisNode.getName().get()}": trigger ` +
      `${trigger?.type ?? ''}${trigger?.id ? ` "${trigger.id}"` : ''} skipped — its previous run is still in progress. ` +
      'Not a failure; further skips are counted until that run ends.'
    );
  }

  /** Holds a COV run until the run in progress of its analysis is over (one per work node and trigger). */
  private holdCovRun(run: HeldCovRun): void {
    const trigger = run.metadata.trigger;
    const key = covBindingKey(run.workNode, { id: trigger?.id, inputRegister: trigger?.inputRegister });
    if (this.heldCov.hold(run.handle.nodeId, key, run)) {
      console.log(
        `[Organ] Analysis "${run.analysisNode.getName().get()}" on "${run.workNode.getName().get()}": ` +
        'value changed during a run — held, it runs when that run is over.'
      );
    }
  }

  /**
   * After a run of an analysis ended (whatever its outcome): tells how many time triggers it
   * outlasted, then runs the COV changes held meanwhile, one after the other.
   */
  private async afterRun(analysisNode: SpinalNode<any>, elapsedMs: number): Promise<void> {
    // Called from a finally, at the end of a run nobody awaits (a timer, a bind): nothing may
    // escape from here, or it would be an unhandled rejection of the whole organ.
    try {
      const nodeId = analysisNode.getId().get();
      const skipped = this.skips.take(nodeId);
      if (skipped > 0) {
        console.warn(
          `[Organ] Analysis "${analysisNode.getName().get()}": ${skipped} trigger(s) skipped while it ran ` +
          `(${formatDuration(elapsedMs)}) — its runs outlast its triggers.`
        );
      }
      for (const held of this.heldCov.take(nodeId)) {
        // The analysis was removed, deactivated or changed since: its binds are gone, so is this run.
        if (this.handledAnalytics.get(String(held.analysisNode._server_id)) !== held.handle) continue;
        await this.executeAnalysisForWorkNode(held.analysisNode, held.workNode, held.metadata, held.handle);
      }
    } catch (e: any) {
      console.error(`[Organ] After a run of an analysis, the held COV runs could not all be started: ${e?.message ?? e}`);
    }
  }

  // ─── HEARTBEAT ────────────────────────────────────────

  /**
   * Writes this organ's sign of life in its assignment record (module 3.12.0): the run health
   * reads it to tell an analysis that does not run because its organ stopped.
   */
  public heartbeat(everyMs: number): void {
    const touch = optionalModule.touchOrganHeartbeat;
    if (!this.assignment || typeof touch !== 'function') return;
    try {
      touch(this.assignment, {
        everyMs,
        startedAt: this.startedAt,
        moduleVersion: optionalModule.VERSION,
        handling: this.handledAnalytics.size,
      });
    } catch (e: any) {
      if (!this.warnedHeartbeat) {
        this.warnedHeartbeat = true;
        console.warn(`[Organ] Heartbeat not written: ${e?.message ?? e}`);
      }
    }
  }

  // ─── CLEANUP ──────────────────────────────────────────

  private clearAnalytic(id: string): void {
    const handle = this.handledAnalytics.get(id);
    if (!handle) return;

    for (const interval of handle.intervals) clearInterval(interval);
    for (const cronJob of handle.cronJobs) cronJob.stop();
    for (const binding of handle.bindings) {
      binding.model.unbind(binding.bindProcess);
    }
    const dropped = this.heldCov.clear(handle.nodeId);
    if (dropped > 0) console.log(`[Organ] Analysis ${id}: ${dropped} held COV run(s) dropped with its binds.`);
    this.skips.clear(handle.nodeId);

    this.handledAnalytics.delete(id);
  }
}

/** The blocks in error of a run whose work nodes went on (errorPolicy 'continue'). */
function countBlockErrors(result: AnalysisExecutionResult): number {
  return result.results.reduce(
    (sum, r) => sum + (r.blockFailures ?? []).filter((failure) => failure.reason === 'error').length,
    0
  );
}

// ─────────────────────────────────────────────────────────
//  ENTRY POINT
// ─────────────────────────────────────────────────────────

async function main() {
  const organ = new SpinalOrganAnalysis();
  await organ.init();
  await organ.syncAnalytics();

  // A sign of life on its own timer: a long sync (a large graph, a hub that answers late) is not
  // a stopped organ.
  const heartbeatInterval = Math.max(5000, parseInt(process.env.HEARTBEAT_TIMER ?? '30000'));
  organ.heartbeat(heartbeatInterval);
  setInterval(() => organ.heartbeat(heartbeatInterval), heartbeatInterval);

  // Periodically re-sync to pick up new/removed analyses
  const pollInterval = parseInt(process.env.UPDATE_ANALYTIC_QUEUE_TIMER ?? '30000');
  // Two syncs running at once would both set up a new analysis, and the first
  // setup's intervals and binds would keep running alongside the second's. A sync
  // can outlast the interval: a large graph, or loads waiting for the hub to come back.
  let syncing = false;
  setInterval(async () => {
    if (syncing) return;
    syncing = true;
    try {
      await organ.syncAnalytics();
    } catch (e: any) {
      console.error(`[Organ] Sync error: ${e.message}`);
    } finally {
      syncing = false;
    }
  }, pollInterval);
}

main().catch((e) => {
  console.error('[Organ] Fatal error:', e);
  process.exit(1);
});
