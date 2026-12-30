import assert from 'node:assert/strict'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import {
  createClassinoProfile,
  extractClassinoQualities,
  findTitleDeep,
  findUrlsDeep,
  mapClassinoQuality,
  qualityOptionsFromCodes
} from '../src/main/lms/classino.js'
import { LmsError } from '../src/main/lms/types.js'

interface RecordedRequest {
  method: string
  path: string
  headers: IncomingHttpHeaders
  body: string
  json: unknown
}

interface MockResponse {
  status?: number
  body?: unknown
}

async function withServer(
  handler: (req: RecordedRequest) => MockResponse | Promise<MockResponse>,
  run: (baseUrl: string, requests: RecordedRequest[]) => Promise<void>
): Promise<void> {
  const requests: RecordedRequest[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      void (async () => {
        const body = Buffer.concat(chunks).toString('utf8')
        let json: unknown = null
        try {
          json = body ? JSON.parse(body) : null
        } catch {
          json = null
        }
        const recorded: RecordedRequest = {
          method: req.method || 'GET',
          path: req.url || '/',
          headers: req.headers,
          body,
          json
        }
        requests.push(recorded)
        try {
          const response = await handler(recorded)
          res.statusCode = response.status ?? 200
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify(response.body ?? {}))
        } catch (error) {
          res.statusCode = 500
          res.end(JSON.stringify({ error: String(error) }))
        }
      })()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  try {
    await run(`http://127.0.0.1:${address.port}`, requests)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

const ORIGIN = 'https://panel.classino.com'
const PAGE = 'https://panel.classino.com/my-courses/sessions/sess-1/video'
const FIELDS = { mobile: '09120000000', password: 'secret-pass' }

function context(baseUrl: string, resourceId = 'sess-1') {
  return {
    origin: ORIGIN,
    resourceId,
    pageUrl: PAGE,
    fields: FIELDS,
    fetch: globalThis.fetch.bind(globalThis) as typeof fetch
  }
}

test('Classino matches session page URLs', () => {
  const profile = createClassinoProfile()
  const uuid = '123e4567-e89b-12d3-a456-426614174000'
  assert.deepEqual(
    profile.match(`https://panel.classino.com/my-courses/sessions/${uuid}/video?x=1`),
    {
      origin: ORIGIN,
      resourceId: uuid,
      pageUrl: `https://panel.classino.com/my-courses/sessions/${uuid}/video?x=1`
    }
  )
  assert.equal(profile.match('https://example.com/my-courses/sessions/sess-1/video'), null)
  assert.equal(profile.match('https://panel.classino.com/other'), null)
})

test('Classino login sends the JSON payload and required browser headers', async () => {
  await withServer(
    (req) => {
      if (req.path === '/api/v1/auth/login/password') return { body: { token: 'tok-1' } }
      return { status: 404, body: {} }
    },
    async (baseUrl, requests) => {
      const profile = createClassinoProfile({ apiBase: `${baseUrl}/api/v1` })
      const result = await profile.login({
        origin: ORIGIN,
        fields: FIELDS,
        fetch: globalThis.fetch.bind(globalThis) as typeof fetch
      })
      assert.deepEqual(result, { ok: true, token: 'tok-1' })
      const login = requests[0]
      assert.equal(login.method, 'POST')
      assert.equal(login.path, '/api/v1/auth/login/password')
      assert.deepEqual(login.json, { mobile: FIELDS.mobile, password: FIELDS.password })
      const headers = login.headers
      assert.match(String(headers['content-type']), /^application\/json/i)
      assert.match(String(headers.accept), /^application\/json/i)
      assert.equal(headers['accept-language'], 'fa-IR')
      assert.equal(headers['x-client-platform'], 'web')
      assert.equal(headers.referer, 'https://panel.classino.com/')
      assert.equal(headers.origin, 'https://panel.classino.com')
      assert.match(String(headers['user-agent']), /Mozilla\/5\.0/)
    }
  )
})

test('Classino returns safe login failures for bad credentials and network errors', async () => {
  await withServer(
    () => ({ status: 422, body: { message: 'bad credentials' } }),
    async (baseUrl) => {
      const profile = createClassinoProfile({ apiBase: `${baseUrl}/api/v1` })
      const result = await profile.login({
        origin: ORIGIN,
        fields: FIELDS,
        fetch: globalThis.fetch.bind(globalThis) as typeof fetch
      })
      assert.equal(result.ok, false)
      if (result.ok) return
      assert.equal(result.reason, 'invalid-credentials')
      assert.doesNotMatch(result.message, /secret-pass/)
    }
  )

  const profile = createClassinoProfile({ apiBase: 'https://not-a-real-host.invalid/api/v1' })
  const failed = await profile.login({
    origin: ORIGIN,
    fields: FIELDS,
    fetch: (async () => {
      throw new Error('network down')
    }) as typeof fetch
  })
  assert.equal(failed.ok, false)
  if (failed.ok) return
  assert.equal(failed.reason, 'network')
  assert.doesNotMatch(failed.message, /secret-pass/)
})

test('Classino reuses the in-memory token across probe and stream resolution', async () => {
  let loginCount = 0
  let watchBody: unknown = null
  await withServer(
    (req) => {
      if (req.path === '/api/v1/auth/login/password') {
        loginCount += 1
        return { body: { token: `tok-${loginCount}` } }
      }
      if (req.method === 'GET' && req.path === '/api/v1/course/class-session/sess-1') {
        assert.equal(req.headers.authorization, 'Bearer tok-1')
        return {
          body: {
            data: {
              title: 'Session title',
              resources: [
                { type: 'CLASS_SESSION_VIDEO', quality: 'HD' },
                { type: 'CLASS_SESSION_VIDEO', quality: 'FHD' },
                { type: 'CLASS_SESSION_VIDEO', quality: null },
                { type: 'OTHER', quality: 'MD' }
              ]
            }
          }
        }
      }
      if (
        req.method === 'POST' &&
        req.path === '/api/v1/resource/course/class-session/sess-1/watch/video/offline/HD'
      ) {
        assert.equal(req.headers.authorization, 'Bearer tok-1')
        watchBody = req.json
        return {
          body: {
            data: {
              sources: [{ file: 'https://cdn.example.com/video/master.m3u8?token=abc' }]
            }
          }
        }
      }
      return { status: 404, body: {} }
    },
    async (baseUrl, requests) => {
      const profile = createClassinoProfile({ apiBase: `${baseUrl}/api/v1` })
      const ctx = context(baseUrl)
      const probe = await profile.probe(ctx)
      assert.equal(probe.title, 'Session title')
      assert.deepEqual(probe.qualities, [
        { id: '720', label: '720p (HD)' },
        { id: '1080', label: '1080p (FHD)' }
      ])
      assert.equal(probe.defaultQuality, '720')

      // Requested 360 maps to MD, which is absent, so the first available quality HD is used.
      const stream = await profile.resolveStream({ ...ctx, quality: '360' })
      assert.equal(stream.url, 'https://cdn.example.com/video/master.m3u8?token=abc')
      assert.equal(stream.manifest, 'hls')
      assert.equal(stream.headers.Authorization, 'Bearer tok-1')
      assert.equal(stream.headers['Content-Type'], 'application/json')
      assert.deepEqual(watchBody, { class_session_id: 'sess-1', quality: 'HD' })
      assert.equal(loginCount, 1)
      assert.equal(requests.filter((req) => req.path.includes('/auth/login/')).length, 1)
      assert.equal(requests.filter((req) => req.path.includes('/watch/video/offline/')).length, 1)
    }
  )
})

test('Classino retries login once after a 401 and rejects a second 401 safely', async () => {
  let loginCount = 0
  let detailCount = 0
  await withServer(
    (req) => {
      if (req.path === '/api/v1/auth/login/password') {
        loginCount += 1
        return { body: { token: `tok-${loginCount}` } }
      }
      if (req.path === '/api/v1/course/class-session/sess-1') {
        detailCount += 1
        if (req.headers.authorization !== 'Bearer tok-2') return { status: 401, body: {} }
        return { body: { title: 'Recovered', resources: [{ type: 'CLASS_SESSION_VIDEO', quality: 'HD' }] } }
      }
      return { status: 404, body: {} }
    },
    async (baseUrl) => {
      const profile = createClassinoProfile({ apiBase: `${baseUrl}/api/v1` })
      const probe = await profile.probe(context(baseUrl))
      assert.equal(probe.title, 'Recovered')
      assert.equal(loginCount, 2)
      assert.equal(detailCount, 2)
    }
  )

  loginCount = 0
  detailCount = 0
  await withServer(
    (req) => {
      if (req.path === '/api/v1/auth/login/password') {
        loginCount += 1
        return { body: { token: `tok-${loginCount}` } }
      }
      if (req.path === '/api/v1/course/class-session/sess-1') {
        detailCount += 1
        return { status: 401, body: {} }
      }
      return { status: 404, body: {} }
    },
    async (baseUrl) => {
      const profile = createClassinoProfile({ apiBase: `${baseUrl}/api/v1` })
      await assert.rejects(
        () => profile.probe(context(baseUrl)),
        (error: unknown) => error instanceof LmsError && error.kind === 'invalid-credentials'
      )
      assert.equal(loginCount, 2)
      assert.equal(detailCount, 2)
    }
  )
})

test('Classino title and stream URL extraction helpers follow depth and priority rules', () => {
  assert.equal(
    findTitleDeep({ data: { name: 'Name first', title: 'Title first' } }),
    'Title first'
  )
  assert.equal(findTitleDeep({ data: { name: 'Name first' } }), 'Name first')
  assert.equal(findTitleDeep({ data: { session_title: 'Session title' } }), 'Session title')
  assert.equal(findTitleDeep({ data: { class_session_title: 'Class title' } }), 'Class title')
  assert.equal(
    findTitleDeep({ data: [{ nested: { title: 'Deep title' } }], title: '' }),
    'Deep title'
  )
  assert.equal(findTitleDeep({ data: { title: '   ' } }), '')

  assert.deepEqual(
    findUrlsDeep({
      a: [
        'not a url',
        'https://cdn.example.com/a.m3u8',
        { b: 'https://cdn.example.com/v.mp4', c: 'https://cdn.example.com/x' },
        'http://cdn.example.com/path?type=m3u8',
        'https://cdn.example.com/show.smil'
      ]
    }),
    [
      'https://cdn.example.com/a.m3u8',
      'https://cdn.example.com/v.mp4',
      'http://cdn.example.com/path?type=m3u8',
      'https://cdn.example.com/show.smil'
    ]
  )
})

test('Classino quality extraction and mapping fall back to the first available resource', () => {
  const qualities = extractClassinoQualities({
    resources: [
      { type: 'CLASS_SESSION_VIDEO', quality: 'HD' },
      { type: 'CLASS_SESSION_VIDEO', quality: 'MD' },
      { type: 'CLASS_SESSION_VIDEO', quality: 'HD' },
      { type: 'CLASS_SESSION_VIDEO', quality: 'FHD' },
      { type: 'CLASS_SESSION_VIDEO', quality: 0 },
      { type: 'CLASS_SESSION_AUDIO', quality: 'AUDIO' }
    ]
  })
  assert.deepEqual(qualities, ['HD', 'MD', 'FHD'])
  assert.equal(mapClassinoQuality('360', qualities), 'MD')
  assert.equal(mapClassinoQuality('720', qualities), 'HD')
  assert.equal(mapClassinoQuality('1080', qualities), 'FHD')
  assert.equal(mapClassinoQuality('4K', qualities), 'HD')
  assert.equal(mapClassinoQuality('720', []), 'HD')
  assert.deepEqual(qualityOptionsFromCodes(['FHD', 'md', '4K']), [
    { id: '1080', label: '1080p (FHD)' },
    { id: '360', label: '360p (MD)' },
    { id: '4K', label: '4K' }
  ])
})
