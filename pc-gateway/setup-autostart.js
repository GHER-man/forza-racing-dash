#!/usr/bin/env node
'use strict';
/**
 * 安装 / 卸载 开机自启
 *
 * 原理: 在 HKCU\...\Run 写入一条用户级启动项, 指向 gateway-hidden.vbs
 *       (//B 批量模式, 不弹窗), 开机后网关在后台静默运行。
 *       无需管理员权限, 不修改系统服务。
 *
 * 用法:
 *   node setup-autostart.js          安装
 *   node setup-autostart.js --remove 卸载
 *   node setup-autostart.js --status 查看
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const NAME = 'ForzaDashGateway';
const base = __dirname;
const vbs = path.join(base, 'gateway-hidden.vbs');

const C = { g: '\x1b[32m', y: '\x1b[33m', r: '\x1b[31m', d: '\x1b[90m', x: '\x1b[0m' };

function reg(args) {
  return execFileSync('reg', args, { encoding: 'utf8', windowsHide: true });
}
function regTry(args) {
  try { return { ok: true, out: reg(args) }; }
  catch (e) { return { ok: false, out: String(e.stdout || e.message || '') }; }
}

function query() {
  const r = regTry(['query', RUN_KEY, '/v', NAME]);
  if (!r.ok) return null;
  const m = r.out.match(new RegExp(NAME + '\\s+REG_SZ\\s+(.+)', 'i'));
  return m ? m[1].trim() : null;
}

function install() {
  if (!fs.existsSync(vbs)) {
    console.log(`${C.r}找不到 ${vbs}${C.x}`);
    process.exit(1);
  }
  const cmd = `wscript.exe //B "${vbs}"`;
  const r = regTry(['add', RUN_KEY, '/v', NAME, '/t', 'REG_SZ', '/d', cmd, '/f']);
  if (!r.ok) {
    console.log(`${C.r}写入失败${C.x}\n${r.out}`);
    console.log(`${C.y}可尝试: 右键以管理员身份运行${C.x}`);
    process.exit(1);
  }
  console.log(`${C.g}✓ 已设置开机自启${C.x}`);
  console.log(`  ${C.d}${cmd}${C.x}`);
  console.log(`  ${C.d}下次开机自动在后台运行, 无需手动打开${C.x}`);
}

function remove() {
  const cur = query();
  if (!cur) {
    console.log(`${C.y}未设置开机自启, 无需卸载${C.x}`);
    return;
  }
  const r = regTry(['delete', RUN_KEY, '/v', NAME, '/f']);
  if (r.ok) console.log(`${C.g}✓ 已取消开机自启${C.x}`);
  else { console.log(`${C.r}取消失败${C.x}\n${r.out}`); process.exit(1); }
}

function status() {
  const cur = query();
  if (cur) {
    console.log(`${C.g}开机自启: 已启用${C.x}`);
    console.log(`  ${C.d}${cur}${C.x}`);
  } else {
    console.log(`${C.y}开机自启: 未启用${C.x}`);
  }
}

const arg = process.argv[2];
if (arg === '--remove' || arg === '-r') remove();
else if (arg === '--status' || arg === '-s') status();
else install();
