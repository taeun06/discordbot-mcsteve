import dgram from 'dgram';
import { logger } from './log.js';
import { parser, builder, FullStat } from './protocol.js'

export interface StatResult {
  online: boolean;
  stats?: FullStat;
}

declare module 'dgram' {
  interface Socket {
    receiveAsync(): Promise<Buffer>;
  }
}

dgram.Socket.prototype.receiveAsync = function (): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const onMessage = (msg: Buffer) => {
      resolve(msg);
    };
    const onError = (err: Error) => {
      reject(err);
    }
    this.once('message', onMessage);
    this.once('error', onError);
  });
}

/**
 * Send a UDP Query once to a Minecraft server and parse the response.
 * @param host server address
 * @param port server query port
 * @param sessionId arbitrary session identifier
 * @param timeout how long to wait (ms) before treating as offline (for each request)
 */
export async function queryServerOnce(
  host: string,
  port: number,
  sessionId: number,
  timeout: number = 5000
): Promise<FullStat> {
  sessionId = sessionId >>> 0; // force sessionId to 32-bit unsigned integer
  const socket = dgram.createSocket('udp4');
  await new Promise<void>(res => socket.bind(0, res));
  await new Promise<void>((res, rej) => {
    const onConnect = () => { cleanup(); res(); };
    const onError   = (err: Error) => { cleanup(); rej(err); };
    const cleanup   = () => {
      socket.off('connect', onConnect);
      socket.off('error', onError);
    };

    socket.once('connect', onConnect);
    socket.once('error', onError);
    socket.connect(port, host);
  });

  return new Promise(async (resolve, reject) => {
    const timer = setTimeout(() => {
      cleanupAndReject(new Error("QUERY TIMEOUT"));
    }, timeout);

    const cleanupAndReject = (err: Error) => {
      clearTimeout(timer);
      socket.close();
      reject(err);
    };

    const cleanupAndResolve = (res: FullStat) => {
      clearTimeout(timer);
      socket.close();
      logger.debug('QUERY SCUCCESS');
      resolve(res);
    };

    const handshake = builder.handshake(sessionId);
    const wait_handshake= socket.receiveAsync();
    socket.send(handshake);
    const handshakeRes = parser.handshake(await wait_handshake);

    const challengeToken = handshakeRes.result.challengeToken;

    const fullStat = builder.fullStat(sessionId, challengeToken);
    const wait_fullStat = socket.receiveAsync();
    socket.send(fullStat);
    const fullStatRes = parser.fullStat(await wait_fullStat);
    cleanupAndResolve(fullStatRes.result);
  });
}

/**
 * Send a UDP Query once to a Minecraft server and parse the response.
 * @param host server address
 * @param port server query port
 * @param sessionId arbitrary session identifier
 * @param timeout how long to wait (ms) before treating as offline (default: 5000)
 * @param retries retry count when Minecraft server did not respond
 */
export async function queryServer(
  host: string,
  port: number,
  sessionId: number,
  timeout: number = 5000,
  retries: number = 3
): Promise<StatResult> {
  let lastResult: FullStat | undefined = undefined;
  let lastError: Error | undefined = undefined;

  let attempt = 1;
  for (; attempt <= retries; attempt++) {
    try {
      logger.debug(`QUERY ATTEMPT ${attempt}`);
      const result = await queryServerOnce(host, port, sessionId, timeout);
      lastResult = result;
    } catch (err) {
      lastError = err;
      logger.debug(`QUERY FAILED (attempt ${attempt}): ${err}`);
      if (attempt < retries) {
        if(err.message == "QUERY TIMEOUT") logger.debug(`Retrying due to offline result...`);
        else logger.debug(`Retrying due to error...`);
      }
    }
    if(lastResult) break;
  }

  // 모든 시도가 실패(offline or error)
  if (!lastResult) {
    const offlineResult: StatResult = {
      online: false,
      stats: undefined
    }
    return offlineResult;
  }

  const result: StatResult = {
    online: true,
    stats: lastResult
  };
  return result;
}


//TODO: 나중에 이 과정 queryServer에 통합해 버리기
/**
 * 기본적으로 queryServer를 호출했을 때 오는 서버 응답의 plugins 항목은 완전히 파싱되지 않은 상태로 오게 됩니다.
 * 풀 쿼리 응답의 plugins 항목에 이 함수를 적용시키면 플러그인들의 목록만 정리해서 리스트로 반환해줍니다.
 * @param raw 서버 요청 응답의 plugins 항목
 * @returns 플러그인들의 리스트
 */
export function extractPlugins(raw?: string): string[] {
  if (!raw) return [];
  else if (raw.includes(':')) {
    return raw
    .replace(/^[^:]*:\s*/, '')
    .split(/;\s*/)
    .map(s => s.trim())
    .filter(Boolean);
  }
  else return []
}