/**
 * Minimal RFC 6455 WebSocket helper (zero external dependencies).
 * Supports custom upgrade headers, mTLS (via node:https), ping/pong, close,
 * masking, fragmentation, and bounded payload size.
 */
import crypto from 'node:crypto'
import http from 'node:http'
import https from 'node:https'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const DEFAULT_MAX_PAYLOAD = 16 * 1024 * 1024 // 16 MiB

function computeAccept(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64')
}

function encodeFrame(opcode, payloadBuf, mask) {
  const len = payloadBuf.length
  let headerLen = 2
  if (len >= 126 && len <= 0xffff) headerLen += 2
  else if (len > 0xffff) headerLen += 8
  if (mask) headerLen += 4

  const frame = Buffer.allocUnsafe(headerLen + len)
  frame[0] = 0x80 | (opcode & 0x0f) // FIN=1

  let offset = 2
  const maskBit = mask ? 0x80 : 0
  if (len < 126) {
    frame[1] = maskBit | len
  } else if (len <= 0xffff) {
    frame[1] = maskBit | 126
    frame.writeUInt16BE(len, 2)
    offset = 4
  } else {
    frame[1] = maskBit | 127
    frame.writeBigUInt64BE(BigInt(len), 2)
    offset = 10
  }

  if (mask) {
    const maskKey = crypto.randomBytes(4)
    maskKey.copy(frame, offset)
    offset += 4
    for (let i = 0; i < len; i++) {
      frame[offset + i] = payloadBuf[i] ^ maskKey[i & 3]
    }
  } else {
    payloadBuf.copy(frame, offset)
  }
  return frame
}

export class WsConnection {
  constructor(socket, { isClient = false, maxPayloadBytes = DEFAULT_MAX_PAYLOAD, head = null } = {}) {
    this.socket = socket
    this.isClient = isClient
    this.maxPayloadBytes = maxPayloadBytes
    this.closed = false
    this.buffer = Buffer.alloc(0)
    this.fragOpcode = null
    this.fragChunks = []
    this.fragSize = 0
    this._onMessage = null
    this._onClose = null
    this._onError = null
    this._onPong = null

    socket.setNoDelay?.(true)
    socket.on('data', (chunk) => this._handleData(chunk))
    socket.on('close', () => this._emitClose(1006, 'socket_closed'))
    socket.on('error', (err) => {
      if (this._onError) this._onError(err)
      this._emitClose(1006, err?.message || 'socket_error')
    })

    if (head && head.length > 0) {
      this._handleData(head)
    }
  }

  onMessage(fn) {
    this._onMessage = fn
    return this
  }

  onClose(fn) {
    this._onClose = fn
    return this
  }

  onError(fn) {
    this._onError = fn
    return this
  }

  onPong(fn) {
    this._onPong = fn
    return this
  }

  get isOpen() {
    return !this.closed && !this.socket.destroyed && this.socket.writable
  }

  sendText(text) {
    if (!this.isOpen) return false
    const buf = Buffer.from(text, 'utf8')
    try {
      this.socket.write(encodeFrame(0x1, buf, this.isClient))
      return true
    } catch {
      return false
    }
  }

  sendJson(obj) {
    return this.sendText(JSON.stringify(obj))
  }

  ping(data = '') {
    if (!this.isOpen) return false
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')
    try {
      this.socket.write(encodeFrame(0x9, buf, this.isClient))
      return true
    } catch {
      return false
    }
  }

  pong(buf = Buffer.alloc(0)) {
    if (!this.isOpen) return false
    try {
      this.socket.write(encodeFrame(0xa, buf, this.isClient))
      return true
    } catch {
      return false
    }
  }

  close(code = 1000, reason = '') {
    if (this.closed) return
    const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 120)
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length)
    payload.writeUInt16BE(code, 0)
    reasonBuf.copy(payload, 2)
    try {
      if (!this.socket.destroyed && this.socket.writable) {
        this.socket.write(encodeFrame(0x8, payload, this.isClient))
      }
    } catch {
      // ignore write failures during close
    }
    this._emitClose(code, reason)
    try {
      this.socket.end()
      this.socket.destroy()
    } catch {
      // ignore
    }
  }

  _emitClose(code, reason) {
    if (this.closed) return
    this.closed = true
    if (this._onClose) {
      const fn = this._onClose
      this._onClose = null
      fn(code, reason)
    }
  }

  _handleData(chunk) {
    if (this.closed) return
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])

    while (!this.closed && this.buffer.length >= 2) {
      const b0 = this.buffer[0]
      const b1 = this.buffer[1]
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return
        payloadLen = this.buffer.readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return
        const big = this.buffer.readBigUInt64BE(2)
        if (big > BigInt(this.maxPayloadBytes)) {
          this.close(1009, 'payload_too_large')
          return
        }
        payloadLen = Number(big)
        offset = 10
      }

      if (payloadLen > this.maxPayloadBytes) {
        this.close(1009, 'payload_too_large')
        return
      }

      const maskLen = masked ? 4 : 0
      if (this.buffer.length < offset + maskLen + payloadLen) return

      let payload
      if (masked) {
        const maskKey = this.buffer.subarray(offset, offset + 4)
        offset += 4
        payload = Buffer.allocUnsafe(payloadLen)
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = this.buffer[offset + i] ^ maskKey[i & 3]
        }
      } else {
        payload = this.buffer.subarray(offset, offset + payloadLen)
      }

      this.buffer = this.buffer.subarray(offset + payloadLen)

      // Control frames may be interleaved with fragmented data frames.
      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : ''
        this.close(code, reason)
        return
      }
      if (opcode === 0x9) {
        this.pong(payload)
        continue
      }
      if (opcode === 0xa) {
        if (this._onPong) this._onPong(payload)
        continue
      }

      if (opcode === 0x0) {
        if (this.fragOpcode === null) {
          this.close(1002, 'unexpected_continuation')
          return
        }
        this.fragSize += payload.length
        if (this.fragSize > this.maxPayloadBytes) {
          this.close(1009, 'payload_too_large')
          return
        }
        this.fragChunks.push(payload)
        if (fin) {
          const full = Buffer.concat(this.fragChunks, this.fragSize)
          const op = this.fragOpcode
          this.fragOpcode = null
          this.fragChunks = []
          this.fragSize = 0
          if (op === 0x1 && this._onMessage) this._onMessage(full.toString('utf8'))
        }
        continue
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (!fin) {
          this.fragOpcode = opcode
          this.fragChunks = [payload]
          this.fragSize = payload.length
          continue
        }
        if (opcode === 0x1 && this._onMessage) {
          this._onMessage(payload.toString('utf8'))
        }
      }
    }
  }
}

export function upgradeWebSocket(req, socket, head, opts = {}) {
  const key = req.headers['sec-websocket-key']
  const upgrade = String(req.headers.upgrade || '').toLowerCase()
  if (!key || upgrade !== 'websocket') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return null
  }
  const accept = computeAccept(key)
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'),
  )
  return new WsConnection(socket, { isClient: false, head, ...opts })
}

export function connectWebSocket(urlStr, { headers = {}, tls = {}, timeoutMs = 10_000, maxPayloadBytes = DEFAULT_MAX_PAYLOAD } = {}) {
  const url = new URL(urlStr)
  const isSecure = url.protocol === 'wss:' || url.protocol === 'https:'
  const transport = isSecure ? https : http
  const key = crypto.randomBytes(16).toString('base64')
  const expectedAccept = computeAccept(key)

  return new Promise((resolve, reject) => {
    let settled = false
    const done = (fn, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(val)
    }

    const req = transport.request({
      hostname: url.hostname,
      port: url.port || (isSecure ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
        ...headers,
      },
      ...(isSecure ? tls : {}),
    })

    const timer = setTimeout(() => {
      req.destroy()
      done(reject, new Error('ws_connect_timeout'))
    }, timeoutMs)

    req.on('upgrade', (res, socket, head) => {
      if (res.headers['sec-websocket-accept'] !== expectedAccept) {
        socket.destroy()
        done(reject, new Error('ws_invalid_accept'))
        return
      }
      done(resolve, new WsConnection(socket, { isClient: true, head, maxPayloadBytes }))
    })

    req.on('response', (res) => {
      let body = ''
      res.on('data', (c) => {
        body += c.toString('utf8').slice(0, 512)
      })
      res.on('end', () => {
        done(reject, new Error(`ws_upgrade_rejected_${res.statusCode}: ${body.trim()}`))
      })
    })

    req.on('error', (err) => {
      done(reject, err)
    })

    req.end()
  })
}
