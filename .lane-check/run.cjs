// Runs on the GitHub machine: types, words and the listed tests of one package, four at a time. Prints one "LANE" line per result.
const fs = require('fs'), path = require('path'), { spawn } = require('child_process')
const pack = process.argv[2], root = process.cwd(), dir = path.join(root, pack)
const wanted = fs.readFileSync(path.join(__dirname, 'tests.txt'), 'utf8').split(/\r?\n/).map(l => l.trim()).filter(Boolean).filter(l => l.startsWith(pack + ' ')).map(l => l.slice(pack.length + 1))
const run = (name, command, args, minutes = 12) => new Promise(done => {
  const start = Date.now(); let out = ''
  const child = spawn(command, args, { cwd: dir, shell: command !== process.execPath })
  const stop = setTimeout(() => { out += '\n(stopped: longer than ' + minutes + ' minutes)'; child.kill() }, minutes * 60000)
  child.stdout.on('data', d => { out += d }); child.stderr.on('data', d => { out += d })
  child.on('close', code => {
    clearTimeout(stop); const secs = Math.round((Date.now() - start) / 1000)
    console.log(`LANE ${code === 0 ? 'green' : 'RED'} ${pack} ${name} ${secs}s`)
    if (code !== 0) for (const line of out.trim().split(/\r?\n/).filter(l => !/^(PASS|ok )|^\[password-hash\]|node:internal|^ *at async /.test(l)).slice(wanted.length <= 30 ? -160 : -14)) console.log(`LANE   | ${line.slice(0, 400)}`)
    done(code === 0)
  })
})
;(async () => {
  const jobs = [() => run('types', 'npm', ['run', '-s', 'typecheck'], 20)]
  if (pack === 'frontend') jobs.push(() => run('words', 'npm', ['run', '-s', 'verify:i18n']))
  for (const test of wanted) jobs.push(() => run(test, process.execPath, [pack === 'cloudflare' ? 'scripts/' + test : 'tests/' + test]))
  let red = 0, next = 0; const total = jobs.length
  await Promise.all([0, 1, 2, 3].map(async () => { while (next < total) { const job = jobs[next++]; if (!await job()) red++ } }))
  console.log(`LANE done ${pack}: ${total} checks, ${red} red`)
  process.exit(red ? 1 : 0)
})()
