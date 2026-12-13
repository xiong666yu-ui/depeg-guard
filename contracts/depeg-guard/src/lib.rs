#![no_std]

//! DepegGuard —— 稳定币脱锚守卫
//!
//! 盯住多个稳定币相对各自锚定基准的偏离度，分级告警，并把每次判定留痕上链。
//!
//! 设计上的三条硬规则：
//! 1. **缺失不等于零**。预言机没有数据时返回 `Unknown`，绝不当作价格 0 判成“脱锚 100%”。
//! 2. **锚定基准按币配置**。美元系跟 1 美元比，欧元系跟 EUR/USD 比，不能一刀切。
//! 3. **置信度独立于偏离度**。置信度衡量“这个判定有多可信”（看数据新鲜度），
//!    不衡量“偏离有多大”（那是 status 的事）。两者混为一谈会误导调用方。

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, Address,
    Env, Symbol, Vec,
};

// ============================================================
// 外部预言机（Reflector）的 ABI
// 变体顺序与链上 Reflector 合约必须一致，否则跨合约调用序列化失败
// ============================================================

#[contracttype]
#[derive(Debug, Clone, Eq, PartialEq, Ord, PartialOrd)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Debug, Clone, Eq, PartialEq, Ord, PartialOrd)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

/// 只声明真正用到的那几个方法，保持合约体积最小
#[contractclient(name = "ReflectorClient")]
pub trait ReflectorInterface {
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
    fn decimals(env: Env) -> u32;
    fn resolution(env: Env) -> u32;
}

// ============================================================
// 守卫自有类型
// ============================================================

/// 锚定状态。`Unknown` 与 `Stale` 是两种不同的“没把握”，不能合并：
/// 前者是没数据，后者是有数据但太旧，处置方式不一样。
#[contracttype]
#[derive(Debug, Clone, Eq, PartialEq)]
pub enum PegStatus {
    Healthy,
    Warning,
    Critical,
    Stale,
    Unknown,
}

/// 判定原因码。给调用方一个可编程的分支依据，而不只是状态枚举。
#[contracttype]
#[derive(Debug, Clone, Eq, PartialEq)]
pub enum Reason {
    WithinPeg,
    DeviationWarn,
    DeviationCritical,
    NoPrice,
    PriceExpired,
    InvalidPrice,
}

/// 单个稳定币的监控配置
#[contracttype]
#[derive(Debug, Clone, Eq, PartialEq)]
pub struct StableConfig {
    /// 在预言机里的资产标识
    pub oracle_asset: Asset,
    /// 锚定基准价，与预言机同精度（Reflector 为 14 位小数）
    pub peg_price: i128,
    /// 警告阈值，基点（1 bps = 0.01%）
    pub warn_bps: u32,
    /// 严重阈值，基点
    pub critical_bps: u32,
    /// 是否可作为避风港资产（换仓目标）
    pub safe_haven: bool,
}

/// 一次判定的完整结果
#[contracttype]
#[derive(Debug, Clone, Eq, PartialEq)]
pub struct CheckResult {
    pub symbol: Symbol,
    pub status: PegStatus,
    pub reason: Reason,
    /// 预言机给的原始价格；无数据时为 0
    pub price: i128,
    /// 判定时使用的锚定基准
    pub peg: i128,
    /// 有符号偏离，单位基点。负数表示低于锚定
    pub deviation_bps: i32,
    /// 预言机数据自带的时间戳
    pub price_timestamp: u64,
    /// 数据年龄（秒）。`now - price_timestamp`
    pub price_age: u64,
    /// 置信度 0~100，只反映数据质量
    pub confidence: u32,
}

/// 救援建议：该不该逃、逃向哪里。
///
/// 守卫只做判断，不替用户动钱——风控系统的职责是告警，不是执行。
#[contracttype]
#[derive(Debug, Clone, Eq, PartialEq)]
pub struct RescuePlan {
    /// 被评估的币
    pub from: Symbol,
    /// 当前锚定状态
    pub status: PegStatus,
    /// 紧急程度 0~100。0 表示无需动作
    pub urgency: u32,
    /// 首选避风港。没有合格避风港时为 `None`
    pub recommended: Option<Symbol>,
    /// 全部合格避风港
    pub candidates: Vec<Symbol>,
    /// 建议依据代码，见 `RescueRationale`
    pub rationale: Symbol,
}

/// 建议依据。用 Symbol 而非 enum，便于将来扩展而不破坏调用方。
pub struct RescueRationale;

impl RescueRationale {
    /// 锚定正常，无需动作
    pub const NO_ACTION: &'static str = "no_action";
    /// 偏离已超警告线，建议撤离
    pub const EXIT_RECOMMENDED: &'static str = "exit_recommended";
    /// 偏离已超严重线，立即撤离
    pub const EXIT_URGENT: &'static str = "exit_urgent";
    /// 数据不可信，先人工核实再决定
    pub const VERIFY_MANUALLY: &'static str = "verify_manually";
    /// 需要撤离但找不到合格避风港——此时催用户跑是不负责任的
    pub const NO_SAFE_HAVEN: &'static str = "no_safe_haven";
}

/// 合格避风港的最低置信度。
///
/// 置信度 80 对应「数据年龄不超过 max_age 的一半」。守卫的 max_age 是 600 秒，
/// 所以避风港的价格必须落在一个预言机刷新周期（300 秒）以内。
/// 更旧的数据意味着它可能已经脱锚而我们还没看见——这样的资产不配当退路。
pub const MIN_HAVEN_CONFIDENCE: u32 = 80;

#[contracterror]
#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum GuardError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    UnknownSymbol = 3,
    InvalidConfig = 4,
}

/// 留痕事件。`symbol` 标为 topic，便于下游按币种索引历史；
/// 其余字段进 data，保留完整现场供事后审计。
#[contractevent(topics = ["check"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Checked {
    #[topic]
    pub symbol: Symbol,
    pub status: PegStatus,
    pub reason: Reason,
    pub price: i128,
    pub peg: i128,
    pub deviation_bps: i32,
    pub price_timestamp: u64,
    pub price_age: u64,
    pub confidence: u32,
}

#[contracttype]
#[derive(Debug, Clone, Eq, PartialOrd, PartialEq)]
pub enum DataKey {
    Admin,
    Oracle,
    MaxAge,
    Symbols,
    CheckCount,
    Stable(Symbol),
    LastCheck(Symbol),
}

// ============================================================
// 核心判定：纯函数，不碰存储和外部合约，便于单测和复用
// ============================================================

/// 根据一次预言机读数得出判定结果。
///
/// 这是整个守卫的大脑，所有状态分支都集中在这里，方便审计。
pub fn evaluate_price(
    pd: Option<PriceData>,
    cfg: &StableConfig,
    now: u64,
    max_age: u64,
    symbol: Symbol,
) -> CheckResult {
    let peg = cfg.peg_price;

    let Some(d) = pd else {
        // 规则 1：没有数据就是没有数据，不猜、不当零
        return CheckResult {
            symbol,
            status: PegStatus::Unknown,
            reason: Reason::NoPrice,
            price: 0,
            peg,
            deviation_bps: 0,
            price_timestamp: 0,
            price_age: 0,
            confidence: 0,
        };
    };

    let age = now.saturating_sub(d.timestamp);

    // 价格或基准非正数属于异常读数，按 Unknown 处理而非算偏离
    if d.price <= 0 || peg <= 0 {
        return CheckResult {
            symbol,
            status: PegStatus::Unknown,
            reason: Reason::InvalidPrice,
            price: d.price,
            peg,
            deviation_bps: 0,
            price_timestamp: d.timestamp,
            price_age: age,
            confidence: 0,
        };
    }

    // 偏离度 = (price - peg) / peg * 10000，保留符号
    let diff = d.price - peg;
    let abs = if diff < 0 { -diff } else { diff };
    let dev = (abs * 10_000) / peg;
    let signed = ((diff * 10_000) / peg) as i32;

    // 注意顺序：过期优先于偏离。数据太旧时，偏离数字再漂亮也不该采信
    let (status, reason) = if age > max_age {
        (PegStatus::Stale, Reason::PriceExpired)
    } else if dev >= cfg.critical_bps as i128 {
        (PegStatus::Critical, Reason::DeviationCritical)
    } else if dev >= cfg.warn_bps as i128 {
        (PegStatus::Warning, Reason::DeviationWarn)
    } else {
        (PegStatus::Healthy, Reason::WithinPeg)
    };

    let confidence = if status == PegStatus::Stale {
        // 有数据但过期：留一点底分，让调用方知道“读到过东西，只是不新鲜”
        20
    } else {
        // 刚更新得 100 分，濒临过期得 60 分
        let fresh = max_age.saturating_sub(age);
        let bonus = if max_age > 0 { (40 * fresh) / max_age } else { 40 };
        (60 + bonus) as u32
    };

    CheckResult {
        symbol,
        status,
        reason,
        price: d.price,
        peg,
        deviation_bps: signed,
        price_timestamp: d.timestamp,
        price_age: age,
        confidence,
    }
}

// ============================================================
// 合约
// ============================================================

#[contract]
pub struct DepegGuard;

#[contractimpl]
impl DepegGuard {
    /// 初始化：管理员、预言机地址、数据最大可接受年龄（秒）
    pub fn init(
        env: Env,
        admin: Address,
        oracle: Address,
        max_age: u64,
    ) -> Result<(), GuardError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(GuardError::AlreadyInitialized);
        }
        if max_age == 0 {
            return Err(GuardError::InvalidConfig);
        }
        admin.require_auth();

        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Oracle, &oracle);
        env.storage().instance().set(&DataKey::MaxAge, &max_age);
        env.storage()
            .instance()
            .set(&DataKey::Symbols, &Vec::<Symbol>::new(&env));
        env.storage().instance().set(&DataKey::CheckCount, &0u64);
        Ok(())
    }

    /// 注册或更新一个被监控的稳定币。重复调用即为更新配置。
    pub fn register(env: Env, symbol: Symbol, cfg: StableConfig) -> Result<(), GuardError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(GuardError::NotInitialized)?;
        admin.require_auth();

        if cfg.peg_price <= 0 || cfg.warn_bps == 0 || cfg.critical_bps < cfg.warn_bps {
            return Err(GuardError::InvalidConfig);
        }

        let existed = env
            .storage()
            .persistent()
            .has(&DataKey::Stable(symbol.clone()));
        env.storage()
            .persistent()
            .set(&DataKey::Stable(symbol.clone()), &cfg);

        if !existed {
            let mut list: Vec<Symbol> = env
                .storage()
                .instance()
                .get(&DataKey::Symbols)
                .unwrap_or_else(|| Vec::new(&env));
            list.push_back(symbol);
            env.storage().instance().set(&DataKey::Symbols, &list);
        }
        Ok(())
    }

    /// 判定单个币。只读，不产生任何链上写入。
    pub fn check(env: Env, symbol: Symbol) -> Result<CheckResult, GuardError> {
        let cfg: StableConfig = env
            .storage()
            .persistent()
            .get(&DataKey::Stable(symbol.clone()))
            .ok_or(GuardError::UnknownSymbol)?;
        let oracle: Address = env
            .storage()
            .instance()
            .get(&DataKey::Oracle)
            .ok_or(GuardError::NotInitialized)?;
        let max_age: u64 = env.storage().instance().get(&DataKey::MaxAge).unwrap_or(600);

        let client = ReflectorClient::new(&env, &oracle);
        let pd = client.lastprice(&cfg.oracle_asset);
        let now = env.ledger().timestamp();

        Ok(evaluate_price(pd, &cfg, now, max_age, symbol))
    }

    /// 判定全部已注册的币。只读。
    pub fn check_all(env: Env) -> Result<Vec<CheckResult>, GuardError> {
        let oracle: Address = env
            .storage()
            .instance()
            .get(&DataKey::Oracle)
            .ok_or(GuardError::NotInitialized)?;
        let max_age: u64 = env.storage().instance().get(&DataKey::MaxAge).unwrap_or(600);
        let list: Vec<Symbol> = env
            .storage()
            .instance()
            .get(&DataKey::Symbols)
            .unwrap_or_else(|| Vec::new(&env));

        let client = ReflectorClient::new(&env, &oracle);
        let now = env.ledger().timestamp();
        let mut out = Vec::new(&env);

        for s in list.iter() {
            if let Some(cfg) = env
                .storage()
                .persistent()
                .get::<DataKey, StableConfig>(&DataKey::Stable(s.clone()))
            {
                let pd = client.lastprice(&cfg.oracle_asset);
                out.push_back(evaluate_price(pd, &cfg, now, max_age, s));
            }
        }
        Ok(out)
    }

    /// 判定并把结果留痕上链：写入最近结果、递增计数、发出事件。
    /// 留痕是给事后审计用的——谁在什么时候看到什么价格、得出什么结论。
    pub fn check_and_record(env: Env, symbol: Symbol) -> Result<CheckResult, GuardError> {
        let result = Self::check(env.clone(), symbol.clone())?;

        let n: u64 = env.storage().instance().get(&DataKey::CheckCount).unwrap_or(0);
        env.storage().instance().set(&DataKey::CheckCount, &(n + 1));
        env.storage()
            .persistent()
            .set(&DataKey::LastCheck(symbol.clone()), &result);

        Checked {
            symbol: result.symbol.clone(),
            status: result.status.clone(),
            reason: result.reason.clone(),
            price: result.price,
            peg: result.peg,
            deviation_bps: result.deviation_bps,
            price_timestamp: result.price_timestamp,
            price_age: result.price_age,
            confidence: result.confidence,
        }
        .publish(&env);

        Ok(result)
    }

    /// 给出救援建议：是否需要撤离、撤向哪里。
    ///
    /// 调用方应该看 `urgency` 和 `rationale` 决定要不要动作。
    /// `recommended` 无论是否需要撤离都会给出——「有没有退路」和「该不该跑」
    /// 是两件事，前者始终有值，后者由状态决定。
    ///
    /// 一个资产要成为合格避风港，必须同时满足三条：
    /// 1. 配置里标记为 `safe_haven`
    /// 2. 此刻它自己锚定正常
    /// 3. 置信度不低于 `MIN_HAVEN_CONFIDENCE`
    ///
    /// 三条缺一不可。把资产从一个火坑换进另一个正在冒烟的坑，
    /// 比原地不动更糟——所以宁可报"没有安全去处"，也不硬凑一个。
    pub fn rescue_plan(env: Env, symbol: Symbol) -> Result<RescuePlan, GuardError> {
        let oracle: Address = env
            .storage()
            .instance()
            .get(&DataKey::Oracle)
            .ok_or(GuardError::NotInitialized)?;
        let max_age: u64 = env.storage().instance().get(&DataKey::MaxAge).unwrap_or(600);
        let list: Vec<Symbol> = env
            .storage()
            .instance()
            .get(&DataKey::Symbols)
            .unwrap_or_else(|| Vec::new(&env));

        let self_result = Self::check(env.clone(), symbol.clone())?;

        let client = ReflectorClient::new(&env, &oracle);
        let now = env.ledger().timestamp();

        let mut candidates: Vec<Symbol> = Vec::new(&env);
        let mut best: Option<Symbol> = None;
        // 排序键：置信度优先，其次偏离绝对值越小越好
        let mut best_score: (u32, i32) = (0, i32::MIN);

        for s in list.iter() {
            if s == symbol {
                continue;
            }
            let Some(cfg) = env
                .storage()
                .persistent()
                .get::<DataKey, StableConfig>(&DataKey::Stable(s.clone()))
            else {
                continue;
            };
            if !cfg.safe_haven {
                continue;
            }

            let pd = client.lastprice(&cfg.oracle_asset);
            let r = evaluate_price(pd, &cfg, now, max_age, s.clone());

            if r.status == PegStatus::Healthy && r.confidence >= MIN_HAVEN_CONFIDENCE {
                candidates.push_back(s.clone());
                let score = (r.confidence, -r.deviation_bps.abs());
                if score > best_score {
                    best = Some(s.clone());
                    best_score = score;
                }
            }
        }

        let (urgency, mut rationale) = match self_result.status {
            PegStatus::Healthy => (0u32, Symbol::new(&env, RescueRationale::NO_ACTION)),
            PegStatus::Warning => (50u32, Symbol::new(&env, RescueRationale::EXIT_RECOMMENDED)),
            PegStatus::Critical => (90u32, Symbol::new(&env, RescueRationale::EXIT_URGENT)),
            PegStatus::Stale | PegStatus::Unknown => {
                (35u32, Symbol::new(&env, RescueRationale::VERIFY_MANUALLY))
            }
        };

        // 该撤却没有合格避风港：如实讲，而不是催用户做无意义的动作
        if urgency >= 50 && best.is_none() {
            rationale = Symbol::new(&env, RescueRationale::NO_SAFE_HAVEN);
        }

        Ok(RescuePlan {
            from: symbol,
            status: self_result.status,
            urgency,
            recommended: best,
            candidates,
            rationale,
        })
    }

    // ---------- 只读查询 ----------

    pub fn oracle(env: Env) -> Result<Address, GuardError> {
        env.storage()
            .instance()
            .get(&DataKey::Oracle)
            .ok_or(GuardError::NotInitialized)
    }

    pub fn max_age(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::MaxAge).unwrap_or(0)
    }

    pub fn symbols(env: Env) -> Vec<Symbol> {
        env.storage()
            .instance()
            .get(&DataKey::Symbols)
            .unwrap_or_else(|| Vec::new(&env))
    }

    pub fn config(env: Env, symbol: Symbol) -> Option<StableConfig> {
        env.storage().persistent().get(&DataKey::Stable(symbol))
    }

    pub fn last_check(env: Env, symbol: Symbol) -> Option<CheckResult> {
        env.storage().persistent().get(&DataKey::LastCheck(symbol))
    }

    pub fn check_count(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::CheckCount).unwrap_or(0)
    }
}

mod test;
