'use strict';
// Publishes a new version: npm run release [patch|minor|major]
// Everyone who has the app gets it the next time they open it.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: 'inherit' });
if (!process.env.npm_execpath) throw new Error('Start this with: npm run release');
const npm = (...args) => run(process.execPath, [process.env.npm_execpath, ...args]);
const read = (cmd, args) => execFileSync(cmd, args, { cwd: root, encoding: 'utf8' }).trim();
const pkg = () => JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

const bump = process.argv[2] || 'patch';
if (!['patch', 'minor', 'major', 'current'].includes(bump)) throw new Error('Use patch, minor, major or current');
const { owner, repo } = pkg().build.publish || {};
if (!owner || !repo) throw new Error('Set build.publish.owner and build.publish.repo in package.json first');
if (read('git', ['status', '--porcelain'])) throw new Error('Commit your changes first');
run('gh', ['auth', 'status']);
npm('test');
if (bump !== 'current') npm('version', bump, '-m', 'Release %s'); // commits and tags
else run('git', ['tag', `v${pkg().version}`]);
const { version } = pkg();
fs.rmSync(path.join(root, 'dist'), { recursive: true, force: true });
npm('run', 'dist');
const files = [`SpotifyJammer-Setup-${version}.exe`, `SpotifyJammer-Setup-${version}.exe.blockmap`, 'latest.yml'].map((f) => path.join('dist', f));
for (const f of files) if (!fs.existsSync(path.join(root, f))) throw new Error(`Missing ${f}`);
run('git', ['push', '--follow-tags', 'origin', 'HEAD']);
run('git', ['push', 'origin', `v${version}`]);
// gh uploads every file before making the release visible, so nobody sees half an update.
run('gh', ['release', 'create', `v${version}`, ...files, '--repo', `${owner}/${repo}`, '--title', `SpotifyJammer ${version}`, '--generate-notes']);
