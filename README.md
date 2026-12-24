# Forza 赛车仪表盘 (forza-racing-dash)

把 Forza 系列游戏的遥测数据实时显示在手机上，附带电脑硬件状态监控和赛后多通道遥测曲线报告。

```
游戏 ──UDP 60Hz──> 电脑网关(Node.js) ──WebSocket──> 手机 App
                                    USB 隧道 / WiFi
```

**支持游戏**（自动识别）：Forza Motorsport (2023)、Forza Horizon 4 / 5、Forza Motorsport 7。

## 界面预览

| 赛车仪表（三圆表） | 电脑状态（未开游戏时） |
|---|---|
| ![赛车仪表盘](docs/screenshots/dashboard.png) | ![电脑状态监控](docs/screenshots/pc-status.png) |

| 赛后报告 · 12 通道曲线堆叠 | 赛后报告 · 两圈对比与悬停读数 |
|---|---|
| ![12 通道遥测报告](docs/screenshots/report-channels.png) | ![两圈对比](docs/screenshots/report-compare.png) |

## 快速开始

不想自己编译的话，直接从 [**Releases**](https://github.com/GHER-man/forza-racing-dash/releases) 下载：
- `赛车仪表盘.apk`：装到安卓手机上
- `赛车仪表盘-分享包.zip`：手机 App + 电脑网关 + 启动脚本打包好的成品

### 1. 电脑端网关

需要 [Node.js](https://nodejs.org/)（LTS 即可）。解压后在 `电脑端` 目录双击 `启动网关.bat`，或命令行执行：

```bash
node forza-gateway.js              # 正常模式
node forza-gateway.js --demo       # 演示模式（不需要游戏）
node forza-gateway.js --auto-demo  # 8 秒无数据自动演示
```

首次运行弹出 Windows 防火墙提示请点「允许访问」。想开机后台自动运行，双击 `安装开机自启.bat`。

### 2. 游戏内设置

**设置 > 游戏玩法与 HUD > UDP 比赛遥测**

| 项目 | 值 |
|---|---|
| 数据输出 | 开启 |
| 数据输出 IP 地址 | `127.0.0.1` |
| 数据输出 IP 端口 | `5300` |
| 数据包格式 | **车辆仪表板 (Car Dash)** |

### 3. 连接方式

- **USB**：手机开 USB 调试插上电脑。网关检测到设备会自动建立 `adb reverse` 隧道并拉起 App（USB 方式需电脑装有 [adb](https://developer.android.com/tools/releases/platform-tools)，建议放入 `PATH`）。
- **WiFi**：手机与电脑连同一 WiFi，App 自动广播发现网关。连不上时按手机轻触屏幕 → 设置 → 手动填电脑 IP。

## 功能一览

- **三圆表**：左时速表、中档位（大数字）+ 转速（小字 + 指针自检动画）、右 G 值表
- **底部数据**：四轮胎耗、胎温、踏板（油门/刹车）、转向
- **电脑状态**：不开游戏时自动显示电脑硬件监控（GPU / CPU / 内存占用，底部温度/功耗/网络）
  - CPU 温度与功耗依赖电脑运行 **LibreHardwareMonitor v0.9.4**（注意：v0.9.5 起移除了 WMI 接口），需以管理员权限运行；未运行则显示 `--`
- **赛后遥测报告**：跑完退出赛道后，电脑端在 `reports/` 生成 HTML 报告（12 通道曲线：速度、转速、档位、油门、刹车、转向、功率、横向/纵向 G、胎温、胎耗、悬挂），支持悬停读数、两圈对比、滚轮缩放

## 仓库结构

```
android/                 安卓 App 工程（Kotlin + 原生 Canvas 绘制仪表盘）
pc-gateway/              电脑端遥测网关（Node.js 单文件，零 npm 依赖）
  forza-gateway.js       网关主程序
  启动网关.bat           带窗口启动
  安装开机自启.bat       开机后台自启
```

## 自己编译 APK

1. 安装 JDK 17、Android SDK 34、Gradle 8.9
2. 生成自己的签名密钥并配置 `keystore.properties`（模板见 `android/keystore.properties.example`）：

```bash
cd android
keytool -genkeypair -v -keystore keystore/forzadash.jks -alias forzadash -keyalg RSA -keysize 2048 -validity 10000
cp keystore.properties.example keystore.properties   # 然后填入密码
```

3. 执行 `gradle assembleRelease --no-daemon`，产物在 `app/build/outputs/apk/release/`。没有 `keystore.properties` 时 release 包不签名（可自行签名），debug 包用默认 debug 签名。

## 常见问题

- **连接不上**：先看网关是否在跑（浏览器访问 `http://127.0.0.1:8765/status`），再看 Windows 防火墙是否放行 TCP 8765 / UDP 8766，手机 WiFi 是否开启并与电脑同网段（避免访客网络 / AP 隔离）。
- **状态栏显示**：绿色 `实时` = 赛道数据正常；琥珀色 `已连接 · 等待进入赛道` = 游戏在菜单；琥珀色 `等待数据` = 遥测链路未通；灰色 `未连接` = 网关没运行或网络不通。

## 字体许可

界面使用 Barlow Condensed 字体，SIL Open Font License 1.1。
