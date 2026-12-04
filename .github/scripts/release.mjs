import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'

const TYPES = {
  feat: 'Features',
  fix: 'Bug Fixes',
  perf: 'Performance',
  refactor: 'Refactor',
  docs: 'Documentation',
  style: 'Styles',
  test: 'Tests',
  build: 'Build',
  ci: 'CI',
  chore: 'Chores',
  revert: 'Reverts'
}

const ORDER = ['feat', 'fix', 'perf', 'refactor', 'docs', 'style', 'test', 'build', 'ci', 'chore', 'revert', 'other']

function git(args, options = {}) {
  return execFileSync('git', args, { encoding: 'utf8', ...options })
}

function collectCommits(range) {
  const raw = git(['log', range, '--no-merges', '--pretty=format:%H%x1f%s%x1f%b%x1e'])
  return raw
    .split('\x1e')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [hash, subject, body = ''] = entry.split('\x1f')
      return { hash: hash.trim(), subject: subject.trim(), body: body.trim() }
    })
}

function classify(commit) {
  const subject = commit.subject.replace(/^[^A-Za-z]+/, '')
  const match = /^(?<type>[a-zA-Z]+)(?:\((?<scope>[^)]*)\))?(?<breaking>!)?:\s*(?<desc>.+)$/.exec(subject)
  if (!match) {
    return { hash: commit.hash, type: 'other', scope: '', desc: commit.subject, breaking: /BREAKING[ -]CHANGE/.test(commit.body) }
  }
  const type = match.groups.type.toLowerCase()
  const breaking = Boolean(match.groups.breaking) || /BREAKING[ -]CHANGE/.test(commit.body)
  return {
    hash: commit.hash,
    type: Object.hasOwn(TYPES, type) ? type : 'other',
    scope: match.groups.scope || '',
    desc: match.groups.desc.trim(),
    breaking
  }
}

function renderSection(version, date, classified) {
  const buckets = new Map()
  for (const item of classified) {
    const key = item.type
    if (!buckets.has(key)) buckets.set(key, [])
    buckets.get(key).push(item)
  }
  const lines = [`## v${version} (${date})`, '']
  for (const key of ORDER) {
    const items = buckets.get(key)
    if (!items?.length) continue
    lines.push(`### ${TYPES[key] ?? 'Other Changes'}`)
    for (const item of items) {
      const scope = item.scope ? `**${item.scope}:** ` : ''
      const breaking = item.breaking ? '**BREAKING** ' : ''
      lines.push(`- ${breaking}${scope}${item.desc} (${item.hash.slice(0, 7)})`)
    }
    lines.push('')
  }
  return lines.join('\n').trimEnd() + '\n'
}

function updateChangelog(section) {
  const existing = existsSync('CHANGELOG.md') ? readFileSync('CHANGELOG.md', 'utf8') : ''
  const body = existing.replace(/^#\s+Changelog\s*\n+/i, '').trim()
  const next = `# Changelog\n\n${section}\n${body ? `${body}\n` : ''}`
  writeFileSync('CHANGELOG.md', next)
}

function setOutput(key, value) {
  const file = process.env.GITHUB_OUTPUT
  if (file) appendFileSync(file, `${key}=${value}\n`)
}

function describeTag(pattern) {
  try {
    return git(['describe', '--tags', '--abbrev=0', '--match', pattern], { stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

/** 返回当前 HEAD 可达、且名字匹配 pattern 的 tag 列表 */
function tagsMatching(pattern) {
  try {
    return git(['tag', '--merged', 'HEAD', '--list', pattern])
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

function tagExists(tag) {
  try {
    git(['rev-parse', '-q', '--verify', `refs/tags/${tag}`], { stdio: ['ignore', 'pipe', 'ignore'] })
    return true
  } catch {
    return false
  }
}

function main() {
  // 工作流在北京时间 00:00 触发，用 UTC+8 取当天日期作为版本号
  const beijing = new Date(Date.now() + 8 * 60 * 60 * 1000)
  const date = beijing.toISOString().slice(0, 10)
  const baseVersion = date.replace(/-/g, '.')

  // 一天只发一次：若今天已有发布 tag，跳过。
  // push/schedule 都会触发本流程，这条守卫是防止重复发版的关键。
  const todayTags = tagsMatching(`v${baseVersion}*`)
  if (todayTags.length > 0) {
    console.log(`北京时间 ${date} 已有发布 tag（${todayTags.join('、')}），跳过。`)
    setOutput('skip', 'true')
    return
  }

  let tag = describeTag('v[0-9]*')
  if (!tag) tag = describeTag('release-baseline*')
  if (!tag) {
    // fork 历史里的旧 tag 与当前分支不相连，无法作为范围起点。
    // 在当前 HEAD 建一个基线 tag，本次跳过，之后从基线开始统计。
    git(['tag', 'release-baseline'])
    console.log('未找到可达的基线 tag，已在当前 HEAD 创建 release-baseline 并跳过本次发布。')
    setOutput('skip', 'true')
    setOutput('baseline_created', 'true')
    return
  }
  const range = `${tag}..HEAD`
  const commits = collectCommits(range)

  if (commits.length === 0) {
    console.log(`自 ${tag} 以来没有新提交，跳过发布。`)
    setOutput('skip', 'true')
    return
  }

  let version = baseVersion
  let newTag = `v${version}`
  for (let n = 2; tagExists(newTag); n += 1) {
    version = `${baseVersion}-${n}`
    newTag = `v${version}`
  }

  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  pkg.version = version
  writeFileSync('package.json', `${JSON.stringify(pkg, null, 2)}\n`)

  const classified = commits.map(classify)
  const section = renderSection(version, date, classified)
  updateChangelog(section)

  const notesFile = process.env.NOTES_FILE || '.release-notes.md'
  writeFileSync(notesFile, section)

  console.log(`发布版本: ${newTag}，共 ${commits.length} 个提交`)
  setOutput('skip', 'false')
  setOutput('version', version)
  setOutput('tag', newTag)
  setOutput('notes_file', notesFile)
}

main()
