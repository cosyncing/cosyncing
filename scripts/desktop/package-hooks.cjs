const { execFileSync } = require('node:child_process');
const { join } = require('node:path');

// The app bundle and undici are already in the file list. Do not collect
// unrelated dependencies from the root workspace or rebuild them.
exports.beforeBuild = () => false;

// Apple Silicon requires an ad hoc seal after repackaging. Passing "-" to
// electron-builder itself still searches the user's signing identities.
exports.afterPack = ({ appOutDir, packager }) => {
  const app = join(appOutDir, packager.appInfo.productFilename + '.app');
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
};
