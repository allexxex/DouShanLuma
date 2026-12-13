import {
  readFileSync,
  readdirSync,
  existsSync,
  realpathSync,
  mkdirSync,
  writeFileSync,
  copyFileSync,
} from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { createRequire } from 'node:module';
const stage = process.argv[2],
  out = join(stage, 'ThirdParty');
mkdirSync(out, { recursive: true });
const read = (p) => JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
const notice = [],
  seen = new Set();
function body(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((x) => x.isFile() && /^(licen[sc]e|copying|thirdpartynotices|notice)([.-]|$)/i.test(x.name))
    .map((x) => readFileSync(join(dir, x.name), 'utf8'))
    .join('\n');
}
function visit(path) {
  const dir = realpathSync(path);
  if (seen.has(dir)) return;
  seen.add(dir);
  const pkg = read(join(dir, 'package.json'));
  notice.push(pkg.name + ' ' + pkg.version + ' · ' + JSON.stringify(pkg.license || '') + '\n' + body(dir));
  const req = createRequire(join(dir, 'package.json'));
  for (const name of Object.keys(pkg.dependencies || {})) {
    const child = (req.resolve.paths(name) || [])
      .map((x) => join(x, name))
      .find((x) => existsSync(join(x, 'package.json')));
    if (child) visit(child);
  }
}
for (const name of Object.keys(read('package.json').dependencies)) visit(resolve('node_modules', name));
writeFileSync(join(out, 'JavaScript.txt'), notice.join('\n\n'));
const assets = read('apps/windows-agent/obj/project.assets.json');
const nus = [];
for (const [id, lib] of Object.entries(assets.libraries)) {
  if (lib.type !== 'package') continue;
  const dir = Object.keys(assets.packageFolders)
    .map((x) => join(x, lib.path))
    .find(existsSync);
  if (!dir) continue;
  const spec = readdirSync(dir).find((x) => x.endsWith('.nuspec'));
  const xml = spec ? readFileSync(join(dir, spec), 'utf8') : '';
  const license = xml.match(/<license[^>]*>([^<]+)<\/license>/i)?.[1] || '';
  nus.push(id + ' · ' + license + '\n' + body(dir));
}
writeFileSync(join(out, 'NuGet.txt'), nus.join('\n\n'));
const dotRoot = process.argv[3] || process.env.DOTNET_ROOT || join(process.env.ProgramFiles, 'dotnet');
for (const f of ['LICENSE.txt', 'ThirdPartyNotices.txt'])
  if (existsSync(join(dotRoot, f))) copyFileSync(join(dotRoot, f), join(out, 'DotNet-' + basename(f)));
