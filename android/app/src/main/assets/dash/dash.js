/* 仪表盘渲染引擎
 * 纯黑底 · 保时捷五联表布局 · Canvas 2D 60fps
 * 布局: 中央大转速表(内嵌时速/档位/功率) · 左时速表 · 右功率表 · 两侧胎压/胎温小表
 */
(function () {
  'use strict';

  const cv = document.getElementById('stage');
  const ctx = cv.getContext('2d', { alpha: false });

  // ───────────────────────── 配色 ─────────────────────────
  const K = {
    bg: '#000000',
    ink: '#f4f4f2',
    ink2: '#a8a8a4',
    ink3: '#5c5c59',
    ink4: '#2e2e2c',
    hair: '#1c1c1b',
    red: '#d5001c',
    needleTip: '#a00015',      // 指针尖端: 比表底红弧(#d5001c)更深一档, 压在红弧上仍能分辨
    redDim: '#7a0d18',
    amber: '#f0a020',
    green: '#3fae5a',
    face: '#070707',
  };
  const FONT = '"Barlow Condensed", "DIN Condensed", "Roboto Condensed", "Helvetica Neue", Arial, sans-serif';
  const f = (w, px) => `${w} ${px}px ${FONT}`;
  // 数字专用字体: 方块感粗体。中文标签仍用 Barlow Condensed
  const NUMFONT = '"Chakra Petch", "Barlow Condensed", "DIN Condensed", Arial, sans-serif';
  const fn = (px) => `700 ${px}px ${NUMFONT}`;

  // ───────────────────────── 状态 ─────────────────────────
  const S = {
    // 连接
    ws: null, connected: false, mode: '', host: '', manualHost: '',
    retryAt: 0, tries: 0, lastMsgAt: 0, hz: 0, idle: false,
    // 原始数据(最新一帧)
    d: null,
    // 平滑后的显示量
    v: 0, rpm: 0, kw: 0, thr: 0, brk: 0, st: 0, rpmMax: 8000,
    tt: [80, 80, 80, 80], tw: [0, 0, 0, 0],
    gLat: 0, gLon: 0, delta: null, deltaMode: 'best', boot: null,
    gear: 'N', fuel: 0, boost: 0,
    // 配置
    unit: 'kmh', tempUnit: 'c', pUnit: 'bar',
    lockDeg: 270, pRefBar: 2.0, tRefF: 165,
    // 布局
    W: 0, H: 0, dpr: 1, portrait: false,
  };

  const store = {
    get(k, d) { try { const v = localStorage.getItem('fd.' + k); return v === null ? d : v; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('fd.' + k, v); } catch (e) { /* ignore */ } },
  };
  S.unit = store.get('unit', 'kmh');
  S.tempUnit = store.get('tempU', 'c');
  S.pUnit = store.get('pU', 'bar');
  S.deltaMode = store.get('deltaM', 'best');
  S.manualHost = store.get('host', '');
  S.lockDeg = +store.get('lock', 270) || 270;
  S.pRefBar = +store.get('pref', 2.0) || 2.0;

  // ───────────────────────── 工具 ─────────────────────────
  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
  const lerp = (a, b, t) => a + (b - a) * t;
  const TAU = Math.PI * 2;
  const D2R = Math.PI / 180;
  /** 指数平滑: 与帧率无关 */
  const ease = (cur, target, rate, dt) => cur + (target - cur) * (1 - Math.exp(-rate * dt));

  function fmtLap(t) {
    if (!t || t <= 0) return '--:--.---';
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return m + ':' + (s < 10 ? '0' : '') + s.toFixed(3);
  }
  const cvtSpeed = (kmh) => (S.unit === 'mph' ? kmh * 0.621371 : kmh);
  const cvtTemp = (c) => (S.tempUnit === 'f' ? c * 9 / 5 + 32 : c);
  const cvtPress = (bar) => (S.pUnit === 'psi' ? bar * 14.5038 : bar);
  const unitSpeed = () => (S.unit === 'mph' ? 'mph' : 'km/h');
  const unitTemp = () => (S.tempUnit === 'f' ? '°F' : '°C');
  const unitPress = () => (S.pUnit === 'psi' ? 'psi' : 'bar');

  const fmtLapShort = (t) => {
    if (!t || t <= 0) return '--.---';
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return (m > 0 ? m + ':' : '') + (s < 10 ? '0' : '') + s.toFixed(3);
  };

  // ─────────────── Delta (相对最佳圈的时间差) ───────────────
  // 游戏遥测不直接提供 delta, 这里自行计算:
  //   按里程采样当前圈的时间轨迹, 与最佳圈同里程点的时间相减。
  //   结果为负 = 比最佳圈快, 为正 = 慢。
  const DL = {
    trace: [],          // 当前圈采样 [{d, t}]
    best: null,         // 最佳圈轨迹(不含起步圈)
    bestTime: 0,
    prev: null,         // 上一圈轨迹
    lapNum: -1,
    lapStartDist: 0,
    lastT: 0,
    SAMPLE_STEP: 8,     // 每 8 米采一个点
  };

  /** 在轨迹中按里程插值取时间, 超出范围返回 null */
  function traceAt(trace, lapDist) {
    if (!trace || trace.length < 2) return null;
    if (lapDist <= trace[0].d) return trace[0].t;
    for (let i = 1; i < trace.length; i++) {
      if (trace[i].d >= lapDist) {
        const a = trace[i - 1], b = trace[i];
        const span = b.d - a.d;
        if (span <= 0) return b.t;
        const k = (lapDist - a.d) / span;
        return a.t + (b.t - a.t) * k;
      }
    }
    return null;
  }

  function updateDelta(d) {
    const lap = d.lap | 0;
    const t = d.curLap;
    const dist = d.dist;
    if (!Number.isFinite(dist) || !Number.isFinite(t)) { S.delta = null; return; }

    // 圈数回退(重新开始比赛) → 全部重置
    if (lap < DL.lapNum) {
      DL.trace = []; DL.best = null; DL.bestTime = 0; DL.prev = null;
      DL.lapNum = lap; DL.lapStartDist = dist; DL.lastT = 0;
      S.delta = null;
      return;
    }

    // 过线: 结算上一圈
    if (lap !== DL.lapNum) {
      // 只有第 2 圈及以后的圈才有资格当基准。
      // 第 1 圈是起步圈(静止发车), 比飞行圈慢好几秒, 一旦被当成最佳圈,
      // 后续所有圈的 delta 都会长期偏负, 失去参考意义。
      if (DL.lapNum >= 2 && DL.lastT > 1 && DL.trace.length > 4) {
        // 比现有最佳圈更快(或还没有最佳圈)则更新基准
        if (!DL.best || DL.lastT <= DL.bestTime + 0.001) {
          DL.best = DL.trace.slice();
          DL.bestTime = DL.lastT;
        }
      }
      // 保存为"上一圈", 供 deltaMode=last 使用
      DL.prev = DL.trace.length > 4 ? DL.trace.slice() : null;
      DL.trace = [];
      DL.lapStartDist = dist;
      DL.lapNum = lap;
    }

    const lapDist = dist - DL.lapStartDist;
    const last = DL.trace[DL.trace.length - 1];
    if (!last || lapDist - last.d >= DL.SAMPLE_STEP) {
      DL.trace.push({ d: lapDist, t });
    }
    DL.lastT = t;

    // 基准: 最佳飞行圈 或 上一圈
    const base = S.deltaMode === 'last' ? DL.prev : DL.best;
    if (base && base.length > 4) {
      const ref = traceAt(base, lapDist);
      const raw = ref === null ? null : t - ref;
      // 异常保护: 偏差过大说明基准圈不可信(过线判定异常/中途重置), 不显示错值
      if (raw === null || !Number.isFinite(raw) || Math.abs(raw) > 30) {
        S.delta = null;
      } else {
        // 轻微平滑, 抹掉过线瞬间的毛刺, 但基本无滞后
        S.delta = S.delta === null ? raw : S.delta + (raw - S.delta) * 0.35;
      }
    } else {
      S.delta = null;
    }
  }

  // ─────────────── 启动自检动画 (指针扫过满量程) ───────────────
  // 真车点火后仪表会自检: 指针从零扫到满量程, 稍作停留, 再回到零。
  // 时机: 连接成功、引导层消失的那一刻, 否则表盘还看不见。
  const BOOT = {
    active: false,
    played: false,        // 只播一次, 重连不重复
    t: 0,
    DUR: 1800,            // 全程毫秒
    UP: 0.42,             // 上升段占比
    HOLD: 0.12,           // 满量程停留占比
  };

  function startBoot() {
    if (BOOT.played) return;
    BOOT.played = true;
    BOOT.active = true;
    BOOT.t = 0;
  }

  /** 界面切换完成后的指针自检(可重复播放, 不受 played 限制) */
  function startSelfCheck() {
    BOOT.active = true;
    BOOT.t = 0;
  }

  /**
   * 横屏三圆表布局 —— 赛车仪表与电脑状态共用同一套几何,
   * 这样切换时表盘底板可以保持不动, 只有内部内容换掉。
   */
  function gaugeLayout() {
    const W = S.W, H = S.H;
    const padX = W * 0.016;
    const g = H * 0.014;                    // 统一间距
    const topH = H * 0.055;                 // 顶部状态栏
    const botH = H * 0.21;                  // 底部面板高度(矮条)
    const bodyH = H - topH - botH;
    const cy = topH + bodyH * 0.5;

    if (S.portrait) {
      // 竖屏: 三表横向一字排开, 统一大小
      const R = Math.min((W - padX * 2 - g * 2) / 6, bodyH * 0.3);
      const step = (W - padX * 2) / 3;
      return {
        W, H, padX, g, topH, botH, bodyH, cy, midR: R, sideR: R,
        lx: padX + step * 0.5, midX: padX + step * 1.5, rx: padX + step * 2.5,
        portrait: true,
      };
    }

    // 三圆表: 宽度与高度双向约束, 取较小者
    const avail = W - padX * 2 - g * 2;
    const u = avail / (2 * 1.1 + 2 * 0.8 * 2);
    let midR = u * 1.1;
    let sideR = u * 0.8;
    const maxR = bodyH / 2.12;              // 含顶部换挡灯的余量
    if (midR > maxR) {
      const k = maxR / midR;
      midR *= k; sideR *= k;
    }
    const midX = W * 0.5;
    return {
      W, H, padX, g, topH, botH, bodyH, cy, midR, sideR, midX,
      lx: midX - midR - g - sideR,
      rx: midX + midR + g + sideR,
      portrait: false,
    };
  }

  /** 自检进度(0..1): 0→1 缓入缓出, 停留, 再 1→0 */
  function bootCurve() {
    const p = BOOT.t / BOOT.DUR;
    if (p <= 0) return 0;
    if (p >= 1) return 0;
    const ease = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
    if (p < BOOT.UP) return ease(p / BOOT.UP);
    if (p < BOOT.UP + BOOT.HOLD) return 1;
    return 1 - ease((p - BOOT.UP - BOOT.HOLD) / (1 - BOOT.UP - BOOT.HOLD));
  }

  /** 每帧推进自检; 返回当前进度, 未激活时返回 null */
  function bootStep(dt) {
    if (!BOOT.active) return null;
    BOOT.t += dt * 1000;
    if (BOOT.t >= BOOT.DUR) {
      BOOT.active = false;
      return null;
    }
    return bootCurve();
  }

  // ─────────────── 档位滚轮 ───────────────
  // 换挡时新旧档位横向滚动切换: 升档新档位从右滑入, 降档从左滑入。
  //
  // 实测: 游戏在换挡瞬间会发出异常档位值(gearRaw=11 → 显示"10"), 持续约 360ms。
  // 正常换挡只会是相邻档位, 所以用"跳档幅度"决定确认时长:
  //   相邻档位(±1) → 60ms 即确认, 换挡跟手;
  //   跨档跳变(>1) → 需稳定 500ms, 过滤换挡瞬间的异常值。
  const GEAR = {
    cur: 'N',            // 当前显示的档位
    prev: 'N',           // 上一档(动画用)
    cand: 'N',           // 候选档位
    candT: 0,            // 候选值已持续的时间(秒)
    CONFIRM: 0.06,       // 相邻档位的确认时长
    CONFIRM_JUMP: 0.5,   // 跨档跳变的确认时长
    dir: 1,              // 1=新档位从右来, -1=从左来
    t: 1,                // 动画进度 0..1
    DUR: 0.26,           // 秒
  };
  const gearRank = (g) => (g === 'R' ? -1 : (g === 'N' ? 0 : (parseInt(g, 10) || 0)));

  function updateGear(dt) {
    const g = S.gear;
    if (g !== GEAR.cand) {
      GEAR.cand = g;
      GEAR.candT = 0;
    } else {
      GEAR.candT += dt;
    }
    if (GEAR.cand !== GEAR.cur) {
      const jump = Math.abs(gearRank(GEAR.cand) - gearRank(GEAR.cur));
      const need = jump > 1 ? GEAR.CONFIRM_JUMP : GEAR.CONFIRM;
      if (GEAR.candT >= need) {
        GEAR.prev = GEAR.cur;
        GEAR.cur = GEAR.cand;
        GEAR.dir = gearRank(GEAR.cur) >= gearRank(GEAR.prev) ? 1 : -1;
        GEAR.t = 0;
      }
    }
    if (GEAR.t < 1) GEAR.t = Math.min(1, GEAR.t + dt / GEAR.DUR);
  }

  /**
   * 滚轮式档位
   * 任何时刻只显示一个档位, 避免新旧字符同时可见造成的重影:
   *   前半段 旧档位淡出并轻微滑出 → 后半段 新档位淡入并滑入到位
   */
  function drawGear(cx, cy, fs, color) {
    const p = 1 - Math.pow(1 - GEAR.t, 2);           // easeOutQuad
    const slot = fs * 0.55;                          // 滑动幅度(不用整槽宽, 避免大幅横移)
    const font = fn(fs);
    if (p >= 1) {
      txtNum(GEAR.cur, cx, cy, font, color, 'center');
      return;
    }
    if (p < 0.5) {
      // 旧档位淡出
      const k = p / 0.5;
      ctx.globalAlpha = 1 - k;
      txtNum(GEAR.prev, cx - slot * k * GEAR.dir, cy, font, color, 'center');
      ctx.globalAlpha = 1;
    } else {
      // 新档位淡入
      const k = (p - 0.5) / 0.5;
      ctx.globalAlpha = k;
      txtNum(GEAR.cur, cx + slot * (1 - k) * GEAR.dir, cy, font, color, 'center');
      ctx.globalAlpha = 1;
    }
  }

  // ─────────────── 赛后圈速分析图 ───────────────
  // 比赛结束(退出赛道)时网关推送 raceEnd, 这里弹出覆盖层绘制曲线:
  // 每圈一条"速度-时间"曲线, 最快圈红色加粗, 其余淡色。
  function showRaceReport(sum) {
    const laps = (sum && sum.laps) || [];
    if (!laps.length) return;
    let ov = document.getElementById('raceOv');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'raceOv';
      ov.style.cssText = 'position:fixed;inset:0;z-index:50;background:#0c0c0c;' +
        'display:flex;flex-direction:column;padding:22px 26px;box-sizing:border-box;';
      ov.innerHTML =
        '<div style="display:flex;align-items:baseline;justify-content:space-between;margin-bottom:10px">' +
          '<div><div id="roTitle" style="font:600 26px var(--font);letter-spacing:.04em">比赛圈速分析</div>' +
          '<div id="roSub" style="color:#9a9a98;font-size:15px;margin-top:2px"></div></div>' +
          '<button id="roClose" style="background:none;border:1px solid #3a3a3a;color:#c8c8c6;' +
          'border-radius:8px;padding:7px 16px;font:500 15px var(--font)">关闭</button>' +
        '</div>' +
        '<canvas id="roCv" style="flex:1;min-height:0;width:100%"></canvas>' +
        '<div id="roList" style="margin-top:16px;display:flex;flex-wrap:wrap;gap:6px 18px;font-size:14px;color:#b4b4b2"></div>';
      document.body.appendChild(ov);
      document.getElementById('roClose').onclick = () => { ov.remove(); };
    }
    const best = laps[sum.bestIndex] || laps[0];
    document.getElementById('roSub').textContent =
      `共 ${laps.length} 圈 · 最快圈 ${fmtLapT(best.time)}（第 ${best.n} 圈）`;
    document.getElementById('roList').innerHTML = laps.map((l) =>
      `<span style="color:${l.best ? '#d5001c' : '#8a8a88'}">第${l.n}圈 ${fmtLapT(l.time)}</span>`
    ).join('');
    drawRaceChart(document.getElementById('roCv'), laps);
  }

  function fmtLapT(t) {
    return fmtLap(t);
  }

  function drawRaceChart(cv, laps) {
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth, h = cv.clientHeight;
    if (!(w > 0 && h > 0)) return;
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
    const c = cv.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);

    const PL = 46, PR = 12, PT = 12, PB = 30;
    const pw = w - PL - PR, ph = h - PT - PB;
    if (pw <= 10 || ph <= 10) return;

    // 横轴: 本圈已行驶里程(米), 各圈在同一坐标系对齐
    let tMax = 0, vMax = 0;
    for (const l of laps) {
      const last = l.trace[l.trace.length - 1];
      if (last && last[0] > tMax) tMax = last[0];
      for (const p of l.trace) if (p[1] > vMax) vMax = p[1];
    }
    if (!(tMax > 0)) tMax = 1;
    vMax = Math.max(40, Math.ceil(vMax / 20) * 20);
    const X = (t) => PL + t / tMax * pw;
    const Y = (v) => PT + ph - v / vMax * ph;

    // 网格 + 坐标轴刻度
    c.strokeStyle = '#262626';
    c.lineWidth = 1;
    c.fillStyle = '#9a9a98';
    const vStep = Math.max(20, Math.round(vMax / 5 / 20) * 20);
    c.font = '500 12px ' + FONT;
    for (let v = 0; v <= vMax; v += vStep) {
      const y = Math.round(Y(v)) + 0.5;
      c.beginPath(); c.moveTo(PL, y); c.lineTo(w - PR, y); c.stroke();
      c.textAlign = 'right'; c.textBaseline = 'middle';
      c.fillText(String(v), PL - 7, y);
    }
    const tStep = Math.max(200, Math.round(tMax / 7 / 200) * 200);
    for (let t = 0; t <= tMax; t += tStep) {
      const x = Math.round(X(t)) + 0.5;
      c.beginPath(); c.moveTo(x, PT); c.lineTo(x, h - PB); c.stroke();
      c.textAlign = 'center'; c.textBaseline = 'top';
      c.fillText(t + 'm', x, h - PB + 7);
    }
    c.textAlign = 'left'; c.textBaseline = 'top';
    c.fillText('km/h', 4, 0);

    // 非最快圈: 淡色细线
    c.lineJoin = 'round';
    for (const l of laps) {
      if (l.best) continue;
      c.beginPath();
      l.trace.forEach((p, i) => (i ? c.lineTo(X(p[0]), Y(p[1])) : c.moveTo(X(p[0]), Y(p[1]))));
      c.strokeStyle = 'rgba(244,244,242,.24)';
      c.lineWidth = 1.4;
      c.stroke();
    }
    // 最快圈: 红色粗线
    const b = laps.find((l) => l.best);
    if (b && b.trace.length) {
      c.beginPath();
      b.trace.forEach((p, i) => (i ? c.lineTo(X(p[0]), Y(p[1])) : c.moveTo(X(p[0]), Y(p[1]))));
      c.strokeStyle = K.red;
      c.lineWidth = 2.6;
      c.stroke();
    }
  }

  // ─────────────── 指针物理(弹簧阻尼) ───────────────
  // 机械指针有质量: 不会瞬时跟随目标, 而是平滑加速、轻微过冲后稳定。
  // 原来指针是"目标值直接画上去", 转速一变立刻跳到位, 既不真实也看不清。
  // 参数: 两个表各取一套 —— 转速表要跟手(换挡时转速骤降), 时速表惯性可以更明显。
  //   转速 ω≈22.8 rad/s ζ≈0.88: 约 0.12s 到位, 几乎不过冲
  //   时速 ω≈17.0 rad/s ζ≈0.72: 约 0.18s 到位, 3% 轻微过冲
  const NEEDLE = {
    tach: { p: 0, v: 0, init: false, k: 520, c: 40 },
    spd: { p: 0, v: 0, init: false, k: 290, c: 24.5 },
    // 电脑状态三表: 占用率变化比车速慢, 阻尼略大
    gpu: { p: 0, v: 0, init: false, k: 260, c: 24 },
    cpu: { p: 0, v: 0, init: false, k: 320, c: 26 },
    mem: { p: 0, v: 0, init: false, k: 180, c: 20 },
  };
  let frameDt = 0.016;

  /** 二阶弹簧阻尼积分(细分步长保证稳定), 返回当前进度 */
  function springTo(st, target, dt) {
    if (!st.init) { st.p = target; st.v = 0; st.init = true; return st.p; }
    const n = Math.max(1, Math.ceil(dt / 0.006));
    const h = dt / n;
    for (let i = 0; i < n; i++) {
      const a = st.k * (target - st.p) - st.c * st.v;
      st.v += a * h;
      st.p += st.v * h;
    }
    if (st.p < -0.015) { st.p = -0.015; st.v = 0; }   // 撞到零位
    if (st.p > 1.015) { st.p = 1.015; st.v = 0; }     // 撞到满刻度
    return st.p;
  }

  // ─────────────── 电脑状态(三表盘) ───────────────
  // 未连接游戏时展示网关采集的电脑硬件状态:
  //   GPU / CPU / 内存 各一个指针表盘, 温度功耗网速放底部面板。
  // CPU 温度与功耗需要 LibreHardwareMonitor(网关侧采集), 没装时显示 "--"。
  //
  // 判定"是否显示赛车仪表"只看数据新不新鲜, 不看 IsRaceOn:
  // 游戏在菜单/加载时 on=0, 若按 on 判定会在仪表与电脑状态间反复横跳。
  // 注意: 不检查 S.boot —— 自检期间 S.boot 不为 null, 若参与判定会导致切换状态抖动
  const gameOn = () => !!(S.d && !S.idle && Date.now() - S.lastMsgAt < 1500);

  // 历史趋势(任务管理器风格曲线): 每秒一个采样, 保留最近 60 个
  const HIST = { gpu: [], cpu: [], mem: [] };
  const HIST_N = 60;
  function pushHist(s) {
    if (!s) return;
    const put = (k, v) => {
      const a = HIST[k];
      a.push(v === null || v === undefined ? 0 : clamp(v, 0, 100));
      if (a.length > HIST_N) a.shift();
    };
    put('gpu', s.gpuLoad);
    put('cpu', s.cpu);
    put('mem', s.mem);
  }

  /** 任务管理器风格的单条白色趋势线 */
  function drawSpark(cx, cy, w, h, arr) {
    if (!arr || arr.length < 2) return;
    const n = arr.length;
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = cx - w / 2 + (i / (HIST_N - 1)) * w;
      const y = cy + h / 2 - (arr[i] / 100) * h;
      if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
    }
    ctx.strokeStyle = K.ink;
    ctx.lineWidth = Math.max(1.3, h * 0.05);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();
  }

  function fmtRate(kbs) {
    if (kbs === null || kbs === undefined) return '--';
    if (kbs >= 1024) return (kbs / 1024).toFixed(1) + ' MB/s';
    return Math.round(kbs) + ' KB/s';
  }

  /**
   * 单个指针表盘: 0~100% 量程
   *   指针走弹簧阻尼(平滑转动) + 扫过部分红色渐变弧
   *   中央大数字显示实际值, 下部空白区画历史趋势线
   */
  function drawGauge(cx, cy, R, name, val, sub, st, hist, skipFace) {
    if (!skipFace) dialFace(cx, cy, R);
    const a0 = -128, a1 = 128;
    const has = val !== null && val !== undefined;
    const tAim = has ? clamp(val, 0, 100) / 100 : 0;
    const t = clamp(springTo(st, tAim, frameDt), 0, 1);

    // 指针扫过的部分: 红色渐变弧(与游戏仪表同效果)
    sweepRed(cx, cy, R * BAND_C, R * BAND_W, a0, lerp(a0, a1, t));

    // 0~100: 每 10 一小格, 每 20 一大格带数字
    dialTicks(cx, cy, R, a0, a1, 10, 2, K.ink, K.ink3,
      (i) => String(i * 10), R * SCALE_LABEL_R, fn(R * SCALE_FONT_R));
    dialInnerArc(cx, cy, R, a0, a1);

    const col = !has ? K.ink3 : (val >= 85 ? K.red : (val >= 60 ? K.amber : K.ink));
    // 针身统一白色(警示色由中央数字体现), 尖端琥珀 —— 与游戏仪表同一套配色
    needle(cx, cy, R, lerp(a0, a1, t), K.ink, undefined, 0.62);

    txt(name, cx, cy - R * 0.45, f(600, R * 0.125), K.ink2, 'center', 'middle');
    txtNum(has ? Math.round(val) + '%' : '--', cx, cy - R * 0.19, fn(R * 0.3), col, 'center');
    // 下部指针盲区: 历史趋势线
    drawSpark(cx, cy + R * 0.3, R * 0.74, R * 0.26, hist);
    if (sub) txtNum(sub, cx, cy + R * 0.57, fn(R * 0.13), K.ink2, 'center');
  }

  /** 底部小面板: 标题 + 主值 + 副值 */
  function drawSysCard(x, y, w, h, label, main, sub) {
    panel(x, y, w, h);
    const padX = w * 0.06;
    txt(label, x + padX, y + h * 0.2, f(600, h * 0.15), K.ink2, 'left', 'middle');
    ctx.fillStyle = K.hair;
    ctx.fillRect(x + padX, y + h * 0.33, w - padX * 2, Math.max(1, h * 0.012));
    let mfs = h * 0.3;
    const mw = numWidth(main, fn(mfs));
    const maxW = w - padX * 2;
    if (mw > maxW && mw > 0) mfs *= maxW / mw;
    txtNum(main, x + padX, y + (sub ? h * 0.55 : h * 0.66), fn(mfs), K.ink, 'left');
    if (sub) {
      let sfs = h * 0.19;
      const sw = numWidth(sub, fn(sfs));
      if (sw > maxW && sw > 0) sfs *= maxW / sw;
      txtNum(sub, x + padX, y + h * 0.82, fn(sfs), K.ink2, 'left');
    }
  }

  /**
   * 横屏电脑状态三表。skipFace=true 时不画表盘底板(过渡动画里底板由不变层统一画)。
   */
  function drawSysDials(skipFace) {
    const s = S.sys || {};
    const L = gaugeLayout();
    const W = L.W, H = L.H, padX = L.padX, g = L.g, botH = L.botH;

    const cpuT = s.cpuTemp != null ? s.cpuTemp.toFixed(0) + '°C' : null;
    const gpuT = s.gpuTemp != null ? s.gpuTemp + '°C' : null;
    const memSub = s.memTotal ? (s.memUsed / 1073741824).toFixed(1) + ' / ' + (s.memTotal / 1073741824).toFixed(1) + ' GB' : null;
    // GPU 表下方显示显存(与内存同格式); CPU 表下方显示主频
    const gpuSub = s.vramTotal ? (s.vramUsed / 1024).toFixed(1) + ' / ' + (s.vramTotal / 1024).toFixed(1) + ' GB' : gpuT;
    const cpuSub = s.cpuFreq ? (s.cpuFreq / 1000).toFixed(2) + ' GHz' : cpuT;
    drawGauge(L.lx, L.cy, L.sideR, 'GPU', s.gpuLoad, gpuSub, NEEDLE.gpu, HIST.gpu, skipFace);
    drawGauge(L.midX, L.cy, L.midR, 'CPU', s.cpu, cpuSub, NEEDLE.cpu, HIST.cpu, skipFace);
    drawGauge(L.rx, L.cy, L.sideR, '内存', s.mem, memSub, NEEDLE.mem, HIST.mem, skipFace);

    // 底部四面板: 温度 / 功耗 / 网络
    const py = H - botH + g * 0.5;
    const ph = botH - g;
    const pw = (W - padX * 2 - g * 3) / 4;
    const cards = [
      { label: 'CPU 温度', main: cpuT || '--', sub: '封装温度' },
      { label: 'GPU 温度', main: gpuT || '--', sub: s.gpuName ? s.gpuName.replace(/^NVIDIA\s+/, '') : '显卡核心' },
      { label: '功耗', main: s.cpuPow != null ? 'CPU ' + s.cpuPow.toFixed(0) + ' W' : 'CPU --',
        sub: s.gpuPow != null ? 'GPU ' + s.gpuPow.toFixed(0) + ' W' : 'GPU --' },
      { label: '网络', main: '↓ ' + fmtRate(s.netDown), sub: '↑ ' + fmtRate(s.netUp) },
    ];
    cards.forEach((c, i) => drawSysCard(padX + (pw + g) * i, py, pw, ph, c.label, c.main, c.sub));

    if (!S.sys) {
      txt('等待电脑端数据…', W / 2, L.cy, f(500, H * 0.04), K.ink3, 'center', 'middle');
    }
  }

  // ───────────────────────── 尺寸 ─────────────────────────
  function resize() {
    const w = window.innerWidth, h = window.innerHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    S.W = w; S.H = h; S.dpr = dpr;
    S.portrait = h > w * 1.05;
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  window.addEventListener('resize', resize);
  window.addEventListener('orientationchange', () => setTimeout(resize, 120));

  // ───────────────────────── 绘制基元 ─────────────────────────
  /** 从 font 字符串里取出像素字号 */
  function fontPx(font) {
    const m = /(\d+(?:\.\d+)?)px/.exec(font);
    return m ? +m[1] : 12;
  }

  /**
   * 文字绘制
   * 注意: 旧版 Android WebView (如 v83) 在硬件加速下, textBaseline='middle' 会在字形中部
   * 产生一道横向撕裂伪影。因此统一改用 alphabetic 基线 + 按字号手动下移约 0.35em。
   */
  /**
   * 等宽数字绘制: 每个数字按 '0' 的宽度占位, 读数变化时总宽度不变, 不会左右跳动。
   * 比例字体里 '1' 明显比 '0' 窄, 直接居中绘制会让数字持续抖动。
   * 非数字字符(小数点 / 正负号 / 单位)仍用自然宽度, 避免间距过松。
   */
  function txtNum(str, x, y, font, color, align) {
    ctx.font = font;
    ctx.fillStyle = color;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'center';
    const dw = ctx.measureText('0').width;
    const dy = y + fontPx(font) * 0.355;
    const chars = Array.from(String(str));
    const ws = chars.map((ch) => (ch >= '0' && ch <= '9' ? dw : ctx.measureText(ch).width));
    let total = 0;
    for (const w of ws) total += w;
    let cx = align === 'right' ? x - total : (align === 'left' ? x : x - total / 2);
    for (let i = 0; i < chars.length; i++) {
      ctx.fillText(chars[i], cx + ws[i] / 2, dy);
      cx += ws[i];
    }
  }

  /** 测量等宽数字串的总宽度(用于自适应字号) */
  function numWidth(str, font) {
    ctx.font = font;
    const dw = ctx.measureText('0').width;
    let total = 0;
    for (const ch of Array.from(String(str))) {
      total += ch >= '0' && ch <= '9' ? dw : ctx.measureText(ch).width;
    }
    return total;
  }

  function txt(s, x, y, font, color, align, base) {
    ctx.font = font;
    ctx.fillStyle = color;
    ctx.textAlign = align || 'center';
    if (!base || base === 'middle') {
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(s, x, y + fontPx(font) * 0.355);
    } else {
      ctx.textBaseline = base;
      ctx.fillText(s, x, y);
    }
  }

  /** 极坐标: 0° 指向正上方, 顺时针 */
  function pol(cx, cy, r, deg) {
    const a = (deg - 90) * D2R;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  }

  function arc(cx, cy, r, a0, a1, color, lw) {
    ctx.beginPath();
    ctx.arc(cx, cy, r, (a0 - 90) * D2R, (a1 - 90) * D2R);
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.stroke();
  }

  /**
   * 渐变弧: 从起点(暗)到终点(亮)的红色过渡
   * 用于"指针扫过的部分"。
   * 注意: 不用 createConicGradient —— Chrome 99+ 才支持, 旧版 WebView(v83) 会失效,
   * 因此把弧切成若干小段逐段上色。
   * @param a0   弧的起始角(各表不同)
   * @param aCur 指针当前角
   */
  /**
   * 指针扫过的红色渐变弧
   * 用锥形渐变(createConicGradient)一次画完 —— 早期版本把弧拆成几十小段拼接,
   * 相邻段重叠处透明度叠加会留下一条条细密的径向纹理, 像多出来一圈小刻度。
   */
  function sweepRed(cx, cy, r, lw, a0, aCur) {
    if (aCur - a0 < 0.6) return;
    const start = (a0 - 90) * D2R;
    const end = (aCur - 90) * D2R;
    const span = (aCur - a0) / 360;        // 渐变区间占整圈的比例
    let stroke;
    if (typeof ctx.createConicGradient === 'function') {
      const g = ctx.createConicGradient(start, cx, cy);
      g.addColorStop(0, 'rgba(213,0,28,0.18)');       // 起点: 暗红
      g.addColorStop(Math.min(1, Math.max(0.001, span)), 'rgba(213,0,28,1)');   // 指针处: 亮红
      g.addColorStop(1, 'rgba(213,0,28,1)');
      stroke = g;
    } else {
      stroke = 'rgba(213,0,28,0.9)';                   // 老内核兜底: 纯色(如小米8 的 WebView 83)
    }
    ctx.beginPath();
    ctx.arc(cx, cy, r, start, end);
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lw;
    ctx.lineCap = 'butt';
    ctx.stroke();
  }

  /**
   * 圆形表盘外框: 保时捷风格的金属圈 + 内凹暗面
   */
  function dialFace(cx, cy, R) {
    // 外圈粗环(参考保时捷仪表: 外框明显加粗)
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, TAU);
    ctx.strokeStyle = '#4a4a47';
    ctx.lineWidth = Math.max(3, R * 0.042);
    ctx.stroke();

    // 表盘暗面
    const g = ctx.createRadialGradient(cx, cy, R * 0.15, cx, cy, R);
    g.addColorStop(0, '#0b0b0b');
    g.addColorStop(0.82, '#050505');
    g.addColorStop(1, '#000000');
    ctx.beginPath();
    ctx.arc(cx, cy, R * 0.985, 0, TAU);
    ctx.fillStyle = g;
    ctx.fill();
  }

  /**
   * 内侧弧线: 从起始刻度扫到满刻度, 底部(指针盲区)不闭合
   * 与刻度环呼应, 形成"双层环"的仪表观感
   */
  function dialInnerArc(cx, cy, R, a0, a1) {
    ctx.beginPath();
    // 0.615R: 落在中心大数字外侧、刻度数字(0.73R)内侧的偏内位置
    ctx.arc(cx, cy, R * 0.615, (a0 - 90) * D2R, (a1 - 90) * D2R);
    ctx.strokeStyle = 'rgba(244,244,242,0.26)';
    ctx.lineWidth = Math.max(1.2, R * 0.008);
    ctx.stroke();
  }

  /**
   * 刻度环
   * @param ticks 总刻度数
   * @param majorEvery 主刻度间隔
   * @param labels 主刻度标签函数
   */
  /**
   * @param redDeg 红弧扫到的角度; 小于等于该角度的小刻度不画
   *               (红底上密密麻麻的小刻度很脏, 只保留主刻度)
   */
  function dialTicks(cx, cy, R, a0, a1, ticks, majorEvery, colorMajor, colorMinor, labelFn, labelR, labelFont, redDeg) {
    for (let i = 0; i <= ticks; i++) {
      const t = i / ticks;
      const deg = lerp(a0, a1, t);
      const major = i % majorEvery === 0;
      // 红弧覆盖区内跳过小刻度
      if (!major && redDeg !== undefined && deg <= redDeg) continue;
      const rOut = R * 0.955;
      const rIn = R * (major ? 0.865 : 0.905);
      const [x1, y1] = pol(cx, cy, rOut, deg);
      const [x2, y2] = pol(cx, cy, rIn, deg);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.strokeStyle = major ? colorMajor : colorMinor;
      ctx.lineWidth = major ? Math.max(1.2, R * 0.016) : Math.max(1, R * 0.008);
      ctx.stroke();
      if (major && labelFn) {
        const [lx, ly] = pol(cx, cy, labelR || R * 0.75, deg);
        txt(labelFn(i), lx, ly, labelFont || f(500, R * 0.13), colorMajor, 'center', 'middle');
      }
    }
  }

  // 渐变扫过弧与指针红色段径向完全对齐: 两者都是 0.655R ~ 0.955R。
  // 内缘 0.655R 略深于量程标签下缘(0.6675R), 确保标签整个落在红底上;
  // 外缘 0.955R 与指针尖端齐平。
  const BAND_W = 0.30;
  const BAND_C = 0.805;
  // 指针尖端红色段长度 = 弧带宽度(严格相等)
  const RED_TIP = 0.30;
  // 指针尖端半径比例
  const NEEDLE_TIP = 0.955;
  // 量程刻度数字: 统一字体与字号
  const SCALE_FONT_R = 0.125;
  const SCALE_LABEL_R = 0.73;

  /**
   * 指针: 上细下粗的锥形针, 尖端红色段
   * 根部宽、尖端窄, 尖端与根部都带圆角收尾
   * @param inner   指针起始半径比例(留出中心读数区, 避免压住数字)
   * @param redLen  尖端红色段长度(px)
   */
  function needle(cx, cy, R, deg, color, width, inner, redLen) {
    const w = width || Math.max(2.5, R * 0.036);   // 加粗: 转动时更容易看清
    const tip = R * NEEDLE_TIP;
    const from = R * (inner === undefined ? 0.14 : inner);
    const red = redLen === undefined ? R * RED_TIP : redLen;
    const baseW = w * 1.9;              // 根部宽
    const tipW = w * 0.55;              // 尖端窄

    // 沿指针方向的单位向量 d 与其法向 n (deg: 0=正上方, 顺时针为正)
    const a = deg * D2R;
    const dx = Math.sin(a), dy = -Math.cos(a);
    const nx = Math.cos(a), ny = Math.sin(a);
    const [bx, by] = pol(cx, cy, from, deg);
    const [tx, ty] = pol(cx, cy, tip, deg);

    // 某一半径处的宽度(线性收窄)
    const wAt = (r) => baseW + (tipW - baseW) * ((r - from) / (tip - from));

    // 针身: 根部 → 红色段起点
    const rRed = tip - red;
    const [mx, my] = pol(cx, cy, rRed, deg);
    const wRed = wAt(rRed);

    // 整根指针(针身+尖端)的轮廓, 供投影与本体复用
    const outline = () => {
      ctx.beginPath();
      ctx.moveTo(bx + nx * baseW / 2, by + ny * baseW / 2);
      ctx.lineTo(mx + nx * wRed / 2, my + ny * wRed / 2);
      ctx.lineTo(tx + nx * tipW / 2, ty + ny * tipW / 2);
      ctx.lineTo(tx - nx * tipW / 2, ty - ny * tipW / 2);
      ctx.lineTo(mx - nx * wRed / 2, my - ny * wRed / 2);
      ctx.lineTo(bx - nx * baseW / 2, by - ny * baseW / 2);
      ctx.closePath();
    };

    // ① 悬浮投影: 整根指针向下偏移的半透明副本(硬边)。
    //    只用 shadowBlur 在红色弧面上几乎看不出, 硬投影才明确"指针悬在上方"。
    ctx.save();
    ctx.translate(R * 0.014, R * 0.034);
    ctx.fillStyle = 'rgba(0,0,0,0.5)';
    outline(); ctx.fill();
    ctx.beginPath(); ctx.arc(bx, by, baseW / 2, 0, TAU); ctx.fill();
    ctx.beginPath(); ctx.arc(tx, ty, tipW / 2, 0, TAU); ctx.fill();
    ctx.restore();

    // ② 指针本体: 再叠一层轻微虚化阴影, 让投影边缘不生硬
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.55)';
    ctx.shadowBlur = Math.max(2, R * 0.03);
    ctx.shadowOffsetY = R * 0.008;

    ctx.beginPath();
    ctx.moveTo(bx + nx * baseW / 2, by + ny * baseW / 2);
    ctx.lineTo(mx + nx * wRed / 2, my + ny * wRed / 2);
    ctx.lineTo(mx - nx * wRed / 2, my - ny * wRed / 2);
    ctx.lineTo(bx - nx * baseW / 2, by - ny * baseW / 2);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    ctx.beginPath(); ctx.arc(bx, by, baseW / 2, 0, TAU); ctx.fill();

    // 尖端段: 比表底红弧更深一档的红, 压在红弧上仍能分辨
    ctx.beginPath();
    ctx.moveTo(mx + nx * wRed / 2, my + ny * wRed / 2);
    ctx.lineTo(tx + nx * tipW / 2, ty + ny * tipW / 2);
    ctx.lineTo(tx - nx * tipW / 2, ty - ny * tipW / 2);
    ctx.lineTo(mx - nx * wRed / 2, my - ny * wRed / 2);
    ctx.closePath();
    ctx.fillStyle = K.needleTip;
    ctx.fill();
    ctx.beginPath(); ctx.arc(tx, ty, tipW / 2, 0, TAU); ctx.fill();
    ctx.restore();

    // ③ 尖端白色细描边(画在阴影之外, 不然描边会糊成灰影):
    //    保证深红尖端在红弧上、黑底上都清晰
    ctx.beginPath();
    ctx.moveTo(mx + nx * wRed / 2, my + ny * wRed / 2);
    ctx.lineTo(tx + nx * tipW / 2, ty + ny * tipW / 2);
    ctx.lineTo(tx - nx * tipW / 2, ty - ny * tipW / 2);
    ctx.lineTo(mx - nx * wRed / 2, my - ny * wRed / 2);
    ctx.closePath();
    ctx.strokeStyle = 'rgba(244,244,242,0.62)';
    ctx.lineWidth = Math.max(0.9, R * 0.0065);
    ctx.lineJoin = 'round';
    ctx.stroke();
  }

  /**
   * 表盘内的紧凑数据项: 标签 + 数值 成组居中
   * 用于表盘底部指针盲区, 替代独立的底部信息条
   * @param valColor 数值颜色(默认主色)
   * 标签用中文窄体, 数值用数字粗体
   */
  function dialKV(cx, y, label, value, fs, valColor) {
    const lf = f(500, fs * 0.92);
    const vf = fn(fs * 1.06);
    ctx.font = lf;
    const lw = ctx.measureText(label).width;
    const vw = numWidth(value, vf);
    const gap = fs * 0.42;
    const total = lw + gap + vw;
    const x0 = cx - total / 2;
    txt(label, x0, y, lf, K.ink3, 'left', 'middle');
    txtNum(value, x0 + lw + gap, y, vf, valColor || K.ink, 'left');
  }

  /** 线性进度条 */
  /**
   * 圆角矩形路径
   * 不用 ctx.roundRect —— Chrome 99+ 才支持, 旧版 WebView(v83) 没有
   */
  function rr(x, y, w, h, r) {
    const rad = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  /** 进度条: 圆角轨道 + 圆角填充 */
  function bar(x, y, w, h, frac, color, trackColor) {
    const rad = h / 2;
    rr(x, y, w, h, rad);
    ctx.fillStyle = trackColor || K.hair;
    ctx.fill();
    const fw = w * clamp(frac, 0, 1);
    if (fw > 0) {
      // 填充宽度小于高度时退化为胶囊, 避免圆角被压扁
      rr(x, y, Math.max(fw, h), h, rad);
      ctx.fillStyle = color;
      ctx.fill();
    }
  }

  // ───────────────────────── 各表盘 ─────────────────────────

  /** 中央转速表 */
  /** 中央转速表: 时速 + 档位 + 圈速数据 */
  function drawTach(cx, cy, R, skipFace) {
    if (!skipFace) dialFace(cx, cy, R);
    const rpmMax = S.rpmMax > 1000 ? S.rpmMax : 8000;
    const a0 = -128, a1 = 128;
    // 刻度: 每 500 转一小格, 每 1000 转一大格
    const maxK = Math.ceil(rpmMax / 1000);
    const redFrom = Math.round(maxK * 0.9 * 2) / 2;   // 红线起点(x1000)

    // 红线区弧带: 保持原来的细弧
    const rBand = R * 0.955;
    const tRed = redFrom / maxK;
    arc(cx, cy, rBand - R * 0.02, lerp(a0, a1, tRed), a1, K.red, R * 0.036);

    // 进度: 启动自检期间用自检值, 否则用真实转速
    const tAim = S.boot !== null ? S.boot : clamp(S.rpm / (maxK * 1000), 0, 1);
    const tCur = clamp(springTo(NEEDLE.tach, tAim, frameDt), 0, 1);

    // 指针扫过的部分: 渐变红色弧(起点暗 → 当前亮), 宽度与指针红色段一致
    sweepRed(cx, cy, R * BAND_C, R * BAND_W, a0, lerp(a0, a1, tCur));

    const ticks = maxK * 2;
    dialTicks(cx, cy, R, a0, a1, ticks, 2,
      K.ink, K.ink3,
      (i) => String(i / 2),
      R * SCALE_LABEL_R, fn(R * SCALE_FONT_R));

    // 单位
    txt('×1000 r/min', cx, cy - R * 0.47, f(500, R * 0.07), K.ink3, 'center', 'middle');

    // 中央大数字: 档位 — 与转速互换角色(档位才是驾驶中最该一眼看到的)
    drawGear(cx, cy - R * 0.2, R * 0.44, S.gear === 'N' || S.gear === 'R' ? K.amber : K.ink);

    // 转速(小, 下方)
    const rpmVal = S.boot !== null ? S.boot * maxK * 1000 : S.rpm;
    const rpmStr = String(Math.round(rpmVal));
    let rpmFs = R * 0.17;
    const rpmW = numWidth(rpmStr, fn(rpmFs));
    const rpmMaxW = R * 0.42;
    if (rpmW > rpmMaxW && rpmW > 0) rpmFs *= rpmMaxW / rpmW;
    // 达到红线转速 → 数字变红
    const rpmRed = S.boot === null && S.rpm >= redFrom * 1000;
    txtNum(rpmStr, cx, cy + R * 0.22, fn(rpmFs), rpmRed ? K.red : K.ink, 'center');
    txt('r/min', cx, cy + R * 0.34, f(500, R * 0.07), K.ink2, 'center', 'middle');

    // 圈速数据: 放在底部指针盲区内
    // 刻度标签 0 / maxK 位于 y≈+0.45R、x≈±0.58R, 数据行需下移并收窄以避开
    if (S.d) {
      const halfW = R * 0.25;
      const rowY = cy + R * 0.53;
      dialKV(cx - halfW, rowY, '圈数', String(S.d.lap || 0), R * 0.08);
      dialKV(cx + halfW, rowY, '名次', String(S.d.pos || 0), R * 0.08);
      const rowY2 = cy + R * 0.69;
      dialKV(cx - halfW, rowY2, '本圈', fmtLap(S.d.curLap), R * 0.07);
      dialKV(cx + halfW, rowY2, '最快', fmtLap(S.d.bestLap), R * 0.07);
    }

    // 换挡提示灯 (顶部)
    const shiftAt = rpmMax * 0.93;
    const lit = clamp((S.rpm - rpmMax * 0.82) / (shiftAt - rpmMax * 0.82), 0, 1);
    if (lit > 0) {
      const n = 9;
      for (let i = 0; i < n; i++) {
        const on = lit * n > i;
        if (!on) continue;
        const deg = lerp(-36, 36, i / (n - 1));
        const [x, y] = pol(cx, cy, R * 1.045, deg);
        const hot = i >= n - 2;
        ctx.beginPath();
        ctx.arc(x, y, R * 0.022, 0, TAU);
        ctx.fillStyle = hot ? K.red : (i >= n - 4 ? K.amber : K.green);
        ctx.fill();
      }
    }

    // 指针从读数区外缘起针, 不压住中央数字
    dialInnerArc(cx, cy, R, a0, a1);   // 画在红弧之上、指针之下
    needle(cx, cy, R, lerp(a0, a1, tCur), K.ink, undefined, 0.62);
  }

  /** 左侧: 时速表 (+ delta / 功率 / 燃油) */
  function drawSpeedo(cx, cy, R, skipFace) {
    if (!skipFace) dialFace(cx, cy, R);
    const a0 = -132, a1 = 132;
    const maxV = S.unit === 'mph' ? 240 : 360;
    const major = S.unit === 'mph' ? 20 : 40;
    const ticks = maxV / (major / 2);

    // 进度: 启动自检期间用自检值, 否则用真实车速
    const tAim = S.boot !== null ? S.boot : clamp(cvtSpeed(S.v) / maxV, 0, 1);
    const tCur = clamp(springTo(NEEDLE.spd, tAim, frameDt), 0, 1);

    // 指针扫过的部分: 渐变红色弧, 与转速表同一套
    sweepRed(cx, cy, R * BAND_C, R * BAND_W, a0, lerp(a0, a1, tCur));

    dialTicks(cx, cy, R, a0, a1, ticks, 2,
      K.ink, K.ink3,
      (i) => String((i / 2) * major),
      R * SCALE_LABEL_R, fn(R * SCALE_FONT_R));

    // 中心读数 — 自适应字号
    const vStr = String(Math.round(S.boot !== null ? S.boot * maxV : cvtSpeed(S.v)));
    let vfs = R * 0.36;
    const vw = numWidth(vStr, fn(vfs));
    const vMax = R * 0.84;
    if (vw > vMax && vw > 0) vfs *= vMax / vw;
    // 超过 200 km/h → 数字变红。S.v 已是 km/h(网关已乘 3.6), 阈值按真实 km/h 判断
    const vRed = S.boot === null && S.v >= 200;
    txtNum(vStr, cx, cy - R * 0.1, fn(vfs), vRed ? K.red : K.ink, 'center');
    txt(unitSpeed(), cx, cy + R * 0.14, f(500, R * 0.1), K.ink2, 'center', 'middle');

    // 底部: delta (醒目) / 功率 / 燃油
    if (S.d) {
      // delta: 负数(更快)为绿, 正数(更慢)为红
      const dv = S.delta;
      if (dv === null || !Number.isFinite(dv)) {
        txtNum('Δ --.---', cx, cy + R * 0.33, f(600, R * 0.115), K.ink3, 'center');
      } else {
        const sign = dv > 0 ? '+' : (dv < 0 ? '−' : '');
        const col = dv > 0.0005 ? K.red : (dv < -0.0005 ? K.green : K.ink2);
        txtNum('Δ ' + sign + Math.abs(dv).toFixed(3), cx, cy + R * 0.33, f(600, R * 0.115), col, 'center');
      }
      dialKV(cx, cy + R * 0.55, '功率', Math.round(S.kw) + ' kW', R * 0.09);
      dialKV(cx, cy + R * 0.72, '燃油', Math.round(S.fuel) + '%', R * 0.09);
    }

    dialInnerArc(cx, cy, R, a0, a1);   // 画在红弧之上、指针之下
    needle(cx, cy, R, lerp(a0, a1, tCur), K.ink, undefined, 0.56);
  }

  /** G 值表运行时状态: 尾迹与峰值保持 */
  const GT = {
    trail: [],           // 最近的 G 矢量采样 [lat, lon]
    peak: 0,             // 峰值 G
    peakLat: 0, peakLon: 0,
    hold: 0,             // 峰值保持剩余帧数
    TRAIL_N: 48,
    HOLD_FRAMES: 150,    // 峰值保持约 2.5 秒后再回落
    DECAY: 0.35,         // 回落速率 (G/秒)
  };

  /** G 表更新: 记录尾迹与峰值 (每帧调用) */
  function updateG(dt) {
    // 启动自检期间不记录, 否则尾迹和峰值会被自检扫过的假数据污染
    if (S.boot !== null) return;
    const mag = Math.hypot(S.gLat, S.gLon);
    if (mag >= GT.peak) {
      GT.peak = mag; GT.peakLat = S.gLat; GT.peakLon = S.gLon;
      GT.hold = GT.HOLD_FRAMES;
    } else if (GT.hold > 0) {
      GT.hold--;
    } else {
      GT.peak = Math.max(mag, GT.peak - dt * GT.DECAY);
    }
    GT.trail.push([S.gLat, S.gLon]);
    if (GT.trail.length > GT.TRAIL_N) GT.trail.shift();
  }

  /** 小三角: 尖端朝 deg 方向 */
  function gTri(x, y, deg, size, color) {
    const [ax, ay] = pol(x, y, size, deg);
    const [bx, by] = pol(x, y, size, deg + 140);
    const [cx2, cy2] = pol(x, y, size, deg - 140);
    ctx.beginPath();
    ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.lineTo(cx2, cy2);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
  }

  /**
   * 右侧: G 值表
   * 同心圆刻度 + 十字轴 + 方向标记 + 轨迹尾迹 + 峰值保持
   * 指针从中心指向合加速度矢量方向, 长度表示大小
   */
  function drawGmeter(cx, cy, R, skipFace) {
    if (!skipFace) dialFace(cx, cy, R);
    const GMAX = 2.0;                  // 满量程 2.0 G
    const rMax = R * 0.58;             // 满量程对应的绘图半径(四周留出读数位)
    const toXY = (lat, lon) => [cx + lat / GMAX * rMax, cy - lon / GMAX * rMax];

    // 同心圆刻度 0.5 / 1.0 / 1.5 / 2.0
    for (let g = 0.5; g <= GMAX + 0.001; g += 0.5) {
      const rr = rMax * (g / GMAX);
      const major = Math.abs(g % 1) < 0.001;
      ctx.beginPath();
      ctx.arc(cx, cy, rr, 0, TAU);
      ctx.strokeStyle = major ? K.ink3 : K.ink4;
      ctx.lineWidth = Math.max(1, R * (major ? 0.014 : 0.009));
      ctx.stroke();
      if (major) {
        const [lx, ly] = pol(cx, cy, rr, 45);
        txt(String(g.toFixed(1)), lx, ly, f(500, R * 0.068), K.ink3, 'center', 'middle');
      }
    }

    // 十字轴
    ctx.strokeStyle = K.ink4;
    ctx.lineWidth = Math.max(1, R * 0.008);
    ctx.beginPath();
    ctx.moveTo(cx - rMax, cy); ctx.lineTo(cx + rMax, cy);
    ctx.moveTo(cx, cy - rMax); ctx.lineTo(cx, cy + rMax);
    ctx.stroke();

    // 方向标记: 前/后/左/右
    const tOff = rMax + R * 0.065;
    const tSize = R * 0.028;
    gTri(cx, cy - tOff, 0, tSize, K.ink3);        // 前(上)
    gTri(cx, cy + tOff, 180, tSize, K.ink3);      // 后(下)
    gTri(cx - tOff, cy, 270, tSize, K.ink3);      // 左
    gTri(cx + tOff, cy, 90, tSize, K.ink3);       // 右

    // 轨迹尾迹: 越新越亮, 体现 G 值的连续变化
    const T = GT.trail;
    if (T.length > 1) {      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (let i = 1; i < T.length; i++) {
        const k = i / T.length;
        const [x0, y0] = toXY(T[i - 1][0], T[i - 1][1]);
        const [x1, y1] = toXY(T[i][0], T[i][1]);
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        ctx.strokeStyle = 'rgba(244,244,242,' + (k * 0.42).toFixed(3) + ')';
        ctx.lineWidth = Math.max(1.2, R * 0.018 * (0.4 + 0.6 * k));
        ctx.stroke();
      }
    }

    // 峰值标记: 红色空心圈, 标出本场最大 G 出现的位置
    if (GT.peak > 0.08) {
      const pk = Math.min(GT.peak, GMAX);
      const pdeg = Math.atan2(GT.peakLat, GT.peakLon) * 180 / Math.PI;
      const [px, py] = pol(cx, cy, pk / GMAX * rMax, pdeg);
      ctx.beginPath();
      ctx.arc(px, py, Math.max(3, R * 0.024), 0, TAU);
      ctx.strokeStyle = K.red;
      ctx.lineWidth = Math.max(1.2, R * 0.012);
      ctx.stroke();
    }

    // G 矢量指针
    // 启动自检时沿 45° 方向扫到满量程再回零
    const bootK = S.boot !== null ? S.boot : null;
    const lat = bootK !== null ? bootK * 1.42 : clamp(S.gLat, -GMAX, GMAX);
    const lon = bootK !== null ? bootK * 1.42 : clamp(S.gLon, -GMAX, GMAX);
    const mag = Math.min(Math.hypot(lat, lon), GMAX);
    const gt = mag / GMAX;
    if (gt > 0.008) {
      // deg: 0=正上方(加速方向), 顺时针为正 → 右转/右横向
      const deg = Math.atan2(lat, lon) * 180 / Math.PI;
      const len = rMax * gt * 0.94;
      // 锥形指针: 根部(圆心)粗 → 末端细
      const a = deg * D2R;
      const nx = Math.cos(a), ny = Math.sin(a);
      const baseW = Math.max(4, R * 0.052), tipW = Math.max(2, R * 0.02);
      const [tx, ty] = pol(cx, cy, len, deg);
      ctx.beginPath();
      ctx.moveTo(cx + nx * baseW / 2, cy + ny * baseW / 2);
      ctx.lineTo(tx + nx * tipW / 2, ty + ny * tipW / 2);
      ctx.lineTo(tx - nx * tipW / 2, ty - ny * tipW / 2);
      ctx.lineTo(cx - nx * baseW / 2, cy - ny * baseW / 2);
      ctx.closePath();
      ctx.fillStyle = K.ink;
      ctx.fill();
      // 末端球头(强调方向), 接近极限时转红
      ctx.beginPath();
      ctx.arc(tx, ty, Math.max(3.5, R * 0.028), 0, TAU);
      ctx.fillStyle = gt > 0.85 ? K.red : K.ink;
      ctx.fill();
    } else {
      // 静止: 中心留一个小圆点标示原点
      ctx.beginPath();
      ctx.arc(cx, cy, Math.max(2.5, R * 0.016), 0, TAU);
      ctx.fillStyle = K.ink3;
      ctx.fill();
    }

    // 合成 G 读数: 顶部居中
    const gStr = mag.toFixed(2);
    const gFont = fn(R * 0.22);
    const gw = numWidth(gStr, gFont);
    const uFont = f(500, R * 0.085);
    ctx.font = uFont;
    const uw = ctx.measureText('G').width;
    const blockW = gw + R * 0.03 + uw;
    const gx0 = cx - blockW / 2;
    txtNum(gStr, gx0 + gw / 2, cy - R * 0.8, gFont, K.ink, 'center');
    txt('G', gx0 + gw + R * 0.03, cy - R * 0.765, uFont, K.ink3, 'left', 'middle');

    // 峰值: 左上角两行(标签 + 数值), 右对齐, 不与大数字抢位
    const pkCol = GT.peak > 1.6 ? K.red : K.ink2;
    txt('峰值', cx - R * 0.42, cy - R * 0.72, f(500, R * 0.07), K.ink3, 'right', 'middle');
    txtNum(GT.peak.toFixed(2), cx - R * 0.42, cy - R * 0.6, fn(R * 0.095), pkCol, 'right');

    // 底部两项: 纵向 | 横向
    const by = cy + R * 0.76;
    const fs = R * 0.08;
    dialKV(cx - R * 0.3, by, '纵', (lon >= 0 ? '+' : '−') + Math.abs(lon).toFixed(2), fs);
    dialKV(cx + R * 0.3, by, '横', (lat >= 0 ? '+' : '−') + Math.abs(lat).toFixed(2), fs);
  }


  /**
   * 卡片: 大圆角矩形 + 细描边, 与圆形表盘同一套线条语言
   */
  /**
   * 底部数据区底板: 赛车仪表/遥测屏风格
   * 不用圆角卡片 —— 圆角+描边是手机 App 的语言, 真实赛车仪表只有细线分隔。
   * 这里只画顶部一条细线, 区域之间由调用方画竖直细分隔线。
   */
  function panel(x, y, w, h) {
    ctx.fillStyle = K.hair;
    ctx.fillRect(x, y, w, Math.max(1, h * 0.012));
  }

  /** 区域标题: 小图标 + 标题 + 单位(不再画标题下分隔线, 层次靠留白区分) */
  function panelHead(x, y, w, h, icon, label, unit) {
    const s = h * 0.5;
    const cy = y + h * 0.46;
    Icons.draw(ctx, icon, x + h * 0.5, cy, s, K.ink3, 1.5);
    txt(label, x + h * 1.05, cy, f(600, h * 0.54), K.ink2, 'left', 'middle');
    if (unit) txt(unit, x + w, cy, f(500, h * 0.48), K.ink3, 'right', 'middle');
  }

  /**
   * 车辆俯视图四角布局 (与游戏原版一致)
   * 车身居中竖放, 四个轮胎块按实际位置排布, 读数在四角
   * @param values 四轮数值(已换算)
   * @param fmt    格式化函数
   * @param colorFn 着色函数(接收索引)
   * @param label   每个角上的小标签(可选, 如"%")
   */
  function carTopView(x, y, w, h, values, fmt, colorFn, suffix) {
    const cx = x + w * 0.5, cy = y + h * 0.5;
    // 车身: 竖放, 宽度受限
    const bw = Math.min(w * 0.3, h * 0.42);
    const bh = Math.min(h * 0.84, w * 0.46);
    const cr = bw * 0.26;

    // 车身轮廓
    rr(cx - bw / 2, cy - bh / 2, bw, bh, cr);
    ctx.fillStyle = '#101010';
    ctx.fill();
    ctx.strokeStyle = K.ink3;              // 轮廓需清晰可见
    ctx.lineWidth = Math.max(1.5, h * 0.016);
    ctx.stroke();

    // 前后风挡示意线, 让俯视图有方向感
    ctx.strokeStyle = K.ink4;
    ctx.lineWidth = Math.max(1, h * 0.01);
    ctx.beginPath();
    ctx.moveTo(cx - bw / 2 + cr * 0.6, cy - bh * 0.22);
    ctx.lineTo(cx + bw / 2 - cr * 0.6, cy - bh * 0.22);
    ctx.moveTo(cx - bw / 2 + cr * 0.5, cy + bh * 0.26);
    ctx.lineTo(cx + bw / 2 - cr * 0.5, cy + bh * 0.26);
    ctx.stroke();

    // 四轮: 贴车身两侧, 圆角块
    const tw = Math.max(4, w * 0.032), th = Math.max(10, bh * 0.24);
    const wheelX = bw / 2 + tw * 0.55;
    const frontY = cy - bh * 0.29;
    const rearY = cy + bh * 0.29;
    const wheels = [
      [cx - wheelX, frontY], [cx + wheelX, frontY],
      [cx - wheelX, rearY], [cx + wheelX, rearY],
    ];
    for (let i = 0; i < 4; i++) {
      const [px, py] = wheels[i];
      rr(px - tw / 2, py - th / 2, tw, th, tw * 0.28);
      ctx.fillStyle = colorFn(i);
      ctx.fill();
    }

    // 四角读数: 与轮胎同一水平线、紧贴轮胎外侧, 靠对齐建立关联
    const fs = Math.min(h * 0.24, w * 0.15);
    const textOff = wheelX + tw * 0.5 + w * 0.05;
    const maxW = Math.max(10, (w / 2 - textOff) * 0.9);
    const rows = [frontY, frontY, rearY, rearY];
    for (let i = 0; i < 4; i++) {
      const left = i % 2 === 0;
      const s = fmt(values[i]) + (suffix || '');
      let fsz = fs;
      const mw = numWidth(s, fn(fsz));
      if (mw > maxW && mw > 0) fsz *= maxW / mw;
      txtNum(s, left ? cx - textOff : cx + textOff, rows[i], fn(fsz), colorFn(i), left ? 'right' : 'left');
    }

    // 车头方向标记(小三角), 帮助辨认前后
    const triR = Math.max(4, bh * 0.07);
    ctx.beginPath();
    ctx.moveTo(cx, cy - bh / 2 - triR * 1.6);
    ctx.lineTo(cx - triR * 0.8, cy - bh / 2 - triR * 2.8);
    ctx.lineTo(cx + triR * 0.8, cy - bh / 2 - triR * 2.8);
    ctx.closePath();
    ctx.fillStyle = K.ink3;
    ctx.fill();
  }

  /** 胎温面板 (俯视图, 与游戏原版一致) */
  function drawTireTempPanel(x, y, w, h) {
    panel(x, y, w, h);
    const hh = h * 0.22;
    panelHead(x + w * 0.05, y + h * 0.05, w * 0.9, hh, 'thermo', '胎温', unitTemp());
    const idle = S.d && S.d.on === 0 && S.d.src !== 'demo';
    const vals = S.tt.map(cvtTemp);
    carTopView(x + w * 0.02, y + h * 0.28, w * 0.96, h * 0.68, vals,
      (v) => (idle ? '--' : String(Math.round(v))),
      (i) => {
        if (idle) return K.ink3;
        const c = S.tt[i];
        return c < 60 ? '#7f97b8' : (c > 115 ? K.red : (c > 100 ? K.amber : K.ink));
      });
  }

  /** 胎耗面板 (俯视图) */
  function drawTireWearPanel(x, y, w, h) {
    panel(x, y, w, h);
    const hh = h * 0.22;
    panelHead(x + w * 0.05, y + h * 0.05, w * 0.9, hh, 'tire', '胎耗', '%');
    const idle = S.d && S.d.on === 0 && S.d.src !== 'demo';
    const noData = !S.d || !S.d.tw;
    const vals = [0, 1, 2, 3].map((i) => (S.tw[i] || 0) * 100);
    carTopView(x + w * 0.02, y + h * 0.28, w * 0.96, h * 0.68, vals,
      (v) => (idle || noData ? '--' : String(Math.round(v))),
      (i) => {
        if (idle || noData) return K.ink3;
        const p = vals[i];
        return p > 70 ? K.red : (p > 40 ? K.amber : K.ink);
      });
  }

  /** 踏板面板: 标题栏 + 油门/刹车各一行 (图标 + 标签 + 数值 + 进度条) */
  function drawPedalPanel(x, y, w, h) {
    panel(x, y, w, h);
    const hh = h * 0.26;
    panelHead(x + w * 0.05, y + h * 0.06, w * 0.9, hh, 'pedal', '踏板', '%');

    const rows = [
      { icon: 'pedal', label: '油门', val: S.thr, color: K.ink },
      { icon: 'brake', label: '刹车', val: S.brk, color: K.red },
    ];
    const padX = w * 0.06;
    const bodyY = y + h * 0.38;
    const rowH = (h * 0.56) / 2;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const top = bodyY + rowH * i;
      const ty = top + rowH * 0.3;
      const isz = Math.min(rowH * 0.44, h * 0.15);
      Icons.draw(ctx, r.icon, x + padX + isz * 0.5, ty, isz, K.ink2, 1.5);
      const labelX = x + padX + isz + w * 0.03;
      const valRight = x + w - padX;
      const valStr = String(Math.round(r.val));
      const labelFs = Math.min(rowH * 0.38, h * 0.15);
      let vfs = Math.min(rowH * 0.52, h * 0.2);
      const vw = numWidth(valStr, fn(vfs));
      const maxValW = valRight - labelX - w * 0.14;
      if (vw > maxValW && vw > 0) vfs *= maxValW / vw;
      txt(r.label, labelX, ty, f(500, labelFs), K.ink2, 'left', 'middle');
      txtNum(valStr, valRight, ty, fn(vfs), K.ink, 'right');
      const bh = Math.max(4, rowH * 0.17);
      bar(x + padX, top + rowH * 0.66, w - padX * 2, bh, r.val / 100, r.color, K.hair);
    }
  }

  /** 转向面板: 标题栏 + 方向盘图标随转向旋转 + 角度读数 */
  function drawSteerPanel(x, y, w, h) {
    panel(x, y, w, h);
    const hh = h * 0.26;
    panelHead(x + w * 0.05, y + h * 0.06, w * 0.9, hh, 'wheel', '转向', '');

    const padX = w * 0.06;
    const bodyY = y + h * 0.36;
    const bodyH = h * 0.58;
    const isz = Math.min(bodyH * 0.86, w * 0.22);
    const cy = bodyY + bodyH * 0.5;

    // 读数区: 字号按实际文本自适应, 三位数也不会溢出面板
    let fs = Math.min(bodyH * 0.62, w * 0.19);
    const s = Math.abs(Math.round(S.d ? S.d.sa : 0)) + '°';
    const mw = numWidth(s, fn(fs));
    const gapW = w * 0.05;
    const availW = w - padX * 2 - isz - gapW;
    if (mw > availW && mw > 0) fs *= availW / mw;

    // 按三位数预留宽度做整体居中, 位数变化时图标不会左右跳动
    const refW = numWidth('000°', fn(fs));
    const totalW = isz + gapW + Math.max(refW, mw);
    const startX = x + Math.max(padX, (w - totalW) / 2);
    const cx = startX + isz * 0.5;
    Icons.draw(ctx, 'wheel', cx, cy, isz, K.ink2, 1.5, S.st / 100 * 1.5);
    txtNum(s, startX + isz + gapW, cy, fn(fs), K.ink, 'left');
  }

    /** 顶部状态: 连接方式 + 频率 */
  function drawStatus(x, y, w, h) {
    const live = S.connected && S.d && Date.now() - S.lastMsgAt < 1500;
    // IsRaceOn=0 表示游戏停在菜单/未进入赛道, 此时包仍在发但数值全是 0
    const inMenu = live && S.d.on === 0 && S.d.src !== 'demo';
    const icon = S.mode === 'usb' ? 'usb' : 'wifi';
    const col = !S.connected ? K.ink3 : (live ? (inMenu ? K.amber : K.green) : K.amber);
    Icons.draw(ctx, icon, x + h * 0.5, y + h * 0.5, h * 0.56, col, 1.6);
    const label = !S.connected ? '未连接'
      : (!live ? '等待数据'
        : (inMenu ? '已连接 · 等待进入赛道'
          : (S.d.src === 'demo' ? '演示数据' : '实时')));
    txt(label, x + h * 1.0, y + h * 0.5, f(500, h * 0.48), col, 'left', 'middle');
    if (S.hz > 0) {
      txt(S.hz + ' Hz', x + w, y + h * 0.5, f(500, h * 0.44), K.ink3, 'right', 'middle');
    }
  }

  // ───────────────────────── 主渲染 ─────────────────────────
  let lastT = performance.now();

  function frame(now) {
    const dt = Math.min(0.1, (now - lastT) / 1000);
    lastT = now;
    frameDt = dt;

    // 启动自检: 指针扫过满量程再回零
    S.boot = S.previewMode ? null : bootStep(dt);   // 预览模式用于截图展示, 不播指针自检
    updateGear(dt);                 // 档位滚轮动画

    // 平滑
    if (S.d) {
      const d = S.d;
      S.v = ease(S.v, d.v, 16, dt);
      S.rpm = ease(S.rpm, d.rpm, 18, dt);
      S.kw = ease(S.kw, d.kw, 12, dt);
      S.kwPeak = Math.max(S.kwPeak || 400, d.kw);
      S.thr = ease(S.thr, d.thr, 22, dt);
      S.brk = ease(S.brk, d.brk, 26, dt);
      S.st = ease(S.st, d.st, 16, dt);
      S.rpmMax = d.rpmMax;
      S.gear = d.gear;
      S.fuel = d.fuel;
      S.boost = d.boost;
      for (let i = 0; i < 4; i++) {
        S.tt[i] = ease(S.tt[i], d.tt[i], 5, dt);
        S.tw[i] = ease(S.tw[i], d.tw ? d.tw[i] : 0, 5, dt);
      }
      // G 值: 平滑稍快, 让指针跟手但不抖
      S.gLat = ease(S.gLat, d.gLat || 0, 14, dt);
      S.gLon = ease(S.gLon, d.gLon || 0, 14, dt);
      updateG(dt);                   // 记录 G 尾迹与峰值
      // delta 用原始数据计算(不做平滑, 避免读数漂移)
      if (!S.previewMode) updateDelta(d);
    }

    ctx.fillStyle = K.bg;
    ctx.fillRect(0, 0, S.W, S.H);

    // ── 赛车仪表 ⇄ 电脑状态 切换动画 ──
    //   相同元素(表盘底板、底部分隔线)保持不动;
    //   旧内容下沉并隐去, 新内容从下方浮上来; 切换完成后指针做一次自检。
    //   两个方向逻辑一致, 只是"旧/新"互换。
    const target = gameOn() ? 1 : 0;                 // 1 = 赛车仪表, 0 = 电脑状态
    if (target !== S.transTarget) {                  // 目标变了 → 重新走一遍, 并复位自检标记
      S.transTarget = target;
      S.transChecked = false;
    }
    S.mix = S.mix === undefined ? target : ease(S.mix, target, 7, dt);
    if (Math.abs(S.mix - target) < 0.004) S.mix = target;
    // k: 本次切换的进度 0→1 (与方向无关)
    const k = target === 1 ? S.mix : 1 - S.mix;
    if (k >= 0.999 && !S.transChecked) {
      S.transChecked = true;
      startSelfCheck();                              // 过渡完成 → 指针扫一圈
    }

    const drawDash = (sf) => { if (S.portrait) drawPortrait(); else drawLandscape(sf); };
    const drawSys = (sf) => {
      if (S.portrait) { drawSysDials(sf); return; }
      drawSysDials(sf);
      drawStatus(S.W * 0.045, S.H * 0.012, S.W * 0.91, S.H * 0.038 * 0.72);
    };
    // 一层内容: 沿 Z 轴沉入/浮出屏幕 —— 用绕屏幕中心的缩放模拟纵深
    //   z = 0 在表面(原尺寸), z = 1 沉到深处(缩小 + 透明)
    const DEPTH = 0.16;                              // 满深度时缩到 84%
    const layer = (z, alpha, fn) => {
      if (alpha <= 0.004 || z >= 0.999) return;
      const sc = 1 - DEPTH * z;
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(S.W / 2, S.H / 2);
      ctx.scale(sc, sc);
      ctx.translate(-S.W / 2, -S.H / 2);
      fn(true);                                      // true = 不画表盘底板(底板已由不变层画)
      ctx.restore();
    };

    if (k >= 0.999) {
      // 已完成: 只画新内容(含底板)
      if (target === 1) drawDash(false); else drawSys(false);
    } else {
      // 过渡中: 底板只画一次(不变层), 旧内容向屏幕深处沉下去, 新内容从深处浮上来
      if (!S.portrait) {
        const L = gaugeLayout();
        dialFace(L.lx, L.cy, L.sideR);
        dialFace(L.midX, L.cy, L.midR);
        dialFace(L.rx, L.cy, L.sideR);
      }
      const oldFn = target === 1 ? drawSys : drawDash;
      const newFn = target === 1 ? drawDash : drawSys;
      layer(k, 1 - k, oldFn);                        // 旧: Z 轴下沉(缩小) + 淡出
      layer(1 - k, k, newFn);                        // 新: 从深处上浮(放大) + 淡入
    }

    requestAnimationFrame(frame);
  }

  /**
   * 横屏: 三圆表为主体(占满宽度), 四个小面板压到底部一行
   * 布局优先级: 表盘尽量大 -> 面板固定矮条
   */
  /**
   * 横屏赛车仪表。skipFace=true 时不画表盘底板(过渡动画里底板由不变层统一画)。
   */
  function drawLandscape(skipFace) {
    const L = gaugeLayout();
    const W = L.W, H = L.H, padX = L.padX, g = L.g, topH = L.topH, botH = L.botH;

    drawTach(L.midX, L.cy, L.midR, skipFace);
    drawSpeedo(L.lx, L.cy, L.sideR, skipFace);
    drawGmeter(L.rx, L.cy, L.sideR, skipFace);

    // 底部一行四面板
    const py = H - botH + g * 0.5;
    const ph = botH - g;
    const pw = (W - padX * 2 - g * 3) / 4;
    drawTireWearPanel(padX, py, pw, ph);
    drawTireTempPanel(padX + (pw + g), py, pw, ph);
    drawPedalPanel(padX + (pw + g) * 2, py, pw, ph);
    drawSteerPanel(padX + (pw + g) * 3, py, pw, ph);
    // 区域之间的竖直细分隔线(赛车仪表用细线分区, 不用卡片边框)
    ctx.fillStyle = K.hair;
    for (let i = 1; i < 4; i++) {
      ctx.fillRect(padX + (pw + g) * i - g / 2, py + ph * 0.1,
        Math.max(1, W * 0.0007), ph * 0.8);
    }

    drawStatus(padX, H * 0.012, W - padX * 2, topH * 0.72);
  }

  /** 竖屏: 转速表在上, 时速/G值并排, 四面板 2x2 在底部 */
  function drawPortrait() {
    const W = S.W, H = S.H;
    const padX = W * 0.045;
    const g = H * 0.008;
    const topH = H * 0.038;

    // 面板区固定占底部 2 行
    const panelH = H * 0.125;
    const panelAreaH = panelH * 2 + g;
    const bodyH = H - topH - panelAreaH - g;

    // 侧表并排: 4*sideR + g = 可用宽度 (两表直径 + 中间间距)
    const sideR = Math.min((W - padX * 2 - g) / 4, W * 0.27);
    const tachR = Math.min(W * 0.44, sideR * 1.9);
    // 三表总高(含顶部换挡灯余量), 在 bodyH 内垂直居中, 避免底部留大片空白
    const totalH = tachR * 2.12 + g + sideR * 2;
    const bodyY = topH + Math.max(0, (bodyH - totalH) / 2);

    const tachCy = bodyY + tachR * 1.06;
    const sideCy = tachCy + tachR * 1.06 + g + sideR;

    drawTach(W * 0.5, tachCy, tachR);
    drawSpeedo(W * 0.5 - sideR - g * 0.5, sideCy, sideR);
    drawGmeter(W * 0.5 + sideR + g * 0.5, sideCy, sideR);

    // 底部 2x2 面板
    const py = H - panelAreaH - g * 0.5;
    const pw = (W - padX * 2 - g) / 2;
    drawTireWearPanel(padX, py, pw, panelH);
    drawTireTempPanel(padX + pw + g, py, pw, panelH);
    drawPedalPanel(padX, py + panelH + g, pw, panelH);
    drawSteerPanel(padX + pw + g, py + panelH + g, pw, panelH);
    // 2x2 区域之间的细线分隔(竖线 + 横线)
    ctx.fillStyle = K.hair;
    ctx.fillRect(padX + pw + g / 2, py + panelH * 0.1,
      Math.max(1, W * 0.0012), panelAreaH - panelH * 0.2);
    ctx.fillRect(padX + pw * 0.06, py + panelH + g / 2,
      pw * 1.88, Math.max(1, H * 0.0012));

    drawStatus(padX, H * 0.01, W - padX * 2, topH * 0.72);
  }

  // ───────────────────────── 连接管理 ─────────────────────────
  const veil = document.getElementById('veil');
  const veilTitle = document.getElementById('veilTitle');
  const veilSub = document.getElementById('veilSub');
  const veilSteps = document.getElementById('veilSteps');

  function setVeil(show, title, sub, steps) {
    if (title) veilTitle.textContent = title;
    if (sub !== undefined) veilSub.textContent = sub;
    if (steps) {
      veilSteps.innerHTML = '';
      steps.forEach((s, i) => {
        const el = document.createElement('div');
        el.className = 'vstep' + (s.state ? ' ' + s.state : '');
        el.innerHTML = '<b>' + String(i + 1).padStart(2, '0') + '</b><span>' + s.html + '</span>';
        veilSteps.appendChild(el);
      });
    }
    veil.classList.toggle('hide', !show);
    veil.setAttribute('aria-hidden', show ? 'false' : 'true');
  }

  // 候选地址: USB 隧道优先, 其次手动, 再次上次成功的, 最后扫描结果
  const USB_HOST = '127.0.0.1';
  const WS_PORT = (window.DASH_WS_PORT || 8765);

  function candidates() {
    const list = [];
    const push = (h, mode) => { if (h && !list.some((c) => c.host === h)) list.push({ host: h, mode }); };
    push(USB_HOST, 'usb');
    if (S.manualHost) push(S.manualHost, 'wifi');
    const found = window.DASH_FOUND || [];
    found.forEach((h) => push(h, 'wifi'));
    return list;
  }

  let candIdx = 0;
  let connecting = false;

  function connect() {
    if (connecting) return;
    const list = candidates();
    if (!list.length) { schedule(1000); return; }
    if (candIdx >= list.length) candIdx = 0;
    const c = list[candIdx];
    connecting = true;
    S.host = c.host;
    S.mode = c.mode;

    let ws;
    try {
      ws = new WebSocket('ws://' + c.host + ':' + WS_PORT + '/ws');
    } catch (e) {
      connecting = false;
      candIdx++;
      schedule(400);
      return;
    }
    S.ws = ws;
    let settled = false;
    const to = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch (e) { /* ignore */ }
    }, 2600);

    ws.onopen = () => {
      if (settled) return;
      settled = true;
      clearTimeout(to);
      connecting = false;
      S.connected = true;
      S.tries = 0;
      setVeil(false);
      startBoot();                    // 表盘显现的同时播放指针自检
      store.set('host', c.mode === 'wifi' ? c.host : '');
    };
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.type === 't') {
        // 只有真实遥测包才算"有数据"; idle/sys 不能刷新 lastMsgAt,
        // 否则游戏闪退后仪表会一直卡在最后一帧并显示"实时"。
        S.lastMsgAt = Date.now();
        S.idle = false;
        S.d = m.d;
        // 比赛恢复(on 回到 1) → 撤销此前因暂停而误弹的报告
        if (m.d.on) {
          const ov = document.getElementById('raceOv');
          if (ov) ov.remove();
        }
        const now = Date.now();
        if (!S.hzT || now - S.hzT > 1000) { S.hzT = now; S.hzN = 0; }
        S.hzN++;
        if (now - S.hzT >= 1000) { S.hz = Math.round(S.hzN * 1000 / (now - S.hzT)); }
      } else if (m.type === 'idle') {
        S.idle = true;               // 游戏停止发包(闪退/退出) → 进入等待态
      } else if (m.type === 'hello') {
        S.lockDeg = m.lockDeg || S.lockDeg;
        S.pRefBar = m.pRefBar || S.pRefBar;
        S.tRefF = m.tRefF || S.tRefF;
      } else if (m.type === 'raceEnd') {
        // 赛后遥测报告只在电脑端生成与查看(reports/ 目录), 手机端不弹窗
      } else if (m.type === 'sys') {
        S.sys = m.s;                // 电脑硬件状态(未连游戏时展示)
        pushHist(m.s);              // 记录历史趋势
      }
    };
    ws.onclose = () => {
      if (S.ws !== ws) return;
      if (!settled) { clearTimeout(to); settled = true; }
      connecting = false;
      S.connected = false;
      S.ws = null;
      S.tries++;
      candIdx++;
      const wait = Math.min(4000, 500 * Math.pow(1.6, Math.min(S.tries, 6)));
      schedule(wait);
      if (S.tries > 2) {
        setVeil(true, '正在连接', '请确认电脑端网关已启动', [
          { html: '电脑运行 <code>node forza-gateway.js</code>', state: 'done' },
          { html: '手机用数据线连电脑, 或与电脑同一 WiFi' },
          { html: '游戏内开启 UDP 遥测, 端口 <code>5300</code>' },
        ]);
      }
    };
    ws.onerror = () => { /* onclose 会接管 */ };
  }

  let retryTimer = null;
  function schedule(ms) {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, ms);
  }

  // 收到原生壳发现的局域网地址
  window.DASH_setFound = function (hosts) {
    window.DASH_FOUND = Array.isArray(hosts) ? hosts : [];
    if (!S.connected) { candIdx = 1; schedule(60); }
  };
  window.DASH_onUsb = function () {
    // 插上数据线: 立刻优先重连 USB 隧道
    if (!S.connected || S.mode !== 'usb') {
      if (S.ws) { try { S.ws.close(); } catch (e) { /* ignore */ } }
      candIdx = 0;
      S.tries = 0;
      schedule(120);
    }
  };

  // ───────────────────────── 设置面板 ─────────────────────────
  const sheet = document.getElementById('sheet');
  const hostIn = document.getElementById('hostIn');
  const lockIn = document.getElementById('lockIn');
  const prefIn = document.getElementById('prefIn');
  const cfgNote = document.getElementById('cfgNote');

  function bindSeg(id, key, storeKey, onChange) {
    const el = document.getElementById(id);
    const sync = () => {
      [...el.children].forEach((b) => b.classList.toggle('on', b.dataset.v === S[key]));
    };
    el.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      S[key] = b.dataset.v;
      store.set(storeKey, S[key]);
      sync();
      if (onChange) onChange();
    });
    sync();
  }
  bindSeg('unitSel', 'unit', 'unit');
  bindSeg('tempSel', 'tempUnit', 'tempU');
  bindSeg('pSel', 'pUnit', 'pU');
  bindSeg('deltaSel', 'deltaMode', 'deltaM');

  hostIn.value = S.manualHost;
  lockIn.value = S.lockDeg;
  prefIn.value = S.pRefBar;
  hostIn.addEventListener('change', () => {
    S.manualHost = hostIn.value.trim().replace(/^ws:\/\//, '').replace(/:\d+.*$/, '');
    store.set('host', S.manualHost);
    candIdx = 0; S.tries = 0;
    if (S.ws) { try { S.ws.close(); } catch (e) { /* ignore */ } }
    schedule(100);
  });
  function pushCfg() {
    const lock = clamp(+lockIn.value || 270, 90, 900);
    const pref = clamp(+prefIn.value || 2.0, 0.8, 4);
    S.lockDeg = lock; S.pRefBar = pref;
    store.set('lock', lock); store.set('pref', pref);
    if (S.ws && S.connected) {
      S.ws.send(JSON.stringify({ type: 'cfg', lockDeg: lock, pRefBar: pref }));
    }
  }
  lockIn.addEventListener('change', pushCfg);
  prefIn.addEventListener('change', pushCfg);

  cfgNote.textContent = '胎压为估算值: 游戏遥测不含胎压, 按定容气体 P/T 守恒由胎温推算, 基准 ' +
    S.pRefBar.toFixed(2) + ' bar。';

  function openSheet() { sheet.hidden = false; }
  function closeSheet() { sheet.hidden = true; }
  document.getElementById('sheetClose').addEventListener('click', closeSheet);

  // 长按 600ms 或双击呼出
  let pressT = null, lastTap = 0;
  cv.addEventListener('pointerdown', () => {
    pressT = setTimeout(openSheet, 600);
  });
  const cancelPress = () => { clearTimeout(pressT); pressT = null; };
  cv.addEventListener('pointerup', cancelPress);
  cv.addEventListener('pointercancel', cancelPress);
  cv.addEventListener('pointermove', cancelPress);
  cv.addEventListener('pointerup', () => {
    const now = Date.now();
    if (now - lastTap < 280) openSheet();
    lastTap = now;
  });

  // ───────────────────────── 启动 ─────────────────────────
  resize();
  // 调试用: URL 带 ?preview 时注入固定数据, 便于无网关环境下检查版式
  const QS = new URLSearchParams(location.search);
  if (QS.has('preview')) {
    S.d = {
      src: 'demo', v: 187, rpm: 6420, rpmMax: 8200, rpmIdle: 950, gear: '5', gearRaw: 6,
      thr: 86, brk: 0, clu: 0, hb: 0, st: 34, sa: 92, kw: 412, ps: 560, nm: 540,
      tt: [92, 96, 101, 104], tw: [0.18, 0.24, 0.61, 0.44],
      fuel: 62, boost: 1.15, dist: 4820, lap: 4, pos: 3, curLap: 83.412, lastLap: 84.9, bestLap: 82.775,
      raceTime: 331.2, gLat: 1.12, gLon: 0.42, gVer: 1.0,
      slip: [0.1, 0.1, 0.2, 0.2], susp: [0.5, 0.5, 0.5, 0.5],
      car: { ord: 2735, cls: 'S2', pi: 892, drive: 'RWD', cyl: 6 }, track: 990,
    };
    S.connected = true; S.mode = 'usb'; S.lastMsgAt = Date.now() + 1e9; S.hz = 60;
    S.v = 187; S.rpm = 6420; S.kw = 412; S.thr = 86; S.brk = 0; S.st = 34; S.gear = '5';
    S.tt = [92, 96, 101, 104]; S.tw = [0.18, 0.24, 0.61, 0.44]; S.fuel = 62;
    S.gLat = 1.12; S.gLon = 0.42; S.delta = -0.842;
    S.previewMode = true;             // 预览不跑真实 delta 计算
    BOOT.played = true;              // 预览不播自检动画, 否则截图停在动画中途
    GEAR.cur = S.gear; GEAR.prev = S.gear; GEAR.cand = S.gear; GEAR.candT = 1; GEAR.t = 1;   // 预览不播档位滚轮
    // 预置 G 尾迹与峰值, 便于截图检查效果
    GT.trail = [];
    for (let i = 0; i < 40; i++) {
      const a = i / 40;
      GT.trail.push([1.12 - 0.75 * a, 0.42 - 0.55 * a * a]);
    }
    GT.peak = 1.62; GT.peakLat = 0.95; GT.peakLon = 1.31; GT.hold = 150;
    S.kwPeak = 600; S.rpmMax = 8200;
    // 预览模式直接移除引导层, 避免过渡动画残影影响截图检查
    veil.remove();
    if (QS.has('sheet')) sheet.hidden = false;
  } else {
    setVeil(true, '正在连接', '正在搜索电脑端网关');
  }
  // 字体就绪后再开始, 避免首帧用回退字体
  const start = () => requestAnimationFrame(frame);
  if (document.fonts && document.fonts.ready) {
    Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 1200))]).then(start, start);
  } else start();
  if (!QS.has('preview')) connect();
})();
