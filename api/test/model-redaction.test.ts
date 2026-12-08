import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ModelRedactor, mergeRedactionCounts, redactionTotal } from '../src/model-redaction.ts'

test('standard：键值对里的密码、token 按上下文打码，保留结构', () => {
  const redactor = new ModelRedactor('standard')
  const input = [
    '{"password":"hunter2","apiKey":"sk-abcdefghijklmnopqrstuvwx"}',
    'DB_PASSWORD=mysql-root-pass',
    'redis.conf: requirepass = "r3dis-secret"',
    '--token=abc12345',
    '?access_token=query-secret&page=1',
  ].join('\n')
  const output = redactor.redactText(input)
  assert.equal(output.includes('hunter2'), false)
  assert.equal(output.includes('mysql-root-pass'), false)
  assert.equal(output.includes('r3dis-secret'), false)
  assert.equal(output.includes('abc12345'), false)
  assert.equal(output.includes('query-secret'), false)
  assert.match(output, /"password":"\[\[REDACTED:SECRET#1\]\]"/)
  assert.match(output, /DB_PASSWORD=\[\[REDACTED:SECRET#3\]\]/)
  assert.match(output, /page=1/)
  const counts = redactor.takeCounts()
  assert.equal(counts.secret_value, 6)
})

test('standard：中文标点紧贴秘密时也能识别，且不吞掉后文', () => {
  const redactor = new ModelRedactor('standard')
  const input = '日志里看到，password=中文秘密，以及 Authorization: Bearer abcdefghijklmnop，请继续排查'
  const output = redactor.redactText(input)
  assert.equal(output.includes('中文秘密'), false)
  assert.equal(output.includes('abcdefghijklmnop'), false)
  assert.match(output, /，password=\[\[REDACTED:SECRET#1\]\]，以及/)
  assert.match(output, /Authorization: Bearer \[\[REDACTED:AUTHORIZATION#1\]\]，请继续排查/)
  const counts = redactor.takeCounts()
  assert.equal(counts.secret_value, 1)
  assert.equal(counts.authorization, 1)
})

test('standard：K8s 字段和排查标识不能被误杀', () => {
  const redactor = new ModelRedactor('standard')
  const input = [
    'secretName: checkout-db',
    'secretKeyRef: { name: checkout-db, key: password }',
    'serviceAccountToken: not-a-secret',
    'automountServiceAccountToken: true',
    'tokenReview: allowed',
    'passwordPolicy: strong',
    'BYPASS=1',
    'COMPASS=west',
    'pod uid 3f2a9c1e-8b7d-4c6a-9d21-abcdef123456',
    'image registry.local/app@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  ].join('\n')
  assert.equal(redactor.redactText(input), input)
  assert.equal(redactionTotal(redactor.takeCounts()), 0)
})

test('standard：Authorization、DSN、JWT、常见 token 和 PEM 私钥', () => {
  const redactor = new ModelRedactor('standard')
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----'
  const input = [
    'Authorization: Bearer abcdefghijklmnop',
    'mysql://root:mysql-pass@10.0.0.8:3306/app',
    'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart',
    'token ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    pem,
    '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkq\n',
  ].join('\n')
  const output = redactor.redactText(input)
  assert.equal(output.includes('abcdefghijklmnop'), false)
  assert.equal(output.includes('mysql-pass'), false)
  assert.equal(output.includes('eyJhbGciOiJIUzI1NiJ9'), false)
  assert.equal(output.includes('ghp_abcdefghijklmnopqrstuvwxyz0123456789'), false)
  assert.equal(output.includes('MIIEowIBAAKCAQEA'), false)
  assert.equal(output.includes('MIIEvQIBADANBgkq'), false)
  assert.match(output, /Authorization: Bearer \[\[REDACTED:AUTHORIZATION#1\]\]/)
  assert.match(output, /mysql:\/\/root:\[\[REDACTED:DSN#1\]\]@10\.0\.0\.8:3306/)
  assert.match(output, /\[\[REDACTED:PRIVATE_KEY#1\]\]\n\[\[REDACTED:PRIVATE_KEY#2\]\]\n?$/)
  const counts = redactor.takeCounts()
  assert.equal(counts.authorization, 1)
  assert.equal(counts.dsn, 1)
  assert.equal(counts.token, 2)
  assert.equal(counts.private_key, 2)
})

test('standard：未闭合 PEM 只替换正文，不吞掉后面的 Pod 事件和堆栈', () => {
  const redactor = new ModelRedactor('standard')
  const input = [
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW',
    'QyNTUxOQAAACDAxx',
    '后面还有 Pod 事件 OOMKilled 和堆栈信息',
    'java.lang.NullPointerException',
  ].join('\n')
  const output = redactor.redactText(input)
  assert.equal(output.includes('b3BlbnNzaC1rZXktdjEAAAAA'), false)
  assert.equal(output.includes('QyNTUxOQAAACDAxx'), false)
  assert.match(
    output,
    /^\[\[REDACTED:PRIVATE_KEY#1\]\]\n后面还有 Pod 事件 OOMKilled 和堆栈信息\njava\.lang\.NullPointerException$/,
  )
  assert.equal(redactor.takeCounts().private_key, 1)

  // 日志里常见的字面量 \n 转义同样只吃 base64 正文。
  const escaped = new ModelRedactor('standard')
  const escapedOutput = escaped.redactText(
    '-----BEGIN OPENSSH PRIVATE KEY-----\\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW\\n后面还有 Pod 事件 OOMKilled',
  )
  assert.equal(escapedOutput.includes('b3BlbnNzaC1rZXktdjEAAAAA'), false)
  assert.match(escapedOutput, /^\[\[REDACTED:PRIVATE_KEY#1\]\]\\n后面还有 Pod 事件 OOMKilled$/)
  assert.equal(escaped.takeCounts().private_key, 1)
})

test('standard：URL 密码带裸 @ 时按最后一个 @ 切分，不泄漏后半段', () => {
  const redactor = new ModelRedactor('standard')
  const input = [
    'mysql://root:MyP@ssw0rd@db.internal:3306/app',
    'redis://:RedisP@ss@cache.internal:6379/0',
    'postgres://user:p%40ss@db:5432/x',
    'jdbc:mysql://root:secret@db/x',
    '"url":"https://admin:p@ss@host/api"',
    '[db](https://ops:p)ass@db.internal/app)',
    'postgres://app:Tr0ub4dor&3#x@pg:5432/db',
    'mysql://root:p@ss?word@db:1/dbs',
    'https://svc:a/b#c?d@host:8443/api',
    'mysql://a:b@h1,c=1;redis://c:d@h2',
    'mysql://root:p@db/db?user_email=ops@corp.com',
    'mysql://root:p?s=1@db/db',
    'mysql://root:p&x=1@db/db',
    'mysql://root:p/q=1@db/db',
    'http://example.com:8080/path',
    'http://user@example.com/path',
  ].join('\n')
  const output = redactor.redactText(input)
  assert.equal(output.includes('MyP'), false)
  assert.equal(output.includes('ssw0rd'), false)
  assert.equal(output.includes('RedisP'), false)
  assert.equal(output.includes('ss@'), false)
  assert.equal(output.includes('p%40ss'), false)
  assert.equal(output.includes('secret'), false)
  assert.equal(output.includes('p)ass'), false)
  // URL 保留字符出现在密码里时，不能把 authority 截断导致整条 DSN 漏掉。
  assert.equal(output.includes('Tr0ub4dor'), false)
  assert.equal(output.includes('ss?word'), false)
  assert.equal(output.includes('a/b#c?d'), false)
  assert.match(output, /postgres:\/\/app:\[\[REDACTED:DSN#\d+\]\]@pg:5432\/db/)
  assert.match(output, /mysql:\/\/root:\[\[REDACTED:DSN#\d+\]\]@db:1\/dbs/)
  assert.match(output, /https:\/\/svc:\[\[REDACTED:DSN#\d+\]\]@host:8443\/api/)
  // 一行两个 URL 不能并成一条；query 里的邮箱不能把 host 顶掉。
  assert.match(
    output,
    /mysql:\/\/a:\[\[REDACTED:DSN#\d+\]\]@h1,c=1;redis:\/\/c:\[\[REDACTED:DSN#\d+\]\]@h2/,
  )
  assert.match(output, /mysql:\/\/root:\[\[REDACTED:DSN#\d+\]\]@db\/db\?user_email=ops@corp\.com/)
  // 第一个 @ 之前的 ? & / 属于密码，不能当成 query 起点而跳过。
  assert.equal(output.includes('p?s=1'), false)
  assert.equal(output.includes('p&x=1'), false)
  assert.equal(output.includes('p/q=1'), false)
  assert.equal((output.match(/mysql:\/\/root:\[\[REDACTED:DSN#\d+\]\]@db\/db/g) ?? []).length, 4)
  assert.match(output, /mysql:\/\/root:\[\[REDACTED:DSN#1\]\]@db\.internal:3306\/app/)
  assert.match(output, /redis:\/\/:\[\[REDACTED:DSN#2\]\]@cache\.internal:6379\/0/)
  assert.match(output, /postgres:\/\/user:\[\[REDACTED:DSN#3\]\]@db:5432\/x/)
  assert.match(output, /jdbc:mysql:\/\/root:\[\[REDACTED:DSN#4\]\]@db\/x/)
  assert.match(output, /"url":"https:\/\/admin:\[\[REDACTED:DSN#5\]\]@host\/api"/)
  assert.match(output, /\[db\]\(https:\/\/ops:\[\[REDACTED:DSN#6\]\]@db\.internal\/app\)/)
  // 没有 userinfo 的 URL、只有用户名没有密码的 URL 不能误伤端口。
  assert.match(output, /http:\/\/example\.com:8080\/path/)
  assert.match(output, /http:\/\/user@example\.com\/path/)
  assert.equal(redactor.takeCounts().dsn, 15)
  // 再扫一遍占位符不应重复计数。
  redactor.redactText(output)
  assert.equal(redactor.takeCounts().dsn, undefined)
})

test('standard：命令行密码覆盖 mysql/redis/curl/sshpass，且不误杀端口', () => {
  const redactor = new ModelRedactor('standard')
  const input = [
    'mysql -h db.prod -u root -pS3cr3tP@ss -e "show databases"',
    'redis-cli -h 10.0.0.5 -a Str0ngPassw0rd ping',
    'curl -u admin:Pa55w0rd https://api.internal/',
    'sshpass -p Zr3x9Q ssh root@10.0.0.1',
    'docker run -p 8080:80 nginx',
    'ssh -p 22 root@host',
    'grep -a ERROR app.log',
    'mysql -P 3306 -h db',
  ].join('\n')
  const output = redactor.redactText(input)
  for (const secret of ['S3cr3tP@ss', 'Str0ngPassw0rd', 'Pa55w0rd', 'Zr3x9Q']) {
    assert.equal(output.includes(secret), false)
  }
  assert.match(output, /mysql -h db\.prod -u root -p\[\[REDACTED:SECRET#1\]\] -e "show databases"/)
  assert.match(output, /redis-cli -h 10\.0\.0\.5 -a \[\[REDACTED:SECRET#2\]\] ping/)
  assert.match(output, /curl -u admin:\[\[REDACTED:SECRET#3\]\] https:\/\/api\.internal\//)
  assert.match(output, /sshpass -p \[\[REDACTED:SECRET#4\]\] ssh root@10\.0\.0\.1/)
  // 非密码上下文不能误杀：docker/ssh 的 -p、grep 的 -a、mysql 的大写 -P 端口。
  assert.match(output, /docker run -p 8080:80 nginx/)
  assert.match(output, /ssh -p 22 root@host/)
  assert.match(output, /grep -a ERROR app\.log/)
  assert.match(output, /mysql -P 3306 -h db/)
  assert.deepEqual(redactor.takeCounts(), { secret_value: 4 })
})

test('standard：K8s env 的 name/value 配对和命令行长选项', () => {
  const redactor = new ModelRedactor('standard')
  const input = [
    'env:',
    '  - name: DB_PASSWORD',
    '    value: Abc123xyz',
    '  - name: LOG_LEVEL',
    '    value: debug',
    '  - name: API_TOKEN',
    '    value: "Tok3n" # 注释保留',
    '  - name: DB_PASSWORD_FILE',
    '    value: /run/secrets/pw',
    '  - name: db_password',
    '    value: LowerSecret',
    '{"name":"REDIS_PASSWORD","value":"JsonS3cret"}',
    '{"value":"JsonT0ken","name":"AUTH_TOKEN"}',
    'mongosh --password LongFlagPass --host db',
    'kubectl exec pod -- mysql -pExecPass -e "select 1"',
  ].join('\n')
  const output = redactor.redactText(input)
  for (const secret of ['Abc123xyz', 'Tok3n', 'JsonS3cret', 'JsonT0ken', 'LowerSecret', 'LongFlagPass', 'ExecPass']) {
    assert.equal(output.includes(secret), false)
  }
  assert.match(output, /- name: DB_PASSWORD\n    value: \[\[REDACTED:SECRET#\d+\]\]/)
  assert.match(output, /- name: API_TOKEN\n    value: "\[\[REDACTED:SECRET#\d+\]\]" # 注释保留/)
  assert.match(output, /- name: db_password\n    value: \[\[REDACTED:SECRET#\d+\]\]/)
  assert.match(output, /- name: LOG_LEVEL\n    value: debug/)
  // 只是名字里带 PASSWORD、实际不是密码的值不能动。
  assert.match(output, /- name: DB_PASSWORD_FILE\n    value: \/run\/secrets\/pw/)
  assert.match(output, /--password \[\[REDACTED:SECRET#\d+\]\] --host db/)
  assert.match(output, /mysql -p\[\[REDACTED:SECRET#\d+\]\] -e/)
  assert.equal(redactor.takeCounts().secret_value, 7)
})

test('同一任务内同值同号，重复扫描幂等', () => {
  const redactor = new ModelRedactor('standard')
  const first = redactor.redactText('password=top-secret')
  const second = redactor.redactText(`again password=top-secret and ${first}`)
  assert.match(first, /\[\[REDACTED:SECRET#1\]\]/)
  assert.match(second, /password=\[\[REDACTED:SECRET#1\]\]/)
  assert.equal((second.match(/REDACTED:SECRET#1/g) ?? []).length, 2)
  const again = redactor.redactText(second)
  assert.equal(again, second)
  // 第三次扫描全是占位符，不再计数。
  assert.equal(redactor.takeCounts().secret_value, 2)
})

test('off：完全不动原文，也不产生计数', () => {
  const redactor = new ModelRedactor('off')
  const input = 'password=hunter2 Authorization: Bearer abcdefgh'
  assert.equal(redactor.redactText(input), input)
  assert.deepEqual(redactor.takeCounts(), {})
})

test('redactMessages 覆盖 system、user、tool 和 assistant 工具参数', () => {
  const redactor = new ModelRedactor('standard')
  const messages = redactor.redactMessages([
    { role: 'system', content: 'password=system-secret' },
    { role: 'user', content: 'password=user-secret' },
    {
      role: 'assistant',
      content: 'token=assistant-secret',
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'demo', arguments: '{"password":"argument-secret"}' },
        },
      ],
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'password=tool-secret' },
  ])
  assert.equal(JSON.stringify(messages).includes('-secret'), false)
  assert.equal(redactionTotal(redactor.takeCounts()), 5)
})

test('mergeRedactionCounts 不修改原对象', () => {
  const left = { secret_value: 1 }
  const merged = mergeRedactionCounts(left, { token: 2 })
  assert.deepEqual(left, { secret_value: 1 })
  assert.deepEqual(merged, { secret_value: 1, token: 2 })
})

test('超过扫描上限直接失败，不发送未扫描内容', () => {
  const redactor = new ModelRedactor('standard')
  assert.throws(() => redactor.redactText('x'.repeat(1_000_001)), /入模脱敏已中止/)
})