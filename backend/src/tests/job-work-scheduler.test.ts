import { describe, it, expect } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';

import {
  exclusiveJobWorkSync,
  jobWorkSchedulerStatus,
  runJobWorkSyncTick,
  scheduleJobWorkReplicaMirror,
} from '../modules/job-work/scheduler.js';

describe('Job Work 4-sheet auto-sync scheduler', () => {
  it('skips cleanly when Live Sync is OFF or Google service key is unavailable', async () => {
    const off = await runJobWorkSyncTick({ isLiveSyncOn: async () => false });
    expect(off).toEqual({ ran: false, skippedReason: 'LIVE_SYNC_OFF' });

    const noKey = await runJobWorkSyncTick({ isLiveSyncOn: async () => true, hasGoogleKey: () => false });
    expect(noKey).toEqual({ ran: false, skippedReason: 'NO_GOOGLE_KEY' });
  });

  it('ingests all 3 source sheets and mirrors the replica sheet under exclusive lock', async () => {
    const events: string[] = [];
    const summary = {
      conversion: { outwardCount: 2, inwardCount: 1, rejected: 0, warnings: 0, status: 'SUCCESS' as const },
      fms: { outwardCount: 3, inwardCount: 2, rejected: 0, warnings: 0, status: 'SUCCESS' as const },
      gatePass: { outwardCount: 1, inwardCount: 1, rejected: 0, warnings: 0, status: 'SUCCESS' as const },
    };

    const res = await runJobWorkSyncTick({
      isLiveSyncOn: async () => true,
      hasGoogleKey: () => true,
      ingestAll: async () => {
        events.push('ingest');
        return summary;
      },
      mirrorReplica: async () => {
        events.push('replica');
        return { success: true };
      },
    });

    expect(res).toEqual({ ran: true });
    expect(events).toEqual(['ingest', 'replica']);
    expect(jobWorkSchedulerStatus()).toMatchObject({
      busy: false,
      lastError: null,
      lastSummary: summary,
    });
  });

  it('prevents concurrent overlapping runs via exclusiveJobWorkSync and debounces ERP mutation mirrors', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = exclusiveJobWorkSync(async () => {
      await gate;
      return 'done';
    });

    await expect(exclusiveJobWorkSync(async () => 'overlap')).rejects.toThrow(/already running/i);
    release();
    await expect(first).resolves.toBe('done');

    let mirrorCalls = 0;
    const deps = {
      forceInTest: true,
      isLiveSyncOn: async () => true,
      hasGoogleKey: () => true,
      mirrorReplica: async () => {
        mirrorCalls += 1;
        return { success: true };
      },
    };
    scheduleJobWorkReplicaMirror(25, deps);
    scheduleJobWorkReplicaMirror(25, deps);
    await new Promise((r) => setTimeout(r, 80));
    expect(mirrorCalls).toBe(1);
  });
});
