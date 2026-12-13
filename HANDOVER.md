# DepegGuard 交接文档

> 给接手这个项目的人或 AI。读完这一份就能继续干，不需要回头翻对话记录。
>
> **项目根目录**：`C:\Users\yu xiong\WorkBuddy\2026-12-12-22-26-52\depeg-guard`

---

## 一、这是什么

**DepegGuard 是一个跑在 Stellar 上的稳定币脱锚守卫。**

它盯住多个稳定币相对**各自锚定基准**的偏离度，分级告警，把每次判定留痕上链，
并在需要时给出"该往哪逃"的建议。它**只做判断，不替用户动钱**。

### 参赛背景

| 项 | 内容 |
|---|---|
| 黑客松 | Stellar Hacks: Full Orbit（DoraHacks） |
| 链接 | https://dorahacks.io/hackathon/stellar-hacks-full-orbit |
| 提交开放 | 2026-12-14 |
| **截止** | **2026-12-29** |
| 奖池 | $10,000，前十名都有奖（第 1 名 $3,000，第 6–10 名各 $400） |
| 目标 | **以第一名为导向** |
| 评分 | 能跑 30 / 创新 25 / 市场 25 / 代码质量 20 |
| 硬性要求 | 公开代码库 + README + 跑在 testnet 或 mainnet（附合约 ID 或交易哈希）+ 明确运行说明 |

### 为什么选这个题目

Stellar 在 2026 年从 1 个美元稳定币涨到 7 个（USDC、EURC、PYUSD、USDT0、USDe、MGUSD、YLDS）。
**多币种才有多币种风险——"某个稳定币脱锚"是 2026 年才在 Stellar 上出现的问题**，
2025 年做不了，因为当时只有 USDC。这是创新分的主要依据。

---

## 二、当前进度

### 已完成

- [x] 工具链搭建与验证（Rust + wasm32v1-none + stellar-cli）
- [x] 合约本体：判定 + 留痕 + 救援建议，**22 个单元测试全绿，编译零警告**
- [x] 部署到 Stellar 测试网，已初始化并注册 USDC / USDT / DAI
- [x] 链上真实数据验证：三个币的判定结果 + 三笔留痕交易
- [x] 前端仪表盘：纯静态，浏览器直连 RPC，实时数据 + 救援建议面板
- [x] README（英文，面向评委）+ AGENTS.md

### 未完成

- [ ] **GitHub 公开仓库**（提交硬性要求）
- [ ] **DoraHacks 注册与提交**（12/14 开放后）
- [ ] 可选：EURC 汇率接入、演示视频、前端公开部署

---

## 三、链上资产（务必原样保留）

| 项 | 值 |
|---|---|
| **守卫合约 ID** | `CAQ2HMEH3KH2JRUWCJCOHIRBXX5QE6ANGE4EXBJLDI6QARBD7EQVIY23` |
| **预言机（Reflector External CEX & DEX）** | `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63` |
| 预言机规格 | 14 位小数精度 · 基准 USD · 300 秒刷新 |
| **Wasm 哈希** | `c9ed146b7f77ca0558add3dd55bce45fc9acdde2399a88c4094812053afea5d2` |
| 部署/管理账户 | `GDD3OFBH4H74S6RJVRFSG3VOFHLB4CKP22UMQS5RPF7PGJ254XJHSI2A`（CLI 别名 `pg-deployer`） |
| 部署账户密钥存放 | `~/.config/stellar/identity/pg-deployer.toml` |

### 留痕交易哈希（README 里已引用，勿改）

| 币 | 哈希 |
|---|---|
| USDC | `614c1638685609fadde2299d088e354d2406743318464fb185e3d91e2abeebb7` |
| USDT | `cfa4ac72f6275b5f276ea87f07c636eb89d4fd0323b19336d082634806243e31` |
| DAI | `4dfb7da49309a875f77f1104e878c1984b86971a2c0a085aa348a8521130cbc8` |

### 合约接口（12 个导出函数）

`init` `register` `check` `check_all` `check_and_record` `rescue_plan`
`oracle` `max_age` `symbols` `config` `last_check` `check_count`

---

## 四、项目结构

```text
depeg-guard/
├── contracts/depeg-guard/
│   ├── src/lib.rs        # 合约本体：判定、留痕、救援建议
│   ├── src/test.rs       # 22 个测试
│   └── Cargo.toml
├── frontend/
│   ├── app.js            # 浏览器端合约调用
│   ├── index.html
│   ├── style.css
│   ├── server.mjs        # 零依赖静态服务器
│   ├── dist/bundle.js    # 已提交，无需构建即可运行
│   ├── package.json
│   └── node_modules/     # 已安装（esbuild、stellar-sdk）
├── README.md             # 英文，面向评委
├── AGENTS.md             # 面向 AI 的规则说明
├── .gitignore
├── Cargo.toml            # workspace 根
└── guard_id.txt          # 临时文件，已 gitignore
```

---

## 五、环境与工具链

| 组件 | 版本 | 备注 |
|---|---|---|
| Rust | 1.100.1 | **必须用 `stable-x86_64-pc-windows-gnu` 工具链** |
| wasm target | `wasm32v1-none` | |
| stellar-cli | 30.0.1 | 装在 `C:\Users\yu xiong\.local\bin\stellar.exe` |
| Node | v22.23.4 | |
| cargo 镜像 | rsproxy.cn | 配置在 `~/.cargo/config.toml` |

### 三个必须知道的坑（都踩过，别重踩）

**1. `link.exe` 名字撞车**
本机没装 MSVC C++ 组件，而 Git Bash 自带一个同名工具 `C:\Program Files\Git\usr\bin\link.exe`
抢了位置，报 `link: extra operand`。**解法：用 `rustup default stable-x86_64-pc-windows-gnu`**，
该工具链自带链接器（rust-mingw 组件），不依赖微软那套。

**2. 构建脚本等 stdin 会假死**
用管道跑编译命令时，构建脚本继承管道 stdin 后永久阻塞，表现为"所有 rustc 进程 CPU 为 0"。
**解法：命令一律加 `< /dev/null`。**

**3. 内存耗尽（最阴的一个）**
16 GB 机器、20 个逻辑核，cargo 默认开 20 个并行 rustc，可用内存只有 2.5–3.8 GB 时会全部挂起。
**解法：导出 `CARGO_BUILD_JOBS=2`。** 这条已写进 README 和 AGENTS.md。

**其他**：被沙箱挂死的进程杀不掉（Stop-Process 报成功但进程还在），只能重启电脑清。
批量 `rm -rf` 超过 50 个文件会被安全策略拦截，不要依赖删除。

---

## 六、核心设计决策（改动前先读懂）

### 1. 缺失不等于零

预言机没价格时返回 `Unknown` 状态，**绝不当作价格 0**。朴素实现会把它判成"脱锚 100%"，
在借贷协议里会触发错误清算。测试网的 Reflector 对 DAI 确实返回 `null`，这不是假设。

### 2. 锚定基准按币配置

EURC 锚的是欧元不是美元。若统一按 1 美元比，会永远误报 7.7% 脱锚。
每个币的 `StableConfig` 里带自己的 `peg_price`。

### 3. 置信度独立于偏离度

`confidence` 只衡量**数据新鲜度**，不衡量偏离大小。公式：`60 + 40 × (1 - 年龄/上限)`。
刚更新得 100，濒临过期得 60，过期直接给 20。
**"读数可不可信"和"消息好不好"是两件事**，混在一起会误导调用方。

### 4. 过期优先于偏离

数据既过期又脱锚时，报 `Stale` 不报 `Critical`。数据太旧时偏离数字再漂亮也不该采信。

### 5. 救援建议的三个硬条件

一个资产要成为合格避风港，必须同时满足：
- 配置里 `safe_haven = true`
- 此刻自己 `Healthy`
- `confidence >= 80`（对应数据年龄不超过一个预言机刷新周期 300 秒）

**注意阈值不能降回 60**——Healthy 状态的置信度必然 ≥ 60，设 60 等于形同虚设。
找不到合格避风港时返回 `no_safe_haven`，**不硬凑一个**。

### 6. 自动换仓改成了救援建议

原计划是合约自动调 DEX 换仓。实测发现**测试网 AXIS 订单簿没有流动性**，
拿 100 EURC 询价直接返回 `Not enough liquidity on the DEX`。
硬做只会演示翻车，所以改为"判断归合约、执行归用户"，并在 README 里如实说明。

---

## 七、常用命令

```bash
# 跑测试
export CARGO_BUILD_JOBS=2
cargo test -p depeg-guard

# 编译 wasm
stellar contract build

# 启动前端
cd frontend && node server.mjs        # http://localhost:3002

# 改完 app.js 后重新打包
cd frontend
./node_modules/@esbuild/win32-x64/esbuild.exe app.js \
  --bundle --format=esm --target=es2020 --minify --outfile=dist/bundle.js

# 只读查询合约（不花钱）
stellar contract invoke --id CAQ2HMEH3KH2JRUWCJCOHIRBXX5QE6ANGE4EXBJLDI6QARBD7EQVIY23 \
  --source-account pg-deployer --network testnet --send=no -- check_all

# 留痕（发交易）
stellar contract invoke --id CAQ2HMEH3KH2JRUWCJCOHIRBXX5QE6ANGE4EXBJLDI6QARBD7EQVIY23 \
  --source-account pg-deployer --network testnet -- check_and_record --symbol USDT
```

**所有命令都要加 `< /dev/null`**，否则可能假死（见坑 2）。

### 演示脱锚场景

测试网的 Reflector 有 `set_price` 权限（主网是 4-of-7 多签，碰不了），可以手动注入脱锚：

```bash
stellar contract invoke --id CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63 \
  --source-account pg-deployer --network testnet -- set_price \
  --updates '{"asset":{"Other":"USDT"},"price":"88000000000000"}' \
  --timestamp <当前秒级时间戳>
```

然后前端会立刻亮红灯并给出救援建议。具体参数格式需用
`stellar contract invoke --id <预言机> -- --help` 确认。

---

## 八、剩余工作清单

### 必须做（提交硬性要求）

1. **建 GitHub 公开仓库并推送**
   - 仓库要公开，README 已写好
   - `target/`、`node_modules/` 已被 `.gitignore` 排除
   - **`frontend/dist/bundle.js` 必须提交**，否则评委无法一条命令运行
   - GitHub 连接器当前状态是 `auth-required`，需要先授权

2. **注册 DoraHacks 并提交 BUIDL**
   - 12/14 开放，12/29 截止
   - 需要填：项目名、简介、仓库链接、合约 ID、运行说明
   - 演示视频可选（不做也行）

### 建议做（提升分数）

3. **接入 EURC 汇率预言机**
   - 守卫已支持按币锚定，但链上实例只注册了三个美元币
   - 需要第二个预言机喂 EUR/USD，测试网地址：`CCSSOHTBL3LEWUCBBEB5NJFC2OKFRC74OWEIJIZLRJBGAAU4VMU5NV4W`
   - 做完之后"按币锚定"这个卖点才算真正落地

4. **录演示视频**
   - 用上面的 `set_price` 注入脱锚，录一段"检测 → 告警 → 留痕 → 救援建议"的完整流程
   - 能显著提升"能跑"那 30 分的印象

5. **前端公开部署**
   - 纯静态，扔到任何静态托管都行
   - 评委点开链接就能看到活数据

### 不要做

- **别碰主网**。需要 10 个 XLM 做 gas，而且中国大陆没有合规购买渠道。
  测试网已经完全够用，规则明确允许 testnet。
- **别改三个不变量**（见 AGENTS.md），改回去等于把修好的 bug 再引入。

---

## 九、评分自评

| 维度 | 满分 | 现状 | 依据 |
|---|---|---|---|
| 能跑 | 30 | 强 | 22 测试全绿、真实部署、三笔留痕、README 命令实测可用 |
| 创新 | 25 | 中上 | "问题 2026 年才出生"是硬论证；但换仓层因测试网无流动性降级为建议 |
| 市场 | 25 | 强 | 官方原话"每个借贷应用都需要"；多稳定币持有者是真需求 |
| 代码质量 | 20 | 强 | 零警告、测试覆盖每个分支、三个不变量写进文档 |

**主要失分风险**：创新分。评委可能见过类似的价格守卫，
所以 README 里把论证重点放在"缺失不等于零""按币锚定""置信度独立"这三条别人做错的地方。
