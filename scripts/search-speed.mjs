import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { stopSearchDaemon } from '../src/daemon/client.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lex-'));
const vault = path.join(root, 'vault');
fs.mkdirSync(vault);
const cli = path.resolve(process.argv[3] ?? 'dist/optsidian');
const env = {
  ...process.env,
  XDG_CACHE_HOME: root,
  XDG_CONFIG_HOME: root,
  OPTSIDIAN_SEARCH_DAEMON_RUNTIME_DIR: path.join(root, 'rpc'),
  OPTSIDIAN_SEARCH_DAEMON_BINARY: cli,
  OPTSIDIAN_SEARCH_EXTRA_LANGS: 'ko',
  OPTSIDIAN_SEARCH_DAEMON_IDLE_MS: '60000',
};
const count = Number(process.argv[2] ?? 500);
let seed = 73;
function random(n) {
  seed = (seed * 16807) % 2147483647;
  return seed % n;
}
const nouns =
  '모형 학습 실험 결과 방법 연구 자료 분포 이론 과정 단계 문서 변수 관계 평가 지표 성능 입력 출력 분석 기법 방법론 측정 비교 자료집 검증 그래프 수준 조건 문장 관점'.split(
    ' ',
  );
const suffix = '은 는 이 가 에서 으로 부터 와 까지 보다 만 에 도 의 로 를'.split(' ');
function word() {
  return (
    nouns[random(nouns.length)] +
    (random(4) ? '' : nouns[random(14)] + nouns[random(14)]) +
    suffix[random(suffix.length)]
  );
}
let bytes = 0;
const distinct = new Set();
for (let i = 0; i < count; i++) {
  let body = i % 23 === 0 ? '은하수 관측소 telescope\n' : '';
  while (Buffer.byteLength(body) < 50330) body += Array.from({ length: 14 }, word).join(' ') + '.\n';
  for (const term of body.split(/[.\s]+/u)) distinct.add(term);
  bytes += Buffer.byteLength(body);
  fs.writeFileSync(path.join(vault, i + '.md'), body);
}
console.log({ count, bytes, distinct: distinct.size, root });
function run(...args) {
  const start = performance.now();
  const out = JSON.parse(
    execFileSync(process.execPath, [cli, ...args, 'vault-path=' + vault, 'format=json'], {
      env,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    }),
  );
  if (!out.ok) throw Error(JSON.stringify(out));
  console.log(
    args.join(' '),
    Math.round(performance.now() - start),
    out.matches?.map((m) => m.path),
    out.warnings ?? [],
    out.buildTiming?.phases,
    out.concurrency?.rss ?? out.concurrency?.processRssBytes,
  );
  return out;
}
try {
  run('index', 'rebuild');
  const store = path.join(root, 'optsidian', 'search');
  console.log(
    'index bytes',
    fs.readdirSync(store, { recursive: true }).reduce((sum, name) => {
      const s = fs.statSync(path.join(store, name));
      return sum + (s.isFile() ? s.size : 0);
    }, 0),
  );
  run('index', 'status');
  await stopSearchDaemon(env);
  for (const query of ['은하수', '은하수', 'telescope', '관측소', '자료 분석']) run('search', query, 'limit=5');
  run('index', 'status');
  fs.appendFileSync(path.join(vault, '0.md'), '\n빙하탐사\n');
  const immediate = run('search', '빙하탐사', 'limit=5');
  if (immediate.matches[0]?.path !== '0.md') throw Error('first search missed edit');
  run('index', 'refresh');
  const updated = run('search', '빙하탐사', 'limit=5');
  if (updated.matches[0]?.path !== '0.md') throw Error('published edit missing');
  fs.appendFileSync(path.join(vault, '1.md'), '\n관측기록\n');
  run('index', 'refresh');
  run('search', '관측기록', 'limit=5');
  await delay(33000);
  run('index', 'status');
} finally {
  await stopSearchDaemon(env);
  fs.rmSync(root, { recursive: true, force: true });
}
