import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [version, tag, dir] = process.argv.slice(2);
const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo } = process.env;
if (!version || !tag || !dir || !server || !repo) {
  throw new Error('Expected a version, release tag, asset directory and GitHub repository.');
}

const release = JSON.parse(readFileSync(join(dir, 'release.json'), 'utf8'));
if (release.tagName !== tag) {
  throw new Error(`Expected release ${tag}, got ${release.tagName}.`);
}
const assets = new Set(release.assets
  .filter((asset) => asset.state === 'uploaded' && asset.size > 0)
  .map((asset) => asset.name));

// Keep Tauri Action's current platform aliases and installer defaults.
const bundles = [
  { name: 'PrismReview_aarch64.app.tar.gz', targets: ['darwin-aarch64', 'darwin-aarch64-app'] },
  { name: 'PrismReview_x64.app.tar.gz', targets: ['darwin-x86_64', 'darwin-x86_64-app'] },
  { name: `PrismReview_${version}_x64_en-US.msi`, targets: ['windows-x86_64', 'windows-x86_64-msi'] },
  { name: `PrismReview_${version}_x64-setup.exe`, targets: ['windows-x86_64-nsis'] },
  { name: `PrismReview_${version}_amd64.AppImage`, targets: ['linux-x86_64', 'linux-x86_64-appimage'] },
  { name: `PrismReview_${version}_amd64.deb`, targets: ['linux-x86_64-deb'] },
];

const platforms = {};
for (const { name, targets } of bundles) {
  const signatureName = `${name}.sig`;
  for (const asset of [name, signatureName]) {
    if (!assets.has(asset)) throw new Error(`Missing release asset: ${asset}`);
  }
  const signature = readFileSync(join(dir, signatureName), 'utf8').trim();
  if (!signature) throw new Error(`Empty signature: ${signatureName}`);
  const url = `${server}/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
  for (const target of targets) {
    platforms[target] = { signature, url };
  }
}

const manifest = { version, notes: release.body ?? '', pub_date: new Date().toISOString(), platforms };
writeFileSync(join(dir, 'latest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`Generated latest.json for ${tag} with ${Object.keys(platforms).length} updater targets.`);
