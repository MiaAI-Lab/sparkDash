import * as fs from 'node:fs/promises';
import { normalizePiFile } from '../../server/occupancy/piSchema.js';
import { loadRuntimeMetadata } from './runtimeMetadataAdapter.js';

/**
 * Native Pi metadata only. The helper owns `seen`; GET handlers never call this
 * reader. Files are private to the user, and a file left by a crashed session
 * expires on its own clock.
 */
export async function loadPi({ stateDir, now = Date.now, filesystem = fs, seen = new Map() } = {}) {
  return loadRuntimeMetadata({
    dirName: 'pi-sparkdash-occupancy',
    label: 'Pi',
    normalizeFile: normalizePiFile,
    stateDir,
    now,
    filesystem,
    seen,
  });
}
