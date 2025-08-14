const MAGIC   = Buffer.from([0xFE, 0xFD]);
const STAT    = Buffer.from([0x00]);
const HSK     = Buffer.from([0x09]);
const PADDING = Buffer.from([0x00, 0x00, 0x00, 0x00]);

export interface Parsed<T> {
  sessionID: number;
  result: T;
}

export interface Handshake {
  challengeToken: number;
}

export interface FullStat {
  MOTD: string;
  gameType: string;
  gameID: string;
  version: string;
  plugins: string[];
  map: string;
  numPlayers: number;
  maxPlayers: number;
  hostPort: number;
  hostIP: string;
  players: string[];
}

export interface BasicStat {
  //TODO: 필요할 때 되면 쓸 예정
}

export const parser = {
  handshake: (msg: Buffer): Parsed<Handshake> => {
    if (msg.length < 6) throw new Error('Malformed Handshake: too short');

    const sessionID = msg.subarray(1, 5).readUInt32BE();

    const raw = msg.toString('ascii', 5); const digits = raw.replace(/\D+/g, '');
    if (!digits) {
     throw new Error('Invalid challenge token (no digits): ' + JSON.stringify(raw));
    }
    const token = parseInt(digits, 10);
    if (isNaN(token)) {
      throw new Error('Invalid challenge token after digit filter: ' + digits);
    }

    const result: Parsed<Handshake> = {
      sessionID: sessionID,
      result: {
        challengeToken: token
      }
    };
    return result;
  },
  fullStat: (msg: Buffer): Parsed<FullStat> => {
    if (msg.length < 16) throw new Error('Malformed FullStat: too short');
    const sessionID = msg.subarray(1, 5).readUInt32BE();

    const data = msg.subarray(16);

    const sepIndex = data.indexOf(0x01);
    if (sepIndex < 0) throw new Error('Malformed FullStat: missing 0x01 separator');
    const serverStatsBuf = data.subarray(0, sepIndex);
    const playerListBuf = data.subarray(sepIndex + 1);

    const parts = serverStatsBuf.toString('ascii').split('\0');
    const info: Record<string, string> = {};
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const key = parts[i];
      const val = parts[i + 1];
      if (key) info[key] = val;
    }

    const playersSection = playerListBuf.subarray(9).toString('ascii').split('\0');
    const players = playersSection.filter((n) => n.length > 0);

    const result: Parsed<FullStat> = {
      sessionID: sessionID,
      result: {
        MOTD:     info['hostname'] || '',
        gameType: info['gametype'] || '',
        gameID:   info['game_id']  || '',
        version:  info['version']  || '',
        plugins:  extractPlugins(info['plugins']),
        map:      info['map']      || '',
        numPlayers: parseInt(info['numplayers'] || '0', 10),
        maxPlayers: parseInt(info['maxplayers'] || '0', 10),
        hostPort:   parseInt(info['hostport']   || '0', 10),
        hostIP:     info['hostip'] || '',
        players: players,
      }
    };
    return result;
  },
  basicStat: (msg:Buffer): Parsed<BasicStat> => {
      //TODO: 필요할 때 되면 만들 예정
      throw new Error("basic stat query is not implemented yet")
  }
}

export const builder = {
  handshake: (sessionID: number): Buffer => {
    const SESS_ID = Buffer.alloc(4); SESS_ID.writeUInt32BE(sessionID);
    return Buffer.concat([MAGIC, HSK, SESS_ID]);
  },
  fullStat: (sessionID: number, challengeToken: number): Buffer => {
    const SESS_ID = Buffer.alloc(4); SESS_ID.writeInt32BE(sessionID | 0, 0);
    const TOKEN = Buffer.alloc(4); TOKEN.writeInt32BE(challengeToken | 0, 0);
    return Buffer.concat([MAGIC, STAT, SESS_ID, TOKEN, PADDING]);
  },
  basicStat: (): Buffer => {
      //TODO: 필요할 때 되면 만들 예정
      throw new Error("basic stat query is not implemented yet")
  }
}

function extractPlugins(raw?: string): string[] {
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