import dgram from 'dgram';
import { logger } from './log.js';

const MAGIC    = Buffer.from([0xFE, 0xFD]);
const STAT     = Buffer.from([0x00]);
const HNDSHAKE = Buffer.from([0x09]);
const PADDING  = Buffer.from([0x00, 0x00, 0x00, 0x00]);

interface QueryResult {
  online: boolean,
  MOTD?: string;
  gameType?: string;
  gameID?: string;
  version?: string;
  plugins?: string;
  map?: string;
  numPlayers?: number;
  maxPlayers?: number;
  hostPort?: number;
  hostIP?: string;
  players?: string[];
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
    this.once('message', onMessage);
  });
}

/**
 * Send a UDP Query once to a Minecraft server and parse the response.
 * @param host server address
 * @param port server query port
 * @param sessionId arbitrary session identifier
 * @param timeout how long to wait (ms) before treating as offline
 */
export async function queryServerOnce(
  host: string,
  port: number,
  sessionId: number,
  timeout: number = 5000
): Promise<QueryResult> {
  sessionId = sessionId >>> 0; // force sessionId to 32-bit unsigned integer
  const socket = dgram.createSocket('udp4');

  return new Promise(async (resolve, reject) => {
    // Timeout to detect offline server
    const timer = setTimeout(() => {
      socket.close();
      logger.debug('QUERY FAILED');
      resolve({ online: false });
    }, timeout);

    const cleanupAndReject = (err: Error) => {
      clearTimeout(timer);
      socket.close();
      reject(err);
    };

    const cleanupAndResolve = (res: QueryResult) => {
      clearTimeout(timer);
      socket.close();
      logger.debug('QUERY SCUCCESS');
      resolve(res);
    };

    socket.once('error', err => cleanupAndReject(err));

    // 1) Handshake: 0xFE,0xFD,0x09 + sessionId (big-endian)
    const sessionID = Buffer.alloc(4);
    sessionID.writeUInt32BE(sessionId, 0);
    const handshake = Buffer.concat([MAGIC, HNDSHAKE, sessionID]);
    socket.send(handshake, port, host, err => {
      if (err) return cleanupAndReject(err);
    });

    const handshakeMsg = await socket.receiveAsync();
    const raw = handshakeMsg.toString('ascii', 5);
    const digits = raw.replace(/\D+/g, '');
    if (!digits) {
      return cleanupAndReject(new Error('Invalid challenge token (no digits): ' + JSON.stringify(raw)));
    }
    const token = parseInt(digits, 10);
    if (isNaN(token)) {
      return cleanupAndReject(new Error('Invalid challenge token after digit filter: ' + digits));
    }

    const tokenBuf = Buffer.alloc(4);
    tokenBuf.writeUInt32BE(token, 0);

    const query = Buffer.concat([MAGIC, STAT, sessionID, tokenBuf, PADDING]);
    socket.send(query, port, host, err => {
      if (err) return cleanupAndReject(err);
    });

    const statRes = await socket.receiveAsync();
    const payload = statRes.subarray(16);

    const sepIndex = payload.indexOf(0x01);
    if (sepIndex < 0) cleanupAndReject(new Error('Malformed server stat response'));
    const serverStatsBuf = payload.subarray(0, sepIndex);
    const playerListBuf = payload.subarray(sepIndex + 1);

    const parts = serverStatsBuf.toString('ascii').split('\0');
    const info: Record<string, string> = {};
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const key = parts[i];
      const val = parts[i + 1];
      if (key) info[key] = val;
    }

    const playersSection = playerListBuf.subarray(9).toString('ascii').split('\0');
    const players = playersSection.filter((n) => n.length > 0);

    const result: QueryResult = {
      online:     true,
      MOTD: info['hostname'] || '',
      gameType: info['gametype'] || '',
      gameID:   info['game_id']  || '',
      version:  info['version']  || '',
      plugins:  info['plugins']  || '',
      map:      info['map']      || '',
      numPlayers: parseInt(info['numplayers'] || '0', 10),
      maxPlayers: parseInt(info['maxplayers'] || '0', 10),
      hostPort:   parseInt(info['hostport']   || '0', 10),
      hostIP:     info['hostip'] || '',
      players,
    };

    cleanupAndResolve(result);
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
): Promise<QueryResult> {
  let lastResult: QueryResult | null = null;
  let lastError: any = null;

  let attempt = 1;
  for (; attempt <= retries; attempt++) {
    try {
      logger.debug(`QUERY ATTEMPT ${attempt}`);
      const result = await queryServerOnce(host, port, sessionId, timeout);
      lastResult = result;

      if (result.online) {
        // 성공적으로 온라인 상태를 받으면 즉시 반환
        return result;
      } else {
        logger.debug(`QUERY ATTEMPT ${attempt} returned offline`);
        if (attempt < retries) logger.debug(`Retrying due to offline result...`);
      }
    } catch (err) {
      lastError = err;
      logger.debug(`QUERY FAILED (attempt ${attempt}): ${err}`);
      if (attempt < retries) logger.debug(`Retrying due to error...`);
    }
  }

  // 모든 시도가 실패(offline or error)
  if (lastResult && !lastResult.online) {
    return lastResult; // 마지막 offline 결과 반환
  }

  throw lastError ?? new Error('Query failed after retries');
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
  const list = raw.includes(':') ? raw.replace(/^[^:]*:\s*/, '') : raw;
  return list.split(/;\s*/).map(s => s.trim()).filter(Boolean);
}