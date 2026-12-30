'use strict';
// Publishes a new version: npm run release [patch|minor|major|current]
// Apps that are open pick it up within about five minutes, the others when they are opened.
//
// Safe to run again after a failure at any point: nobody sees anything until the very last
// step, and a version that never got that far is finished instead of skipped.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// run shows a command's output, read returns it. Both throw when the command fails.
function release({ root, bump = 'patch', run, read, npm, log = console.log }) {
  if (!['patch', 'minor', 'major', 'current'].includes(bump)) throw new Error('Use patch, minor, major or current');
  const pkg = () => JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const { owner, repo } = pkg().build.publish || {};
  if (!owner || !repo) throw new Error('Set build.publish.owner and build.publish.repo in package.json first');
  const at = ['--repo', `${owner}/${repo}`];
  const dirty = () => read('git', ['status', '--porcelain']);
  const head = () => read('git', ['rev-parse', 'HEAD']);
  // Asking for the whole list tells "not there" apart from "GitHub did not answer".
  const published = (v) => {
    const r = JSON.parse(read('gh', ['release', 'list', ...at, '--limit', '1000', '--json', 'tagName,isDraft'])).filter((x) => x.tagName === `v${v}`);
    return r.some((x) => !x.isDraft) ? 'yes' : r.length ? 'draft' : 'no';
  };
  // The commit a tag on GitHub points to. An annotated tag lists its commit last, as ^{}.
  const remoteTag = (v) => read('git', ['ls-remote', 'origin', `refs/tags/v${v}`, `refs/tags/v${v}^{}`]).split('\n').pop().split(/\s/)[0] || null;

  const branch = read('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== 'main') throw new Error(`Releases are made from main, and this is ${branch}`);
  if (dirty()) throw new Error('Commit your changes first');
  run('gh', ['auth', 'status']);
  run('git', ['fetch', 'origin', 'main']);
  if (read('git', ['rev-list', '--count', 'HEAD..FETCH_HEAD']) !== '0') throw new Error('GitHub has commits that are not here. Pull them first');

  let { version } = pkg();
  let tagged = remoteTag(version);
  const done = published(version) === 'yes';
  if (done && (bump === 'current' || tagged === head())) throw new Error(`${version} is already published. There is nothing new to release`);
  // Still unpublished, and not tagged on GitHub with other code: this is the version to publish.
  const finish = !done && (!tagged || tagged === head());
  if (!finish && bump === 'current') throw new Error(`v${version} is on GitHub with different code. Release a new version instead`);
  if (finish && bump !== 'current') log(`${version} was never published, so that is what goes out now.`);

  npm('test');
  if (!finish) {
    try {
      npm('version', bump, '--no-git-tag-version');
      version = pkg().version;
      tagged = remoteTag(version);
      if (tagged || published(version) !== 'no') throw new Error(`${version} already exists on GitHub`);
      run('git', ['commit', '-m', `Release ${version}`, '--', 'package.json', 'package-lock.json']);
    } catch (e) {
      run('git', ['checkout', 'HEAD', '--', 'package.json', 'package-lock.json']); // both were clean before
      throw e;
    }
  }

  const commit = head();
  fs.rmSync(path.join(root, 'dist'), { recursive: true, force: true });
  npm('run', 'dist');
  const names = [`SpotifyJammer-Setup-${version}.exe`, `SpotifyJammer-Setup-${version}.exe.blockmap`, 'latest.yml'];
  const files = names.map((f) => path.join('dist', f));
  for (const f of files) if (!fs.existsSync(path.join(root, f))) throw new Error(`Missing ${f}`);
  const yml = fs.readFileSync(path.join(root, 'dist', 'latest.yml'), 'utf8');
  if (!yml.split(/\r?\n/).includes(`version: ${version}`)) throw new Error(`latest.yml is not about ${version}`);
  if (dirty() || head() !== commit) throw new Error('The code changed while the installer was being built. Run this again');

  // Tag only now, so a build that fails can be fixed without using up the version number.
  const tag = `v${version}`;
  if (!tagged) run('git', ['tag', '-f', '-a', tag, '-m', `Release ${version}`]);
  // Both or neither, so there is never a tag without its code.
  run('git', ['push', '--atomic', 'origin', 'HEAD:refs/heads/main', ...(tagged ? [] : [`refs/tags/${tag}`])]);

  // Fill a draft, which nobody sees, and publish it once every file has arrived whole.
  if (published(version) === 'draft') run('gh', ['release', 'upload', tag, ...files, ...at, '--clobber']);
  else run('gh', ['release', 'create', tag, ...files, ...at, '--draft', '--verify-tag', '--title', `SpotifyJammer ${version}`, '--generate-notes']);
  const { assets } = JSON.parse(read('gh', ['release', 'view', tag, ...at, '--json', 'assets']));
  for (const [i, name] of names.entries()) {
    const size = fs.statSync(path.join(root, files[i])).size;
    if (!assets.some((a) => a.name === name && a.size === size)) throw new Error(`${name} did not upload completely. Run this again`);
  }
  run('gh', ['release', 'edit', tag, ...at, '--draft=false', '--latest']);
  log(`${version} is published.`);
}

module.exports = { release };

if (require.main === module) {
  if (!process.env.npm_execpath) throw new Error('Start this with: npm run release');
  const root = path.join(__dirname, '..');
  const run = (cmd, args) => { execFileSync(cmd, args, { cwd: root, stdio: 'inherit' }); };
  const read = (cmd, args) => execFileSync(cmd, args, { cwd: root, encoding: 'utf8' }).trim();
  const npm = (...args) => run(process.execPath, [process.env.npm_execpath, ...args]);
  release({ root, bump: process.argv[2], run, read, npm });
}
