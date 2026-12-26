import * as fs from 'node:fs/promises';
import { normalizeOmpFile } from '../../server/occupancy/piSchema.js';
import { loadRuntimeMetadata } from './runtimeMetadataAdapter.js';

/**
 * Native oh-my-pi metadata only. The helper owns `seen`; GET handlers never
 * call this reader. Files are private to the user, and a file left by a
 * crashed session expires on its own clock.
 */
export async function loadOmp({ stateDir, now = Date.now, filesystem = fs, seen = new Map() } = {}) {
  return loadRuntimeMetadata({
    dirName: 'omp-sparkdash-occupancy',
    label: 'oh-my-pi',
    normalizeFile: normalizeOmpFile,
    stateDir,
    now,
    filesystem,
    seen,
  });
}
