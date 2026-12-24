#!/usr/bin/env node
'use strict';
/**
 * 极限竞速8 (Forza Motorsport 2023) 遥测网关
 * ---------------------------------------------------------------------------
 * 数据链路:
 *   游戏 --UDP 60Hz--> 本网关(解析) --WebSocket--> 手机 App
 *
 * 连接通道 (双通道自动切换):
 *   1) USB: 守护进程检测到手机上线后自动执行 adb reverse, 手机连 127.0.0.1
 *   2) WiFi: 本网关每秒广播 UDP 信标, 手机扫描发现 PC 的局域网 IP
 *
 * 零第三方依赖, 仅用 Node 内置模块。
 *
 * 用法:
 *   node forza-gateway.js                # 正常模式
 *   node forza-gateway.js --demo         # 强制模拟数据 (无需游戏)
 *   node forza-gateway.js --auto-demo    # 8 秒收不到游戏数据则自动演示
 *   node forza-gateway.js --udp 5300 --ws 8765
 */

const dgram = require('dgram');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile, spawn } = require('child_process');

// ───────────────────────────── 参数 ─────────────────────────────
const argv = process.argv.slice(2);
const flag = (n) => argv.includes('--' + n);
const opt = (n, d) => {
  const i = argv.indexOf('--' + n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const CFG = {
  udpPort: +opt('udp', process.env.FORZA_UDP_PORT || 5300),
  wsPort: +opt('ws', process.env.FORZA_WS_PORT || 8765),
  beaconPort: +opt('beacon', 8766),
  demo: flag('demo'),
  autoDemo: flag('auto-demo'),
  noAdb: flag('no-adb'),
  noLaunch: flag('no-launch'),
  // 方向盘打到头的角度(度), 用于把游戏的 -127..127 归一化转向换算成角度
  lockDeg: +opt('lock', process.env.FORZA_LOCK_DEG || 270),
  // 胎压估算基准: 游戏内胎温基线(华氏度) 与该温度下的冷胎压(bar)
  tRefF: +opt('tref', process.env.FORZA_TREF_F || 165),
  pRefBar: +opt('pref', process.env.FORZA_PREF_BAR || 2.0),
  appPkg: opt('pkg', 'com.forzadash'),
  appActivity: opt('activity', '.MainActivity'),
  // 诊断: 档位变化日志文件路径(--gear-log <file>)
  gearLog: opt('gear-log', ''),
  // 诊断: 启动后推送一次模拟比赛报告, 用于验证手机端显示(--test-report)
  testReport: flag('test-report'),
  dashDir: path.resolve(__dirname, '..', 'android', 'app', 'src', 'main', 'assets', 'dash'),
};
let _gearLast = -1;

function findAdb() {
  const cands = [];
  if (process.env.ADB_PATH) cands.push(process.env.ADB_PATH);
  cands.push(
    'E:\\workbuddy\\ai-android\\sdk\\platform-tools\\adb.exe',
    'D:\\android-build\\sdk\\platform-tools\\adb.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk', 'platform-tools', 'adb.exe'),
    'adb'
  );
  for (const c of cands) {
    try {
      if (c === 'adb') return 'adb';
      if (fs.existsSync(c)) return c;
    } catch (e) { /* ignore */ }
  }
  return null;
}
const ADB = findAdb();

// ───────────────────────────── 工具 ─────────────────────────────
const r1 = (x) => Math.round(x * 10) / 10;
const r2 = (x) => Math.round(x * 100) / 100;
const r3 = (x) => Math.round(x * 1000) / 1000;
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const f2c = (f) => (f - 32) * 5 / 9;
const C = { g: '\x1b[32m', y: '\x1b[33m', r: '\x1b[31m', c: '\x1b[36m', d: '\x1b[90m', x: '\x1b[0m' };
const log = (...a) => console.log(...a);
const ts = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });

// ─────────────────────── Forza 数据包解析 ───────────────────────
// 官方 Data Out 结构 (小端):
//   Sled  232 字节  偏移 0
//   Dash   79 字节  FM7/FM8 在偏移 232, 地平线在偏移 244
//   FM8 扩展 20 字节 偏移 311 (四轮胎磨损 + 赛道 ID)  => FM8 总长 331
//   地平线扩展 12 字节 偏移 232 => 总长 324
const SLED_LEN = 232;
const DASH_LEN = 79;

function parsePacket(buf) {
  const len = buf.length;
  if (len < SLED_LEN) return null;

  let dashOff = -1;
  let extOff = -1;
  let variant = 'unknown';
  if (len === 232) { variant = 'sled'; }
  else if (len === 311) { variant = 'fm7-dash'; dashOff = 232; }
  else if (len === 331) { variant = 'fm8-dash'; dashOff = 232; extOff = 311; }
  else if (len === 324) { variant = 'horizon-dash'; dashOff = 244; }
  else if (len >= 331) { variant = 'long-dash'; dashOff = 232; extOff = 311; }
  else if (len >= 311) { variant = 'short-dash'; dashOff = 232; }
  else return null;

  const i32 = (o) => buf.readInt32LE(o);
  const u32 = (o) => buf.readUInt32LE(o);
  const f32 = (o) => {
    const v = buf.readFloatLE(o);
    return Number.isFinite(v) ? v : 0;
  };
  const u8 = (o) => buf.readUInt8(o);
  const s8 = (o) => buf.readInt8(o);
  const u16 = (o) => buf.readUInt16LE(o);
  const vec4 = (o) => [f32(o), f32(o + 4), f32(o + 8), f32(o + 12)];

  const d = {
    variant,
    on: i32(0) !== 0,
    tsMs: u32(4),
    rpmMax: f32(8),
    rpmIdle: f32(12),
    rpm: f32(16),
    // 车辆本地坐标: X 右, Y 上, Z 前
    ax: f32(20), ay: f32(24), az: f32(28),
    vx: f32(32), vy: f32(36), vz: f32(40),
    wx: f32(44), wy: f32(48), wz: f32(52),
    yaw: f32(56), pitch: f32(60), roll: f32(64),
    suspNorm: vec4(68),
    slipRatio: vec4(84),
    wheelSpeed: vec4(100),
    rumbleStrip: [i32(116), i32(120), i32(124), i32(128)],
    puddle: vec4(132),
    surfaceRumble: vec4(148),
    slipAngle: vec4(164),
    slipCombined: vec4(180),
    suspMeters: vec4(196),
    carOrdinal: i32(212),
    carClass: i32(216),
    carPI: i32(220),
    drivetrain: i32(224),
    cylinders: i32(228),
  };

  if (dashOff >= 0) {
    const o = dashOff;
    d.posX = f32(o); d.posY = f32(o + 4); d.posZ = f32(o + 8);
    d.speedMs = f32(o + 12);
    d.powerW = f32(o + 16);
    d.torqueNm = f32(o + 20);
    d.tireTempF = vec4(o + 24);      // 华氏度
    d.boost = f32(o + 40);
    d.fuel = f32(o + 44);            // 0..1
    d.distance = f32(o + 48);
    d.bestLap = f32(o + 52);
    d.lastLap = f32(o + 56);
    d.currentLap = f32(o + 60);
    d.raceTime = f32(o + 64);
    d.lap = u16(o + 68);
    d.position = u8(o + 70);
    d.accel = u8(o + 71);            // 0..255
    d.brake = u8(o + 72);
    d.clutch = u8(o + 73);
    d.handbrake = u8(o + 74);
    d.gearRaw = u8(o + 75);          // 0=倒挡 1=空挡 2+=前进挡
    d.steer = s8(o + 76);            // -127..127
    d.driveLine = s8(o + 77);
    d.aiBrakeDiff = s8(o + 78);
  }

  if (extOff >= 0 && len >= extOff + 20) {
    d.tireWear = vec4(extOff);      // FM8 专有
    d.trackOrdinal = i32(extOff + 16);
  }

  return d;
}

// ─────────────────── 归一化为仪表盘用的数据结构 ───────────────────
const CLASS_NAMES = ['D', 'C', 'B', 'A', 'S1', 'S2', 'R', 'X'];
const T_REF_K = (CFG.tRefF - 32) * 5 / 9 + 273.15;

function normalize(p, src) {
  const speedKmh = Math.abs(p.speedMs || 0) * 3.6;
  const rpmMax = p.rpmMax > 1000 ? p.rpmMax : 8000;
  const rpmIdle = p.rpmIdle > 100 ? p.rpmIdle : 900;

  // 档位: 实测本游戏编码为 0=倒挡, 1=1档, 2=2档 ... (与官方文档写的 1=空挡 不同)。
  // 曾按文档用 gearRaw-1 映射, 导致整体小一位(1档显示成N)。
  let gear = 'N';
  if (p.gearRaw === 0) gear = 'R';
  else if (p.gearRaw >= 1) gear = String(p.gearRaw);
  // 诊断: 记录档位变化序列(含瞬时异常值), 用 --gear-log 开启
  if (CFG.gearLog && p.gearRaw !== _gearLast) {
    _gearLast = p.gearRaw;
    try {
      fs.appendFileSync(CFG.gearLog,
        `${new Date().toISOString()}  gearRaw=${p.gearRaw}  gear=${gear}  rpm=${Math.round(p.rpm || 0)}  kmh=${r1(speedKmh)}\n`);
    } catch (e) { /* ignore */ }
  }

  // 胎温: 华氏 -> 摄氏
  const tt = (p.tireTempF || [0, 0, 0, 0]).map((f) => r1(f2c(f)));

  // 胎压估算 (游戏遥测不含胎压):
  // 轮胎可视作定容容器, 理想气体 P/T 守恒 => P = Pref * (T / Tref)
  const tp = (p.tireTempF || [0, 0, 0, 0]).map((f) => {
    const tk = f2c(f) + 273.15;
    if (!(tk > 200)) return r2(CFG.pRefBar);
    return r2(clamp(CFG.pRefBar * tk / T_REF_K, 0.5, 4.5));
  });

  const steerPct = clamp((p.steer || 0) / 127, -1, 1);
  const kw = (p.powerW || 0) / 1000;

  return {
    src,                                   // 'game' | 'demo'
    on: p.on ? 1 : 0,
    v: r1(speedKmh),                       // km/h
    rpm: Math.round(p.rpm || 0),
    rpmMax: Math.round(rpmMax),
    rpmIdle: Math.round(rpmIdle),
    gear,
    gearRaw: p.gearRaw | 0,
    thr: r1(clamp((p.accel || 0) / 255 * 100, 0, 100)),   // 油门开度 %
    brk: r1(clamp((p.brake || 0) / 255 * 100, 0, 100)),   // 刹车力度 %
    clu: r1(clamp((p.clutch || 0) / 255 * 100, 0, 100)),
    hb: r1(clamp((p.handbrake || 0) / 255 * 100, 0, 100)),
    st: r1(steerPct * 100),                // 转向 -100..100
    sa: Math.round(steerPct * CFG.lockDeg),// 方向盘转角(度, 估算)
    kw: r1(kw),                            // 瞬时功率 kW
    ps: Math.round(kw * 1.35962),          // 公制马力
    nm: Math.round(p.torqueNm || 0),
    tt,                                    // 胎温 °C x4 [FL,FR,RL,RR]
    tp,                                    // 胎压 bar x4 (估算)
    tw: p.tireWear ? p.tireWear.map(r3) : null,   // 胎磨损 0..1
    fuel: r1(clamp((p.fuel || 0) * 100, 0, 100)),
    boost: r2(p.boost || 0),
    dist: r1(p.distance || 0),             // 累计里程(m), 前端据此算 delta
    lap: p.lap | 0,
    pos: p.position | 0,
    curLap: r3(p.currentLap || 0),
    lastLap: r3(p.lastLap || 0),
    bestLap: r3(p.bestLap || 0),
    raceTime: r3(p.raceTime || 0),
    // 车辆本地坐标: X=右, Y=上(含重力), Z=前
    // 故 横向 G 取 ax, 纵向 G 取 az; ay 是垂直方向(静止时约 1G), 不用于 G 值表
    gLat: r2((p.ax || 0) / 9.81),          // 横向 G, 右为正
    gLon: r2((p.az || 0) / 9.81),          // 纵向 G, 前为正(加速)
    gVer: r2((p.ay || 0) / 9.81),          // 垂直 G, 仅供调试
    slip: (p.slipCombined || [0, 0, 0, 0]).map(r2),
    susp: (p.suspNorm || [0, 0, 0, 0]).map(r2),
    car: {
      ord: p.carOrdinal | 0,
      cls: CLASS_NAMES[clamp(p.carClass | 0, 0, 7)] || '?',
      pi: p.carPI | 0,
      drive: ['FWD', 'RWD', 'AWD'][p.drivetrain | 0] || '?',
      cyl: p.cylinders | 0,
    },
    track: p.trackOrdinal | 0,
    variant: p.variant,
  };
}

// ───────────────────────── 模拟数据发生器 ─────────────────────────
// 无游戏时可完整演示: 按虚构赛道的分段目标速度积分, 推出转速/档位/油门/刹车
function makeSimulator() {
  const SEG = [
    [330, 268], [95, 118], [150, 92], [70, 152], [430, 288], [75, 108],
    [130, 86], [270, 196], [85, 98], [190, 142], [310, 258], [95, 112],
  ];
  const VMAX = 292;
  const GEAR_TOP = [0.17, 0.29, 0.41, 0.53, 0.66, 0.79, 0.9, 1.0].map((k) => k * VMAX);
  const RPM_MAX = 8200, RPM_IDLE = 950;

  let seg = 0, segPos = 0, v = 0, gear = 1, lap = 1;
  let lapTime = 0, lastLap = 0, bestLap = 0, raceTime = 0, dist = 0;
  const tt = [74, 74, 74, 74];
  const wear = [0, 0, 0, 0];
  let steer = 0, thr = 0, brk = 0, gx = 0, gy = 0;

  return function step(dt) {
    const [segLen, vTarget] = SEG[seg];
    const vt = vTarget / 3.6;
    const vms = v / 3.6;
    let acc;
    if (vt > vms) acc = Math.min(11.5 * (1 - vms / 95), (vt - vms) / dt);
    else acc = Math.max(-17, (vt - vms) / dt);
    const nv = Math.max(0, vms + acc * dt);
    const jerk = (nv - vms) / dt;
    v = nv * 3.6;                       // 写回 km/h, 否则速度永远停在初值

    // 档位与转速
    let g = gear;
    while (g < 8 && v > GEAR_TOP[g - 1] * 0.985) g++;
    while (g > 1 && v < GEAR_TOP[g - 2] * 0.82) g--;
    const frac = clamp(v / GEAR_TOP[g - 1], 0, 1);
    const shifted = g !== gear;
    gear = g;
    const rpm = RPM_IDLE + (RPM_MAX - RPM_IDLE) * (0.22 + 0.78 * frac) * (shifted ? 0.96 : 1);

    // 踏板
    const tThr = jerk > 0.3 ? clamp(jerk / 9 + 0.25, 0, 1) : (jerk > -0.5 ? 0.35 : 0);
    const tBrk = jerk < -1.2 ? clamp(-jerk / 16, 0, 1) : 0;
    thr += (tThr - thr) * Math.min(1, dt * 14);
    brk += (tBrk - brk) * Math.min(1, dt * 18);

    // 转向: 弯中打方向, 出弯回正
    const corner = clamp((VMAX - vTarget) / 200, 0, 1);
    const targetSteer = corner * (seg % 2 ? 1 : -1) * 0.85;
    steer += (targetSteer - steer) * Math.min(1, dt * 3.2);

    // 横向/纵向 G
    const gTargetY = steer * clamp(v / 55, 0, 1.6);
    gy += (gTargetY - gy) * Math.min(1, dt * 6);
    gx += (jerk / 9.81 - gx) * Math.min(1, dt * 8);

    // 推进
    segPos += nv * dt;
    dist += nv * dt;
    lapTime += dt;
    raceTime += dt;
    if (segPos >= segLen) {
      segPos -= segLen;
      seg = (seg + 1) % SEG.length;
      if (seg === 0) {
        lastLap = lapTime;
        if (!bestLap || lapTime < bestLap) bestLap = lapTime;
        lapTime = 0;
        lap++;
      }
    }

    // 胎温向负载目标靠拢, 磨损缓慢累积
    const load = clamp(Math.abs(gy) / 1.5 + Math.abs(gx) / 1.5, 0, 1);
    const tgt = [78, 80, 84, 86];
    for (let i = 0; i < 4; i++) {
      const bias = (i < 2 ? 1 : 1.12) * (1 + load * 0.42) + (i % 2 ? 0.04 : 0) * Math.sign(gy || 1);
      tt[i] += (tgt[i] * bias - tt[i]) * Math.min(1, dt * 0.22);
      wear[i] = Math.min(1, wear[i] + dt * 0.00042 * (0.5 + load));
    }

    const kw = Math.max(0, jerk > 0 ? (180 + 430 * thr * (0.35 + 0.65 * frac)) : 0);
    const nm = Math.max(0, kw > 0 ? 240 + 380 * thr * (1 - frac * 0.45) : 0);

    return {
      variant: 'fm8-dash', on: true, tsMs: Date.now() & 0xffffffff,
      rpm, rpmMax: RPM_MAX, rpmIdle: RPM_IDLE,
      // 本地坐标 X=右 Y=上 Z=前: 内部 gx 是纵向、gy 是横向, 映射到正确的轴
      ax: gy * 9.81, ay: 9.81, az: gx * 9.81,
      suspNorm: [0.5, 0.5, 0.5, 0.5].map((s, i) => clamp(s - gy * 0.12 * (i % 2 ? 1 : -1), 0, 1)),
      slipCombined: [0, 0, 0, 0].map((_, i) => r2(Math.abs(gy) * 0.22 + (brk > 0.8 && i < 2 ? 0.3 : 0))),
      carOrdinal: 2735, carClass: 5, carPI: 892, drivetrain: 1, cylinders: 6,
      speedMs: nv, powerW: kw * 1000, torqueNm: nm,
      tireTempF: tt.map((c) => c * 9 / 5 + 32),
      boost: 0.2 + thr * 1.1, fuel: clamp(1 - raceTime / 1500, 0.05, 1),
      distance: dist, bestLap, lastLap, currentLap: lapTime, raceTime,
      lap, position: 3, accel: Math.round(thr * 255), brake: Math.round(brk * 255),
      clutch: 0, handbrake: 0, gearRaw: gear + 1, steer: Math.round(steer * 127),
      tireWear: wear, trackOrdinal: 990,
    };
  };
}

// ─────────────────────── 极简 WebSocket 服务端 ───────────────────────
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(payload, opcode = 0x1) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const len = data.length;
  let head;
  if (len < 126) {
    head = Buffer.alloc(2);
    head[1] = len;
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 127;
    head.writeUInt32BE(0, 2);
    head.writeUInt32BE(len, 6);
  }
  head[0] = 0x80 | opcode;
  return Buffer.concat([head, data]);
}

class WSConn {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.frags = [];
    this.alive = true;
    this.onmessage = null;
    this.onclose = null;
    socket.on('data', (c) => this._feed(c));
    socket.on('close', () => this._closed());
    socket.on('error', () => this._closed());
  }
  _closed() {
    if (!this.alive) return;
    this.alive = false;
    if (this.onclose) this.onclose();
  }
  send(str) {
    if (!this.alive) return;
    try { this.socket.write(encodeFrame(str, 0x1)); } catch (e) { this._closed(); }
  }
  ping() {
    if (!this.alive) return;
    try { this.socket.write(encodeFrame(Buffer.alloc(0), 0x9)); } catch (e) { this._closed(); }
  }
  close() {
    if (!this.alive) return;
    try { this.socket.write(encodeFrame(Buffer.alloc(0), 0x8)); this.socket.end(); } catch (e) { /* ignore */ }
    this._closed();
  }
  _feed(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        len = this.buf.readUInt32BE(6);
        off = 10;
      }
      const need = off + (masked ? 4 : 0) + len;
      if (this.buf.length < need) return;
      let payload = this.buf.subarray(off + (masked ? 4 : 0), need);
      if (masked) {
        const mask = this.buf.subarray(off, off + 4);
        const p = Buffer.from(payload);
        for (let i = 0; i < p.length; i++) p[i] ^= mask[i & 3];
        payload = p;
      }
      this.buf = this.buf.subarray(need);

      if (opcode === 0x8) { this.close(); return; }
      if (opcode === 0x9) { try { this.socket.write(encodeFrame(payload, 0xA)); } catch (e) { /* ignore */ } continue; }
      if (opcode === 0xA) continue;
      if (opcode === 0x0) { this.frags.push(payload); }
      else { this.frags = [payload]; }
      if (fin) {
        const full = Buffer.concat(this.frags);
        this.frags = [];
        if (this.onmessage) this.onmessage(full.toString('utf8'));
      }
    }
  }
}

// ───────────────────────────── 状态 ─────────────────────────────
const clients = new Set();
const state = {
  lastGameAt: 0,
  lastData: null,
  hz: 0,
  pkts: 0,
  badLen: 0,
  badSizes: new Map(),
  demoOn: CFG.demo,
  variant: '-',
  usbDevices: [],
  tunnelReady: false,
};
let sim = makeSimulator();
let simT = 0;

// ───────────────────────── HTTP + WS 服务 ─────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function lanIPs() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const i of ifs[name] || []) {
      if (i.family === 'IPv4' && !i.internal) out.push(i.address);
    }
  }
  return out;
}

const server = http.createServer((req, res) => {
  const url = decodeURIComponent((req.url || '/').split('?')[0]);
  if (url === '/status') {
    res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true, game: Date.now() - state.lastGameAt < 1500,
      demo: state.demoOn, hz: state.hz, clients: clients.size,
      variant: state.variant, usb: state.usbDevices, tunnel: state.tunnelReady,
      udpPort: CFG.udpPort, wsPort: CFG.wsPort, beaconPort: CFG.beaconPort,
      ips: lanIPs(), pkts: state.pkts, badLen: state.badLen,
    }));
    return;
  }
  // 静态资源: 手机浏览器可直接访问, 作为免安装的兜底方案
  let rel = url === '/' ? '/index.html' : url;
  const file = path.join(CFG.dashDir, path.normalize(rel).replace(/^([\/\\])+/, ''));
  if (!file.startsWith(CFG.dashDir)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404'); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );
  socket.setNoDelay(true);
  const conn = new WSConn(socket);
  clients.add(conn);
  const ip = (req.socket.remoteAddress || '').replace('::ffff:', '');
  log(`${C.g}[${ts()}] 手机已连接${C.x} ${C.d}${ip}  在线 ${clients.size} 台${C.x}`);

  conn.send(JSON.stringify({ type: 'hello', udpPort: CFG.udpPort, lockDeg: CFG.lockDeg, tRefF: CFG.tRefF, pRefBar: CFG.pRefBar }));
  // 只推送仍然新鲜的遥测数据: 游戏闪退后 lastData 是最后一帧, 直接推会让手机卡在那帧
  if (state.lastData && Date.now() - state.lastGameAt < 1500) {
    conn.send(JSON.stringify({ type: 't', d: state.lastData }));
  } else {
    conn.send(JSON.stringify({ type: 'idle' }));
  }

  conn.onmessage = (msg) => {
    // 客户端可发 {type:'cfg', lockDeg, pRefBar, tRefF} 调整估算参数
    try {
      const m = JSON.parse(msg);
      if (m.type === 'cfg') {
        if (Number.isFinite(m.lockDeg)) CFG.lockDeg = clamp(+m.lockDeg, 90, 900);
        if (Number.isFinite(m.pRefBar)) CFG.pRefBar = clamp(+m.pRefBar, 0.8, 4);
        if (Number.isFinite(m.tRefF)) CFG.tRefF = clamp(+m.tRefF, 60, 260);
        log(`${C.c}[${ts()}] 参数更新${C.x} 方向盘行程 ${CFG.lockDeg}°  基准胎压 ${CFG.pRefBar} bar @ ${CFG.tRefF}°F`);
      }
    } catch (e) { /* ignore */ }
  };
  conn.onclose = () => {
    clients.delete(conn);
    log(`${C.y}[${ts()}] 手机已断开${C.x} ${C.d}${ip}  在线 ${clients.size} 台${C.x}`);
  };
});

function broadcast(obj) {
  if (!clients.size) return;
  const s = JSON.stringify(obj);
  for (const c of clients) c.send(s);
}

// ───────────────────────── 电脑硬件状态采集 ─────────────────────────
// 供手机在"未连接游戏"时展示电脑状态。
// CPU 占用 / 内存: Node 原生 os 模块(零子进程开销, 每秒差分计算)。
// GPU / 网卡: 常驻 PowerShell 进程每秒输出一行 JSON(只启动一次, 避免反复拉起开销)。
// CPU 温度 / 风扇转速: 笔记本的 ACPI 与 Win32_Fan 通常不暴露, 这里尝试读
//   LibreHardwareMonitor(开源硬件监控)的 WMI 接口; 没装就留空, 前端显示 "--"。
const sys = {
  cpu: 0,                 // CPU 占用 %
  mem: 0,                 // 内存占用 %
  memTotal: os.totalmem(),
  memUsed: 0,
  cpuTemp: null,          // °C, 需 LHM
  gpuTemp: null,          // °C, 需 nvidia-smi
  gpuLoad: null,          // %
  vramUsed: null,          // MiB, 需 nvidia-smi
  vramTotal: null,         // MiB
  cpuFreq: null,           // MHz, 优先 LHM 各核心平均(实时睿频), 兜底 WMI 基频
  gpuName: '',
  fan: null,              // RPM, 需 LHM(多数笔记本硬件不报告)
  cpuPow: null,            // CPU 封装功耗 W
  gpuPow: null,            // GPU 功耗 W
  netUp: 0,               // KB/s
  netDown: 0,
};
let _cpuLast = os.cpus();

function pollSysFast() {
  const c = os.cpus();
  let idle = 0, total = 0;
  for (let i = 0; i < c.length; i++) {
    const a = _cpuLast[i].times, b = c[i].times;
    total += (b.user - a.user) + (b.nice - a.nice) + (b.sys - a.sys) + (b.idle - a.idle) + (b.irq - a.irq);
    idle += b.idle - a.idle;
  }
  sys.cpu = total > 0 ? Math.round((1 - idle / total) * 100) : 0;
  _cpuLast = c;
  sys.memTotal = os.totalmem();
  sys.memUsed = os.totalmem() - os.freemem();
  sys.mem = Math.round(sys.memUsed / sys.memTotal * 100);
}

const PS_SYS = [
  "$ErrorActionPreference='SilentlyContinue'",
  '$last=$null; $lastT=$null',
  'while($true){',
  '  $o=@{gpuTemp=$null;gpuLoad=$null;gpuName="";netDown=0;netUp=0;cpuTemp=$null;fan=$null}',
  '  if(Get-Command nvidia-smi -ErrorAction SilentlyContinue){',
  '    $g=nvidia-smi --query-gpu=temperature.gpu,utilization.gpu,name,memory.used,memory.total --format=csv,noheader,nounits 2>$null',
  '    if($g){$p=$g.Split(",");if($p.Count -ge 5){$o.gpuTemp=[int]$p[0].Trim();$o.gpuLoad=[int]$p[1].Trim();$o.gpuName=$p[2].Trim();$o.vramUsed=[int]$p[3].Trim();$o.vramTotal=[int]$p[4].Trim()}}',
  '  }',
  '  $ns=Get-NetAdapterStatistics | Where-Object {$_.ReceivedBytes -gt 0} | Sort-Object ReceivedBytes -Descending | Select-Object -First 1',
  '  if($ns){',
  '    $now=Get-Date',
  '    $el=if($lastT){($now-$lastT).TotalSeconds}else{0}',
  '    if($last -and $last.name -eq $ns.Name -and $el -gt 0.1){',
  '      $o.netDown=[math]::Round(($ns.ReceivedBytes-$last.rx)/1KB/$el,1)',
  '      $o.netUp=[math]::Round(($ns.SentBytes-$last.tx)/1KB/$el,1)',
  '    }',
  '    $last=@{name=$ns.Name;rx=$ns.ReceivedBytes;tx=$ns.SentBytes}',
  '    $lastT=$now',
  '  }',
  '  $cs=Get-CimInstance Win32_Processor -ErrorAction SilentlyContinue | Select-Object -First 1',

'  $lhm=Get-CimInstance -Namespace root/LibreHardwareMonitor -ClassName Sensor -ErrorAction SilentlyContinue',
  '  if($lhm){',
  '    $ct=$lhm | Where-Object {$_.SensorType -eq "Temperature" -and $_.Name -match "CPU Package"} | Select-Object -First 1',
  '    if($ct){$o.cpuTemp=[math]::Round($ct.Value,1)}',
  '    $fn=$lhm | Where-Object {$_.SensorType -eq "Fan"} | Sort-Object Value -Descending | Select-Object -First 1',
  '    if($fn){$o.fan=[int]$fn.Value}',
  '    $cp=$lhm | Where-Object {$_.SensorType -eq "Power" -and $_.Name -eq "CPU Package"} | Select-Object -First 1',
  '    if($cp){$o.cpuPow=[math]::Round($cp.Value,1)}',
  '    $gp=$lhm | Where-Object {$_.SensorType -eq "Power" -and $_.Name -eq "GPU Package"} | Select-Object -First 1',
'    $clk=$lhm | Where-Object {$_.SensorType -eq "Clock" -and $_.Name -match "CPU Core"}',
'    if($clk){$o.cpuFreq=[int][math]::Round(($clk | Measure-Object -Property Value -Average).Average)} elseif($cs){$o.cpuFreq=[int]$cs.CurrentClockSpeed}',
  '    if($gp){$o.gpuPow=[math]::Round($gp.Value,1)}',
  '  }',
  '  Write-Output (ConvertTo-Json -Compress $o)',
  '  Start-Sleep -Milliseconds 1000',
  '}',
].join('\n');

let psSys = null;
function startSysProbe() {
  if (process.platform !== 'win32') return;
  // 脚本写成临时 .ps1 再用 -File 执行。
  // 不能用 -Command 传多行脚本: 脚本里有 gpuName="" 这类双引号,
  // 经过命令行参数解析会被破坏, 导致网卡速率那几行解析异常(一直推送 0)。
  const psFile = path.join(os.tmpdir(), 'forzadash-sys.ps1');
  try {
    fs.writeFileSync(psFile, PS_SYS, 'utf8');
    psSys = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psFile], { windowsHide: true });
    let buf = '';
    psSys.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line.startsWith('{')) {
          try { Object.assign(sys, JSON.parse(line)); } catch (e) { /* 忽略半行 */ }
        }
      }
    });
    psSys.on('error', () => { psSys = null; });
    psSys.on('exit', () => { psSys = null; });
  } catch (e) { psSys = null; }
}

// ───────────────────────── 赛后圈速分析 ─────────────────────────
// 记录每圈的速度-里程轨迹, 比赛结束(退出赛道)时生成报告并推送给手机端。
//
// 实测踩过的坑(亚斯码头 5 圈完整无暂停的那份报告):
//   1. 用游戏的 lap 号变化判定过线不可靠 —— 第 0 圈把发车圈和第 1 圈合并成了一圈
//      (里程 10558m ≈ 两圈), 5 圈只记成 4 圈。
//   2. 用 d.lastLap 当圈速不可靠 —— 那局里它是累计时间(10557.9 秒), 而且每帧覆盖。
//   3. 用游戏累计里程做横轴有跳变(单帧 5275m)。
// 改法: 过线靠 curLap 计时器回退判定; 圈速取回退前的计时值;
//       里程用速度积分(各圈从 0 起算, 天然对齐, 不受累计里程跳变影响)。
const Race = {
  laps: [],            // 已完成圈 [{n, time, trace:[[里程m, 速度km/h],...]}]
  cur: null,           // 进行中的圈
  wasOn: false,
  pendingEnd: false,   // on 已掉但尚未确认结束(可能是暂停)
  endAt: 0,
  END_CONFIRM: 30000,  // on 连续为 0 满 30 秒才认定比赛结束(用户习惯暂停约 30 秒)
  SAMPLE_DT: 0.1,      // 10Hz 采样, 足够画平滑曲线
  MIN_PTS: 10,         // 少于此点数视为无效圈
  LAP_DROP: 1.0,       // curLap 回退超过此值(秒) 视为过线
};

function trackRace(d) {
  const on = !!d.on;
  const now = Date.now();
  if (on) {
    Race.pendingEnd = false;            // 恢复比赛 → 取消待定的结束判定
  } else {
    if (Race.wasOn) { Race.pendingEnd = true; Race.endAt = now; }
    if (Race.pendingEnd && now - Race.endAt >= Race.END_CONFIRM) {
      finishRace();
      Race.pendingEnd = false;
    }
  }
  Race.wasOn = on;
  // 注意: on 掉到 0 时不能清空 Race.cur —— 可能是暂停, 确认结束(30秒后)才结算。
  // 曾在这里直接清空, 导致最后一圈丢失(5 圈只记成 4 圈)。
  if (!on) return;

  const t = d.curLap || 0;
  let c = Race.cur;
  // 过线: 当前圈计时器回退
  if (c && t < c.lastT - Race.LAP_DROP) {
    c.time = c.lastT;                   // 上一圈用时 = 回退前的计时值
    if (c.trace.length >= Race.MIN_PTS) Race.laps.push(c);
    c = null;
  }
  if (!c) {
    c = Race.cur = {
      n: Race.laps.length + 1,          // 自己编号, 不依赖游戏 lap 号
      time: 0, trace: [], lastT: -1, lastSample: -1,
      dist: 0, lastWall: now,
    };
  }
  // 里程: 速度积分(m), 每圈从 0 起算
  const dt = Math.min(0.5, Math.max(0, (now - c.lastWall) / 1000));
  c.dist += (d.v / 3.6) * dt;
  c.lastWall = now;
  c.lastT = t;
  if (c.lastSample < 0 || t - c.lastSample >= Race.SAMPLE_DT) {
    // trace 每点 22 个字段(专业 log 的多通道):
    //   0 里程m  1 速度km/h  2 转速  3 档位  4 油门%  5 刹车%  6 转向%
    //   7 横向G  8 纵向G  9 功率kW
    //   10-13 胎温°C[FL,FR,RL,RR]  14-17 胎损%  18-21 悬挂行程
    const tt = d.tt || [0, 0, 0, 0];
    const tw = d.tw || [0, 0, 0, 0];
    const sp = d.susp || [0, 0, 0, 0];
    c.trace.push([
      r2(c.dist), r1(d.v), Math.round(d.rpm), d.gearRaw | 0,
      r1(d.thr), r1(d.brk), r1(d.st), r2(d.gLat), r2(d.gLon), r1(d.kw),
      r1(tt[0]), r1(tt[1]), r1(tt[2]), r1(tt[3]),
      r1((tw[0] || 0) * 100), r1((tw[1] || 0) * 100), r1((tw[2] || 0) * 100), r1((tw[3] || 0) * 100),
      r2(sp[0]), r2(sp[1]), r2(sp[2]), r2(sp[3]),
    ]);
    c.lastSample = t;
  }
}

function finishRace() {
  const c = Race.cur;
  if (c && c.trace.length >= Race.MIN_PTS) {
    if (!(c.time > 0)) c.time = c.lastT;   // 未过线的最后一圈, 用计时器末值
    Race.laps.push(c);
  }
  Race.cur = null;
  const laps = Race.laps.filter((l) => l.time > 0);
  Race.laps = [];
  if (!laps.length) return;

  // 圈速取游戏给出的 lastLap 更准; 轨迹末点时间兜底
  let best = 0;
  for (let i = 1; i < laps.length; i++) {
    if (laps[i].time < laps[best].time) best = i;
  }
  const summary = {
    type: 'raceEnd',
    at: Date.now(),
    bestIndex: best,
    laps: laps.map((l, i) => ({
      n: l.n,
      time: r3(l.time),
      best: i === best,
      trace: l.trace,
    })),
  };
  broadcast(summary);
  try { saveReport(summary); } catch (e) { log(`${C.y}  报告保存失败: ${e.message}${C.x}`); }
  log(`${C.g}[${ts()}] 比赛结束${C.x} 共 ${laps.length} 圈, 最快 ${fmtLapT(laps[best].time)} (第 ${laps[best].n} 圈)`);
}

const fmtLapT = (t) => {
  if (!(t > 0)) return '--.---';
  const m = Math.floor(t / 60), s = t - m * 60;
  return `${m}:${s.toFixed(3).padStart(6, '0')}`;
};

/** 把比赛报告存成自包含 HTML, 可用浏览器打开 */
function saveReport(sum) {
  const dir = path.join(__dirname, 'reports');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const d = new Date(sum.at);
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const file = path.join(dir, `比赛报告-${stamp}.html`);
  fs.writeFileSync(file, renderReportHtml(sum), 'utf8');
  log(`${C.d}  报告已保存: ${file}${C.x}`);
  state.lastReport = file;
}

function renderReportHtml(sum) {
  const data = JSON.stringify(sum.laps.map((l) => ({ n: l.n, time: l.time, best: l.best, trace: l.trace })));
  const rows = sum.laps.map((l) =>
    `<tr class="${l.best ? 'b' : ''}"><td>第 ${l.n} 圈</td><td>${fmtLapT(l.time)}</td><td>${l.best ? '最快' : '+' + (l.time - sum.laps[sum.bestIndex].time).toFixed(3)}</td></tr>`
  ).join('');
  const checks = sum.laps.map((l, i) =>
    `<label class="ck${l.best ? ' best' : ''}"><input type="checkbox" data-i="${i}"><span>第 ${l.n} 圈</span><em>${fmtLapT(l.time)}</em></label>`
  ).join('');

  // 通道定义: 与网关 trace 的字段下标一一对应
  const CH = JSON.stringify([
    { id: 'v', name: '速度', unit: 'km/h', col: 1, color: '#f4f4f2', dec: 1 },
    { id: 'rpm', name: '转速', unit: 'r/min', col: 2, color: '#ffd54f', dec: 0 },
    { id: 'gear', name: '档位', unit: '', col: 3, color: '#4fc3f7', dec: 0, step: true },
    { id: 'thr', name: '油门', unit: '%', col: 4, color: '#66bb6a', dec: 0 },
    { id: 'brk', name: '刹车', unit: '%', col: 5, color: '#ef5350', dec: 0 },
    { id: 'st', name: '转向', unit: '%', col: 6, color: '#ba68c8', dec: 0, sym: true },
    { id: 'kw', name: '功率', unit: 'kW', col: 9, color: '#ffee58', dec: 0 },
    { id: 'gLat', name: '横向G', unit: 'G', col: 7, color: '#26c6da', dec: 2, sym: true },
    { id: 'gLon', name: '纵向G', unit: 'G', col: 8, color: '#ffa726', dec: 2, sym: true },
    { id: 'tt', name: '胎温', unit: '°C', col: 10, n: 4, color: '#ff7043', dec: 0, labels: ['FL', 'FR', 'RL', 'RR'] },
    { id: 'tw', name: '胎损', unit: '%', col: 14, n: 4, color: '#8d6e63', dec: 1, labels: ['FL', 'FR', 'RL', 'RR'] },
    { id: 'susp', name: '悬挂', unit: '', col: 18, n: 4, color: '#78909c', dec: 2, labels: ['FL', 'FR', 'RL', 'RR'] },
  ]);

  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>比赛遥测报告</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#0c0c0c;color:#f4f4f2;font-family:"Barlow Condensed","Helvetica Neue",Arial,"PingFang SC","Microsoft YaHei",sans-serif}
.wrap{max-width:1320px;margin:0 auto;padding:22px}
h1{font-size:26px;font-weight:600;margin:0 0 4px;letter-spacing:.04em}
.sub{color:#9a9a98;font-size:14px;margin-bottom:12px}
.bar{display:flex;flex-wrap:wrap;gap:7px 9px;align-items:center;margin-bottom:10px}
.sec{color:#6e6e6c;font-size:12px;letter-spacing:.1em;margin:10px 0 6px}
.ck,.ch{display:inline-flex;align-items:center;gap:6px;padding:5px 11px;border:1px solid #2c2c2c;border-radius:8px;
  background:#131313;cursor:pointer;font-size:13px;user-select:none}
.ck:hover,.ch:hover{border-color:#444}
.ck input,.ch input{accent-color:#d5001c;cursor:pointer;margin:0}
.ck em{font-style:normal;color:#9a9a98;font-size:12px}
.ck.best{border-color:#5a1016}
.ck.on{border-color:#4fc3f7;background:#10222b}
.ck.on2{border-color:#ffb74d;background:#2b2110}
.ch i{width:9px;height:9px;border-radius:2px;display:inline-block}
.ch.off{opacity:.42}
.btn{background:#1a1a1a;border:1px solid #3a3a3a;color:#c8c8c6;border-radius:8px;padding:5px 13px;font:500 13px inherit;cursor:pointer}
.btn:hover{border-color:#666;color:#fff}
.hint{color:#6e6e6c;font-size:12px;margin-left:auto}
.cvbox{position:relative}
canvas{width:100%;height:auto;display:block;background:#101010;border:1px solid #2c2c2c;border-radius:12px;cursor:crosshair}
#tip{position:absolute;display:none;pointer-events:none;background:rgba(16,16,16,.97);border:1px solid #3a3a3a;
  border-radius:8px;padding:8px 11px;font-size:12px;line-height:1.6;white-space:nowrap;z-index:5;
  box-shadow:0 6px 20px rgba(0,0,0,.55)}
#tip .hd{color:#9a9a98;font-size:11px;margin-bottom:4px;letter-spacing:.06em}
#tip .row{display:flex;justify-content:space-between;gap:16px}
#tip .row b{font-weight:600;color:#fff;font-variant-numeric:tabular-nums}
#tip .row span{color:#b8b8b6}
#tip .d{color:#9a9a98;margin-top:3px;padding-top:3px;border-top:1px solid #2c2c2c}
table{width:100%;border-collapse:collapse;margin-top:18px;font-size:15px}
th,td{text-align:left;padding:8px 12px;border-bottom:1px solid #242424}
th{color:#9a9a98;font-weight:500;font-size:12px;letter-spacing:.08em}
tr.b td{color:#fff;font-weight:600}
tr.b td:last-child{color:#d5001c}
</style></head><body><div class="wrap">
<h1>比赛遥测报告</h1>
<div class="sub">共 ${sum.laps.length} 圈 · 最快圈 ${fmtLapT(sum.laps[sum.bestIndex].time)}（第 ${sum.laps[sum.bestIndex].n} 圈）</div>

<div class="sec">圈选择（最多 2 圈对比）</div>
<div class="bar">${checks}<button class="btn" id="reset">重置视图</button>
<span class="hint">滚轮缩放 · 拖拽平移 · 双击重置</span></div>

<div class="sec">通道</div>
<div class="bar" id="chs"></div>

<div class="cvbox"><canvas id="c" width="2400" height="1500"></canvas><div id="tip"></div></div>

<table><thead><tr><th>圈</th><th>圈速</th><th>与最快圈差</th></tr></thead><tbody>${rows}</tbody></table>
</div><script>
const LAPS=${data};
const CH=${CH};
const cv=document.getElementById('c'),ctx=cv.getContext('2d'),tip=document.getElementById('tip');
const W=cv.width,H=cv.height;
const PL=150,PR=118,PT=18,PB=54;
const pw=W-PL-PR;

let DMAX=0;
LAPS.forEach(function(l){const t=l.trace;if(t.length){const e=t[t.length-1][0];if(e>DMAX)DMAX=e;}});
DMAX=DMAX||1;
const view={x0:0,x1:DMAX};
const sel=[];                     // 勾选的圈(最多 2)
const C1='#4fc3f7',C2='#ffb74d',CBEST='#d5001c',CDIM='rgba(244,244,242,.26)';
const on=new Set(CH.map(function(c){return c.id;}));   // 启用的通道
const WHEEL=['#ff7043','#ffb74d','#aed581','#4fc3f7'];  // 多轮通道的区分色

function vis(){return sel.length?sel.slice():LAPS.map(function(_,i){return i;});}
function lapCol(i){if(sel.length)return sel[0]===i?C1:C2;return LAPS[i].best?CBEST:CDIM;}
function lapW(i){return sel.length?3:(LAPS[i].best?3:1.6);}
function X(m){return PL+(m-view.x0)/(view.x1-view.x0)*pw;}

function sampleAt(i,m,col){
  const tr=LAPS[i].trace;let lo=0,hi=tr.length-1;
  while(lo<hi){const mid=(lo+hi)>>1;if(tr[mid][0]<m)lo=mid+1;else hi=mid;}
  const a=tr[lo],b=tr[Math.max(0,lo-1)];
  if(!b||b===a)return a[col];
  const sp=a[0]-b[0];if(!(sp>0))return a[col];
  const k=Math.max(0,Math.min(1,(m-b[0])/sp));
  return b[col]+(a[col]-b[col])*k;
}

// 布局: 按启用通道数均分高度
function layout(){
  const act=CH.filter(function(c){return on.has(c.id);});
  const n=act.length||1;
  const gap=6;
  const h=(H-PT-PB-gap*(n-1))/n;
  return act.map(function(c,i){return {ch:c,y:PT+i*(h+gap),h:h};});
}

let hoverM=null;

function draw(){
  ctx.clearRect(0,0,W,H);
  const rows=layout();
  const span=view.x1-view.x0;

  // X 轴刻度(只画在最下面一行下方)
  const raw=span/9,mag=Math.pow(10,Math.floor(Math.log10(raw))),norm=raw/mag;
  const tStep=(norm<1.5?1:norm<3.5?2:norm<7.5?5:10)*mag;
  const t0=Math.ceil(view.x0/tStep)*tStep;
  ctx.font='20px sans-serif';ctx.textAlign='center';ctx.textBaseline='top';ctx.fillStyle='#8a8a88';
  for(let t=t0;t<=view.x1+1e-6;t+=tStep){
    const x=Math.round(X(t))+0.5;
    rows.forEach(function(r){
      ctx.strokeStyle='#1e1e1e';ctx.lineWidth=1;
      ctx.beginPath();ctx.moveTo(x,r.y);ctx.lineTo(x,r.y+r.h);ctx.stroke();
    });
    ctx.fillText(Math.round(t)+'m',x,H-PB+12);
  }
  ctx.textAlign='center';ctx.fillStyle='#6e6e6c';ctx.fillText('本圈里程 (米)',W/2,H-20);

  const vi=vis();
  rows.forEach(function(r){
    const c=r.ch;
    // 通道底板
    ctx.fillStyle='#151515';ctx.fillRect(PL,r.y,pw,r.h);
    // 量程
    let lo=Infinity,hi=-Infinity;
    vi.forEach(function(i){
      const tr=LAPS[i].trace;
      for(let k=0;k<tr.length;k++){
        const p=tr[k];if(p[0]<view.x0-40||p[0]>view.x1+40)continue;
        const n=c.n||1;
        for(let q=0;q<n;q++){const v=p[c.col+q];if(v<lo)lo=v;if(v>hi)hi=v;}
      }
    });
    if(!isFinite(lo)||!isFinite(hi)){lo=0;hi=1;}
    if(c.sym){const m=Math.max(Math.abs(lo),Math.abs(hi),0.1);lo=-m;hi=m;}
    else if(c.step){lo=Math.floor(lo);hi=Math.ceil(hi);if(hi-lo<1)hi=lo+1;}
    else{lo=Math.min(lo,0);hi=Math.max(hi,0.001);const pad=(hi-lo)*0.08;hi+=pad;}
    const Y=function(v){return r.y+r.h-((v-lo)/(hi-lo))*r.h;};

    // 零线
    if(lo<0&&hi>0){const y=Math.round(Y(0))+0.5;ctx.strokeStyle='#2a2a2a';ctx.beginPath();ctx.moveTo(PL,y);ctx.lineTo(PL+pw,y);ctx.stroke();}

    // 曲线
    vi.forEach(function(i){
      const tr=LAPS[i].trace;
      const n=c.n||1;
      for(let q=0;q<n;q++){
        ctx.beginPath();let st=false,prevY=0;
        for(let k=0;k<tr.length;k++){
          const p=tr[k];if(p[0]<view.x0-40||p[0]>view.x1+40)continue;
          const x=X(p[0]),y=Y(p[c.col+q]);
          if(!st){ctx.moveTo(x,y);st=true;}
          else if(c.step){ctx.lineTo(x,prevY);ctx.lineTo(x,y);}   // 阶梯: 先水平后垂直
          else ctx.lineTo(x,y);
          prevY=y;
        }
        ctx.strokeStyle=c.n?(sel.length?lapCol(i):WHEEL[q]):(sel.length?lapCol(i):(c.color));
        ctx.lineWidth=c.n?2:(sel.length?2.6:(LAPS[i].best?2.6:1.5));
        if(!sel.length&&!c.n&&!LAPS[i].best)ctx.strokeStyle=CDIM;
        ctx.lineJoin='round';ctx.stroke();
      }
    });

    // 左侧标签
    ctx.textAlign='right';ctx.textBaseline='middle';
    ctx.fillStyle=c.color;ctx.font='600 24px sans-serif';ctx.fillText(c.name,PL-14,r.y+r.h/2-11);
    ctx.fillStyle='#7a7a78';ctx.font='18px sans-serif';ctx.fillText(c.unit,PL-14,r.y+r.h/2+13);
    // 右侧量程
    ctx.textAlign='left';ctx.textBaseline='top';ctx.fillStyle='#5e5e5c';ctx.font='17px sans-serif';
    ctx.fillText(hi.toFixed(c.dec),PL+pw+10,r.y+2);
    ctx.textBaseline='bottom';ctx.fillText(lo.toFixed(c.dec),PL+pw+10,r.y+r.h-2);

    // 悬停读数
    if(hoverM!==null&&hoverM>=view.x0&&hoverM<=view.x1){
      const x=Math.round(X(hoverM))+0.5;
      ctx.strokeStyle='rgba(244,244,242,.32)';ctx.lineWidth=1;
      ctx.beginPath();ctx.moveTo(x,r.y);ctx.lineTo(x,r.y+r.h);ctx.stroke();
      const n=c.n||1;
      vi.forEach(function(i){
        for(let q=0;q<n;q++){
          const v=sampleAt(i,hoverM,c.col+q);
          ctx.beginPath();ctx.arc(x,Y(v),4.5,0,6.2832);
          ctx.fillStyle=c.n?WHEEL[q]:lapCol(i);ctx.fill();
          ctx.strokeStyle='#101010';ctx.lineWidth=1.6;ctx.stroke();
        }
      });
      // 右侧当前值
      const n2=c.n||1;
      ctx.textAlign='left';ctx.textBaseline='middle';ctx.font='600 21px sans-serif';
      vi.forEach(function(i,ii){
        for(let q=0;q<n2;q++){
          const v=sampleAt(i,hoverM,c.col+q);
          ctx.fillStyle=c.n?WHEEL[q]:lapCol(i);
          const yy=r.y+r.h/2+(ii-(vi.length-1)/2)*24+(c.n?(q-(n2-1)/2)*20:0);
          ctx.fillText((c.n?(c.labels[q]+' '):'')+v.toFixed(c.dec),PL+pw+10,yy);
        }
      });
    }
  });
}

function showTip(e){
  const r=cv.getBoundingClientRect();
  const mx=(e.clientX-r.left)*(W/r.width);
  const my=(e.clientY-r.top)*(H/r.height);
  if(mx<PL||mx>PL+pw){hoverM=null;tip.style.display='none';draw();return;}
  hoverM=view.x0+(mx-PL)/pw*(view.x1-view.x0);
  const vi=vis();
  // 只显示鼠标所在那一行通道的详细值; 其余通道的读数在图表右侧已有, 免得浮窗过长盖住曲线
  let cur=null;
  layout().forEach(function(rw){if(my>=rw.y&&my<=rw.y+rw.h)cur=rw.ch;});
  let html='<div class="hd">里程 '+Math.round(hoverM)+' m'+(cur?' · '+cur.name+(cur.unit?' ('+cur.unit+')':''):'')+'</div>';
  if(cur){
    const n=cur.n||1;
    vi.forEach(function(i){
      const parts=[];
      for(let q=0;q<n;q++)parts.push(sampleAt(i,hoverM,cur.col+q).toFixed(cur.dec));
      const nm=cur.n?cur.labels.map(function(L,q){return L+' '+parts[q];}).join('  '):parts[0];
      html+='<div class="row"><span>第 '+LAPS[i].n+' 圈</span><b>'+nm+'</b></div>';
    });
  }
  if(sel.length===2){
    // 两圈对比: 速度差
    const a=sampleAt(sel[0],hoverM,1),b=sampleAt(sel[1],hoverM,1);
    html+='<div class="d">速度差 '+(b-a>=0?'+':'')+(b-a).toFixed(1)+' km/h</div>';
  }
  tip.innerHTML=html;tip.style.display='block';
  const box=cv.parentElement.getBoundingClientRect();
  let tx=e.clientX-box.left+16,ty=e.clientY-box.top+16;
  const tw=tip.offsetWidth,th=tip.offsetHeight;
  if(tx+tw>box.width-8)tx=e.clientX-box.left-tw-16;
  if(ty+th>box.height-8)ty=e.clientY-box.top-th-16;
  tip.style.left=Math.max(4,tx)+'px';tip.style.top=Math.max(4,ty)+'px';
  draw();
}
cv.addEventListener('mousemove',showTip);
cv.addEventListener('mouseleave',function(){hoverM=null;tip.style.display='none';draw();});

cv.addEventListener('wheel',function(e){
  e.preventDefault();
  const r=cv.getBoundingClientRect();
  const mx=(e.clientX-r.left)*(W/r.width);
  const m=view.x0+(mx-PL)/pw*(view.x1-view.x0);
  const sp=(view.x1-view.x0)*(e.deltaY<0?0.8:1.25);
  if(sp<40||sp>DMAX)return;
  const k=(m-view.x0)/(view.x1-view.x0);
  view.x0=m-k*sp;view.x1=view.x0+sp;
  if(view.x0<0){view.x0=0;view.x1=sp;}
  if(view.x1>DMAX){view.x1=DMAX;view.x0=Math.max(0,DMAX-sp);}
  draw();
},{passive:false});

let drag=null;
cv.addEventListener('mousedown',function(e){if(e.button!==0)return;drag={x:e.clientX,x0:view.x0,x1:view.x1};cv.style.cursor='grabbing';});
window.addEventListener('mousemove',function(e){
  if(!drag)return;
  const r=cv.getBoundingClientRect();
  const dx=(e.clientX-drag.x)*(W/r.width);
  const dm=-dx/pw*(drag.x1-drag.x0);
  let a=drag.x0+dm,b=drag.x1+dm;
  if(a<0){b-=a;a=0;}if(b>DMAX){a-=(b-DMAX);b=DMAX;}if(a<0)a=0;
  view.x0=a;view.x1=b;draw();
});
window.addEventListener('mouseup',function(){if(drag){drag=null;cv.style.cursor='crosshair';}});
function resetView(){view.x0=0;view.x1=DMAX;draw();}
cv.addEventListener('dblclick',resetView);
document.getElementById('reset').addEventListener('click',resetView);

// 圈选择
const boxes=Array.prototype.slice.call(document.querySelectorAll('.ck input'));
function paint(){boxes.forEach(function(b){const i=+b.dataset.i,l=b.parentElement;l.classList.remove('on','on2');if(sel[0]===i)l.classList.add('on');else if(sel[1]===i)l.classList.add('on2');});}
boxes.forEach(function(b){b.addEventListener('change',function(){
  const i=+b.dataset.i;
  if(b.checked){sel.push(i);if(sel.length>2){const o=sel.shift();boxes[o].checked=false;}}
  else{const k=sel.indexOf(i);if(k>=0)sel.splice(k,1);}
  paint();draw();
});});

// 通道开关
const chBox=document.getElementById('chs');
CH.forEach(function(c){
  const l=document.createElement('label');l.className='ch';
  l.innerHTML='<input type="checkbox" checked><i style="background:'+c.color+'"></i><span>'+c.name+'</span>';
  l.querySelector('input').addEventListener('change',function(ev){
    if(ev.target.checked){on.add(c.id);l.classList.remove('off');}else{on.delete(c.id);l.classList.add('off');}
    draw();
  });
  chBox.appendChild(l);
});

draw();
</script></body></html>`;
}

// ───────────────────────────── UDP 收包 ─────────────────────────────
const udp = dgram.createSocket('udp4');
let hzCount = 0;
let hzT = Date.now();

udp.on('message', (msg) => {
  const p = parsePacket(msg);
  if (!p) {
    state.badLen++;
    const k = msg.length;
    state.badSizes.set(k, (state.badSizes.get(k) || 0) + 1);
    if (state.badSizes.get(k) === 1) {
      log(`${C.y}[${ts()}] 收到未知长度的数据包: ${k} 字节 (期望 232/311/324/331)${C.x}`);
    }
    return;
  }
  state.pkts++;
  hzCount++;
  state.lastGameAt = Date.now();
  state.variant = p.variant;
  if (state.demoOn && !CFG.demo) {
    state.demoOn = false;
    log(`${C.g}[${ts()}] 已收到游戏数据, 退出演示模式${C.x}`);
  }
  const d = normalize(p, 'game');
  state.lastData = d;
  trackRace(d);
  broadcast({ type: 't', d });
});

udp.on('error', (e) => {
  log(`${C.r}UDP 监听失败: ${e.message}${C.x}`);
  if (e.code === 'EADDRINUSE') {
    log(`${C.r}端口 ${CFG.udpPort} 被占用。请关闭占用该端口的程序 (如 SimHub), 或用 --udp 换端口并在游戏里同步修改。${C.x}`);
  }
  process.exit(1);
});

// ─────────────────────── WiFi 发现信标 ───────────────────────
// 广播目标不能只发 255.255.255.255: 那个受限广播常被网卡/路由器丢弃,
// 尤其子网掩码很大时(如 /11)。这里额外向每个网卡自身的子网广播地址各发一份。
function subnetBroadcasts() {
  const out = ['255.255.255.255'];
  try {
    const ifs = os.networkInterfaces();
    for (const name of Object.keys(ifs)) {
      for (const i of ifs[name] || []) {
        if (i.family !== 'IPv4' || i.internal || !i.netmask) continue;
        const ip = i.address.split('.').map(Number);
        const mk = i.netmask.split('.').map(Number);
        if (ip.length !== 4 || mk.length !== 4 || ip.some(isNaN) || mk.some(isNaN)) continue;
        const b = ip.map((o, k) => ((o & mk[k]) | (~mk[k] & 255)) & 255);
        const s = b.join('.');
        if (!out.includes(s)) out.push(s);
      }
    }
  } catch (e) { /* ignore */ }
  return out;
}

const beacon = dgram.createSocket('udp4');
beacon.bind(() => {
  try { beacon.setBroadcast(true); } catch (e) { /* ignore */ }
});
setInterval(() => {
  const payload = Buffer.from(JSON.stringify({
    service: 'forza-dash', wsPort: CFG.wsPort, udpPort: CFG.udpPort,
    game: Date.now() - state.lastGameAt < 1500, ips: lanIPs(),
  }));
  for (const target of subnetBroadcasts()) {
    try { beacon.send(payload, CFG.beaconPort, target); } catch (e) { /* ignore */ }
  }
}, 1000);

// ─────────────────── 60Hz 主循环 (演示 + 统计) ───────────────────
setInterval(() => {
  const now = Date.now();
  const gameAlive = now - state.lastGameAt < 1500;

  if (CFG.autoDemo && !gameAlive && !state.demoOn && now - startAt > 8000) {
    state.demoOn = true;
    log(`${C.y}[${ts()}] 8 秒未收到游戏数据, 进入演示模式 (--auto-demo)${C.x}`);
  }

  if (state.demoOn) {
    const dt = 1 / 60;
    simT += dt;
    const p = sim(1 / 60);
    const d = normalize(p, 'demo');
    d.hz = 60;
    state.lastData = d;
    broadcast({ type: 't', d });
  } else if (!gameAlive && state.lastData) {
    // 游戏停止发包: 通知前端进入等待态
    broadcast({ type: 'idle' });
  }

  if (now - hzT >= 1000) {
    state.hz = Math.round(hzCount * 1000 / (now - hzT));
    hzCount = 0;
    hzT = now;
  }
}, 1000 / 60);

// 保活
setInterval(() => { for (const c of clients) c.ping(); }, 15000);

// ─────────────────────── adb 守护 (USB 自动连接) ───────────────────────
let adbBusy = false;
const launched = new Set();     // 已自动拉起 App 的设备

function adbRun(args, cb) {
  if (!ADB) return cb(new Error('adb 未找到'));
  execFile(ADB, args, { timeout: 8000, windowsHide: true }, (err, stdout, stderr) => {
    cb(err, String(stdout || ''), String(stderr || ''));
  });
}

function adbWatch() {
  if (adbBusy || !ADB) return;
  adbBusy = true;
  adbRun(['devices'], (err, out) => {
    adbBusy = false;
    if (err) return;
    const devs = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.trim().match(/^(\S+)\s+device\b/);
      if (m) devs.push(m[1]);
    }
    state.usbDevices = devs;

    for (const serial of devs) {
      // 每次都核对隧道是否真的存在。
      // adb server 重启(或 daemon 被回收)会清空 reverse 规则, 但设备列表不变,
      // 只靠本地记录判断会导致"以为已建立、实际已失效"。
      adbRun(['-s', serial, 'reverse', '--list'], (e1, out1) => {
        const has = !e1 && out1.indexOf('tcp:' + CFG.wsPort + ' tcp:' + CFG.wsPort) >= 0;
        if (has) {
          state.tunnelReady = true;
          if (!launched.has(serial) && !CFG.noLaunch) launchApp(serial);
          return;
        }
        log(`${C.c}[${ts()}] 检测到 USB 设备${C.x} ${serial}  ${C.d}建立隧道...${C.x}`);
        adbRun(['-s', serial, 'reverse', 'tcp:' + CFG.wsPort, 'tcp:' + CFG.wsPort], (e2, o2, s2) => {
          if (e2) {
            state.tunnelReady = false;
            log(`${C.r}  隧道建立失败: ${(s2 || e2.message).trim()}${C.x}`);
            return;
          }
          state.tunnelReady = true;
          log(`${C.g}  USB 隧道就绪${C.x}  手机可直连 127.0.0.1:${CFG.wsPort}`);
          if (!CFG.noLaunch) launchApp(serial);
        });
      });
    }

    // 设备拔出: 清理记录并关闭隧道状态
    for (const s of [...launched]) {
      if (!devs.includes(s)) launched.delete(s);
    }
    if (!devs.length) state.tunnelReady = false;
  });
}

/** 拉起手机端 App (每台设备只做一次) */
function launchApp(serial) {
  launched.add(serial);
  adbRun(['-s', serial, 'shell', 'am', 'start', '-n', CFG.appPkg + '/' + CFG.appPkg + CFG.appActivity],
    (e3, o3, s3) => {
      if (e3 || /Error/.test(o3 + s3)) {
        log(`${C.d}  (未自动启动 App, 可能尚未安装)${C.x}`);
      } else {
        log(`${C.g}  已自动拉起 App${C.x}`);
      }
    });
}

if (ADB && !CFG.noAdb) {
  setInterval(adbWatch, 2000);
  setTimeout(adbWatch, 800);
}

// ───────────────────────────── 启动 ─────────────────────────────
const startAt = Date.now();

/**
 * 单实例探测: 端口已被占用时, 判断是"自己已经在跑"还是别的程序。
 * 用于开机自启场景 —— 已在运行时静默退出, 不弹错误、不打断已有实例。
 */
function probeExisting(cb) {
  const req = http.get(
    { host: '127.0.0.1', port: CFG.wsPort, path: '/status', timeout: 1200 },
    (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => {
        try { cb(JSON.parse(b).ok === true); } catch (e) { cb(false); }
      });
    }
  );
  req.on('error', () => cb(false));
  req.on('timeout', () => { req.destroy(); cb(false); });
}

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    probeExisting((isOurs) => {
      if (isOurs) {
        log(`${C.y}网关已在运行中 (端口 ${CFG.wsPort}), 本实例退出。${C.x}`);
        process.exit(2);        // 2 = 已有实例在跑, 供启动脚本区分
      }
      log(`${C.r}端口 ${CFG.wsPort} 被其他程序占用。请用 --ws 换端口, 或关闭占用者。${C.x}`);
      process.exit(1);
    });
    return;
  }
  log(`${C.r}WebSocket 服务启动失败: ${e.message}${C.x}`);
  process.exit(1);
});

server.listen(CFG.wsPort, '0.0.0.0', () => {
  udp.bind(CFG.udpPort, '0.0.0.0');
  // 电脑硬件状态: 每秒采集并广播(手机在未连游戏时展示)
  startSysProbe();
  setInterval(() => {
    pollSysFast();
    broadcast({ type: 'sys', s: sys });
  }, 1000);
  if (CFG.testReport) {
    setTimeout(() => {
      const mk = (n, time, seed) => {
        const trace = [];
        const LEN = 4200;                      // 模拟赛道长度(米)
        for (let t = 0; t <= time; t += 0.1) {
          const k = t / time;
          const v = 150 + 90 * Math.sin(k * 6.28 * 2.1 + seed) + 40 * Math.sin(k * 6.28 * 5.3 + seed * 2);
          trace.push([r2(k * LEN), r1(Math.max(20, v))]);   // [本圈里程, 速度]
        }
        return { n, time, best: false, trace };
      };
      const laps = [mk(1, 108.4, 1), mk(2, 105.1, 2), mk(3, 103.6, 3)];
      laps[2].best = true;
      log(`${C.y}[${ts()}] 推送模拟比赛报告 (--test-report)${C.x}`);
      broadcast({ type: 'raceEnd', at: Date.now(), bestIndex: 2, laps });
    }, 9000);
  }
  const ips = lanIPs();
  log('');
  log(`${C.c}  极限竞速8 遥测网关${C.x}  ${C.d}v1.0${C.x}`);
  log('  ─────────────────────────────────────────────');
  log(`  游戏遥测监听   UDP  0.0.0.0:${CFG.udpPort}`);
  log(`  手机接入端口   WS   0.0.0.0:${CFG.wsPort}`);
  log(`  WiFi 发现信标  UDP  广播:${CFG.beaconPort}`);
  if (ips.length) log(`  本机局域网地址 ${ips.join('  ')}`);
  log(`  USB 自动隧道   ${ADB && !CFG.noAdb ? C.g + '已启用' + C.x : C.y + '未启用' + C.x}${ADB && !CFG.noAdb ? C.d + '  (' + ADB + ')' + C.x : ''}`);
  log(`  胎压估算基准   ${CFG.pRefBar} bar @ ${CFG.tRefF}°F  ${C.d}方向盘行程 ${CFG.lockDeg}°${C.x}`);
  log('  ─────────────────────────────────────────────');
  log(`  ${C.y}游戏内请设置:${C.x} 设置 > 游戏玩法与 HUD > UDP 比赛遥测`);
  log(`    数据输出        开启`);
  log(`    数据输出 IP     127.0.0.1`);
  log(`    数据输出端口    ${CFG.udpPort}`);
  log(`    数据包格式      车辆仪表板 (Car Dash)`);
  log('');
  if (CFG.demo) log(`${C.y}  演示模式: 正在生成模拟数据${C.x}`);
  else log(`${C.d}  等待游戏数据...  (加 --demo 可先看演示)${C.x}`);
  log('');
});

process.on('SIGINT', () => {
  log(`\n${C.d}正在关闭...${C.x}`);
  for (const c of clients) c.close();
  try { udp.close(); } catch (e) { /* ignore */ }
  try { beacon.close(); } catch (e) { /* ignore */ }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500);
});
