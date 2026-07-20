'use strict';
// Destination drive checks. The dest_root lives on the external drive; if the
// drive is unplugged the mount path disappears, so existence of the *volume
// root* is our "is the drive connected?" signal.

const fs = require('fs');
const path = require('path');

// The volume mount point is the first two path segments under /Volumes,
// e.g. "/Volumes/My Passport". We treat that as the drive; dest_root may be a
// sub-folder of it (which we create on demand).
function volumeRootOf(destRoot) {
  const parts = destRoot.split(path.sep); // ['', 'Volumes', 'My Passport', 'mac-backup']
  if (parts[1] === 'Volumes' && parts[2]) return path.join('/Volumes', parts[2]);
  return destRoot; // non-/Volumes dest (e.g. a local test dir): treat dest itself as the drive
}

function isConnected(destRoot) {
  try {
    const vol = volumeRootOf(destRoot);
    return fs.existsSync(vol) && fs.statSync(vol).isDirectory();
  } catch { return false; }
}

// True only if the volume is present AND accepts writes. Catches the case where
// macOS has remounted the drive read-only after an I/O error. Uses access(W_OK)
// — no actual file write, so it's cheap enough to poll.
function isWritable(destRoot) {
  try {
    const vol = volumeRootOf(destRoot);
    if (!fs.existsSync(vol)) return false;
    fs.accessSync(vol, fs.constants.W_OK);
    return true;
  } catch { return false; }
}

// State for the UI indicator: 'connected' | 'readonly' | 'disconnected'.
function driveState(destRoot) {
  if (!isConnected(destRoot)) return 'disconnected';
  return isWritable(destRoot) ? 'connected' : 'readonly';
}

// Ensure dest_root/{current,versions} exist. Only call when connected.
function ensureDestDirs(destRoot) {
  fs.mkdirSync(path.join(destRoot, 'current'), { recursive: true });
  fs.mkdirSync(path.join(destRoot, 'versions'), { recursive: true });
}

module.exports = { isConnected, isWritable, driveState, ensureDestDirs, volumeRootOf };
