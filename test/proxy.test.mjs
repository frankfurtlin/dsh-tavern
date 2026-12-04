/**
 * dsh-tavern 宿主半（lib/index.js）的零依赖测试。
 *
 * 不启动 DSH、不启动酒馆应用、不下载浏览器：用一个假 ctx 收集 apply() 注册的
 * handler，前面架一个真 HTTP 服务器，上游换成两个假服务，验证反代契约：
 *
 *   1. 未登录/越权 → 401/403，请求不会到达上游；
 *   2. /tavern/api/** 与 /health/** 走 API 端口，其余走静态端口；
 *   3. 客户端自带的 x-dsh-trusted 必须被丢掉，只由本插件按自己的 secret 重新签发；
 *   4. 静态资源不带可信头；
 *   5. GET /story/** → 302 到 /tavern/**（保留后缀与 query），
 *      非 GET 不重定向、改写前缀后原样转发（body 不丢）；
 *   6. /tavern-agent/v1/** 只认 Bearer secret，没配 secret 时一律 401。
 *
 * 跑法：npm test（node --test）
 */
import { strict as assert } from 'node:assert'
import { once } from 'node:events'
import http from 'node:http'
import net from 'node:net'
import test, { after, before } from 'node:test'

const TRUSTED_SECRET = 'trusted-secret-for-test'
const AGENT_SECRET = 'agent-secret-for-test'

/** 拿一个空闲端口（开一下再关，给上游用）。 */
async function freePort() {
  const probe = net.createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  return port
}

/** 假上游：记录收到的请求，按 handler 回包。 */
function fakeUpstream(respond) {
  const received = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      received.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      })
      respond(req, res)
    })
  })
  return { server, received }
}

let apiUpstream
let staticUpstream
let proxyServer
let proxyBase
let reject = () => undefined
const registered = []

before(async () => {
  const apiPort = await freePort()
  const staticPort = await freePort()

  apiUpstream = fakeUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ from: 'api', url: req.url }))
  })
  staticUpstream = fakeUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(`<html>static ${req.url}</html>`)
  })
  apiUpstream.server.listen(apiPort, '127.0.0.1')
  staticUpstream.server.listen(staticPort, '127.0.0.1')
  await Promise.all([once(apiUpstream.server, 'listening'), once(staticUpstream.server, 'listening')])

  // 端口与 secret 必须在 import 之前写进环境：lib/index.js 在模块顶层读它们。
  process.env.DSH_TAVERN_TRUSTED_SECRET = TRUSTED_SECRET
  process.env.DSH_TAVERN_AGENT_SECRET = AGENT_SECRET
  process.env.DSH_TAVERN_API_PORT = String(apiPort)
  process.env.DSH_TAVERN_STATIC_PORT = String(staticPort)
  const { apply } = await import('../lib/index.js')

  const ctx = {
    get(name, fallback) {
      if (name === 'connection') return { requestRejection: () => reject() }
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
      }
      return fallback
    },
    effect(fn) {
      return fn()
    },
    webServer: {
      register(options) {
        registered.push(options)
        return () => {}
      },
    },
    llm: { stream() {} },
  }
  apply(ctx)

  // 用注册的 handler 起一个真服务器，模拟宿主把 /tavern/** 交过来。
  proxyServer = http.createServer((req, res) => {
    const path = String(req.url || '')
    const entry = registered.find(
      (item) => path === item.path || path.startsWith(item.path + '/'),
    )
    if (!entry) {
      res.writeHead(404)
      res.end()
      return
    }
    entry.handler(req, res)
  })
  proxyServer.listen(0, '127.0.0.1')
  await once(proxyServer, 'listening')
  proxyBase = `http://127.0.0.1:${proxyServer.address().port}`
})

after(async () => {
  for (const server of [proxyServer, apiUpstream?.server, staticUpstream?.server]) {
    if (!server) continue
    await new Promise((resolve) => server.close(resolve))
  }
})

test('apply 注册三个前缀：/tavern、/story、/tavern-agent', () => {
  const paths = registered.map((item) => item.path).sort()
  assert.deepEqual(paths, ['/story', '/tavern', '/tavern-agent'])
  assert.ok(registered.every((item) => item.kind === 'prefix'))
})

test('未登录：401，且请求不会到上游', async () => {
  const before = apiUpstream.received.length
  reject = () => 401
  const response = await fetch(`${proxyBase}/tavern/api/anything`)
  assert.equal(response.status, 401)
  assert.match(await response.text(), /authentication required/)
  assert.equal(apiUpstream.received.length, before, '闸门拒绝后不该打上游')
  reject = () => undefined
})

test('来源不可信：403', async () => {
  reject = () => 403
  const response = await fetch(`${proxyBase}/tavern/`)
  assert.equal(response.status, 403)
  reject = () => undefined
})

test('/tavern/api/** 走 API 端口，并重新签发可信头', async () => {
  const response = await fetch(`${proxyBase}/tavern/api/reader/v1/me?x=1`)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { from: 'api', url: '/api/reader/v1/me?x=1' })
  const hit = apiUpstream.received.at(-1)
  assert.equal(hit.url, '/api/reader/v1/me?x=1', '前缀必须剥掉')
  assert.equal(hit.headers['x-dsh-trusted'], TRUSTED_SECRET)
  assert.equal(hit.headers.host, `127.0.0.1:${process.env.DSH_TAVERN_API_PORT}`)
})

test('客户端伪造的 x-dsh-trusted 被丢弃，只保留本插件签发的值', async () => {
  await fetch(`${proxyBase}/tavern/api/echo`, {
    headers: { 'x-dsh-trusted': 'evil', 'x-forwarded-for': '6.6.6.6' },
  })
  const hit = apiUpstream.received.at(-1)
  assert.equal(hit.headers['x-dsh-trusted'], TRUSTED_SECRET)
  assert.notEqual(hit.headers['x-forwarded-for'], '6.6.6.6', 'x-forwarded-* 也要重写')
})

test('/tavern/health/** 也走 API 端口', async () => {
  await fetch(`${proxyBase}/tavern/health/live`)
  const hit = apiUpstream.received.at(-1)
  assert.equal(hit.url, '/health/live')
})

test('静态资源走静态端口，且不带可信头', async () => {
  const response = await fetch(`${proxyBase}/tavern/index.html`)
  assert.equal(response.status, 200)
  assert.match(await response.text(), /static \/index\.html/)
  const hit = staticUpstream.received.at(-1)
  assert.equal(hit.headers['x-dsh-trusted'], undefined, '静态资源不该带可信头')
})

test('/tavern 本身映射到静态站首页 /', async () => {
  await fetch(`${proxyBase}/tavern`)
  assert.equal(staticUpstream.received.at(-1).url, '/')
})

test('旧地址 GET /story/** → 302 到 /tavern/**，保留后缀与 query', async () => {
  const response = await fetch(`${proxyBase}/story/cards?page=2`, { redirect: 'manual' })
  assert.equal(response.status, 302)
  assert.equal(response.headers.get('location'), '/tavern/cards?page=2')
})

test('旧地址 POST 不重定向：改写前缀后照常转发，body 不丢', async () => {
  const response = await fetch(`${proxyBase}/story/api/echo`, {
    method: 'POST',
    body: JSON.stringify({ hello: 'world' }),
    headers: { 'content-type': 'application/json' },
    redirect: 'manual',
  })
  assert.equal(response.status, 200, '不该是 302/308')
  const hit = apiUpstream.received.at(-1)
  assert.equal(hit.method, 'POST')
  assert.equal(hit.url, '/api/echo')
  assert.equal(hit.body, '{"hello":"world"}')
})

test('模型网关：没有 Bearer 或 secret 不对都 401', async () => {
  const anonymous = await fetch(`${proxyBase}/tavern-agent/v1/health`)
  assert.equal(anonymous.status, 401)
  assert.equal((await anonymous.json()).error.code, 'AGENT_UNAUTHORIZED')

  const wrong = await fetch(`${proxyBase}/tavern-agent/v1/health`, {
    headers: { authorization: 'Bearer nope' },
  })
  assert.equal(wrong.status, 401)
})

test('模型网关：带对 secret 时 health 返回默认模型', async () => {
  const response = await fetch(`${proxyBase}/tavern-agent/v1/health`, {
    headers: { authorization: `Bearer ${AGENT_SECRET}` },
  })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.deepEqual(body.model, { provider: 'p', model: 'm' })
})

test('上游全挂时回 502 且不泄露端口/错误码', async () => {
  // 把 API 上游关掉，再打一个 API 路径。
  await new Promise((resolve) => apiUpstream.server.close(resolve))
  const response = await fetch(`${proxyBase}/tavern/api/boom`)
  assert.equal(response.status, 502)
  const text = await response.text()
  assert.doesNotMatch(text, /ECONNREFUSED|8001|127\.0\.0\.1/, '错误细节不该回给浏览器')
})
