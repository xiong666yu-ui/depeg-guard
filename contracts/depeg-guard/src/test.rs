#![cfg(test)]

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    Address, Env, Symbol,
};

/// Reflector 的价格精度：14 位小数。1.0 表示为 100_000_000_000_000
const ONE: i128 = 100_000_000_000_000;
/// 预言机刷新周期：300 秒
const RESOLUTION: u64 = 300;
/// 守卫接受的最大数据年龄
const MAX_AGE: u64 = 600;

fn usd_config(env: &Env) -> StableConfig {
    usd_config_for(env, "USDC")
}

/// 按资产名造一份美元锚定配置
fn usd_config_for(env: &Env, asset: &str) -> StableConfig {
    StableConfig {
        oracle_asset: Asset::Other(Symbol::new(env, asset)),
        peg_price: ONE,
        warn_bps: 50,
        critical_bps: 200,
        safe_haven: true,
    }
}

fn sym(env: &Env) -> Symbol {
    Symbol::new(env, "USDC")
}

// ============================================================
// 纯判定逻辑：五种状态逐个覆盖
// ============================================================

#[test]
fn healthy_when_within_peg() {
    let env = Env::default();
    let cfg = usd_config(&env);
    // 真实读数：Reflector 测试网给 USDC 的 0.99989
    let pd = Some(PriceData {
        price: 99_989_085_319_307,
        timestamp: 1000,
    });

    let r = evaluate_price(pd, &cfg, 1210, MAX_AGE, sym(&env));

    assert_eq!(r.status, PegStatus::Healthy);
    assert_eq!(r.reason, Reason::WithinPeg);
    // (0.99989 - 1) / 1 * 10000 = -1.09 → 截断为 -1
    assert_eq!(r.deviation_bps, -1);
    assert_eq!(r.price_age, 210);
    assert_eq!(r.price, 99_989_085_319_307);
}

#[test]
fn warning_between_thresholds() {
    let env = Env::default();
    let mut cfg = usd_config(&env);
    cfg.warn_bps = 2;
    cfg.critical_bps = 100;
    // 0.99967，偏离约 -3 bps
    let pd = Some(PriceData {
        price: 99_967_283_741_104,
        timestamp: 1000,
    });

    let r = evaluate_price(pd, &cfg, 1100, MAX_AGE, sym(&env));

    assert_eq!(r.status, PegStatus::Warning);
    assert_eq!(r.reason, Reason::DeviationWarn);
    assert_eq!(r.deviation_bps, -3);
}

#[test]
fn critical_on_real_depeg() {
    let env = Env::default();
    let cfg = usd_config(&env);
    // 0.88：2023 年 3 月 USDC 挤兑时的真实量级
    let pd = Some(PriceData {
        price: 88_000_000_000_000,
        timestamp: 1000,
    });

    let r = evaluate_price(pd, &cfg, 1010, MAX_AGE, sym(&env));

    assert_eq!(r.status, PegStatus::Critical);
    assert_eq!(r.reason, Reason::DeviationCritical);
    assert_eq!(r.deviation_bps, -1200);
}

#[test]
fn unknown_when_oracle_has_no_price() {
    // 真实场景：测试网 Reflector 对 DAI 返回 null
    let env = Env::default();
    let cfg = usd_config(&env);

    let r = evaluate_price(None, &cfg, 1000, MAX_AGE, sym(&env));

    assert_eq!(r.status, PegStatus::Unknown);
    assert_eq!(r.reason, Reason::NoPrice);
    // 关键：置信度归零，但价格不会被伪造成 0 参与偏离计算
    assert_eq!(r.confidence, 0);
    assert_eq!(r.price, 0);
    assert_eq!(r.deviation_bps, 0);
}

#[test]
fn zero_price_is_invalid_not_a_depeg() {
    // 朴素实现会把 0 当成“脱锚 100%”，那是会误伤用户的假警报
    let env = Env::default();
    let cfg = usd_config(&env);
    let pd = Some(PriceData {
        price: 0,
        timestamp: 1000,
    });

    let r = evaluate_price(pd, &cfg, 1010, MAX_AGE, sym(&env));

    assert_eq!(r.status, PegStatus::Unknown);
    assert_eq!(r.reason, Reason::InvalidPrice);
    assert_eq!(r.confidence, 0);
}

#[test]
fn staleness_takes_priority_over_deviation() {
    let env = Env::default();
    let cfg = usd_config(&env);
    // 既脱锚又过期：必须报 Stale，不能报 Critical
    let pd = Some(PriceData {
        price: 88_000_000_000_000,
        timestamp: 1000,
    });

    let r = evaluate_price(pd, &cfg, 2000, MAX_AGE, sym(&env));

    assert_eq!(r.status, PegStatus::Stale);
    assert_eq!(r.reason, Reason::PriceExpired);
    assert_eq!(r.confidence, 20);
    // 偏离值仍然算出来，给调用方判断用，只是不作为状态依据
    assert_eq!(r.deviation_bps, -1200);
    assert_eq!(r.price_age, 1000);
}

#[test]
fn non_usd_peg_is_not_compared_to_one_dollar() {
    // EURC 锚欧元。真实读数 1.0772 美元，若按 1 美元比会永远误报脱锚
    let env = Env::default();
    let mut cfg = usd_config(&env);
    cfg.oracle_asset = Asset::Other(Symbol::new(&env, "EURC"));
    cfg.peg_price = 107_719_183_990_639;

    let pd = Some(PriceData {
        price: 107_719_183_990_639,
        timestamp: 1000,
    });

    let r = evaluate_price(pd, &cfg, 1010, MAX_AGE, Symbol::new(&env, "EURC"));

    assert_eq!(r.status, PegStatus::Healthy);
    assert_eq!(r.deviation_bps, 0);
}

#[test]
fn deviation_is_signed() {
    let env = Env::default();
    let cfg = usd_config(&env);

    let below = evaluate_price(
        Some(PriceData {
            price: 99_000_000_000_000,
            timestamp: 1000,
        }),
        &cfg,
        1010,
        MAX_AGE,
        sym(&env),
    );
    let above = evaluate_price(
        Some(PriceData {
            price: 101_000_000_000_000,
            timestamp: 1000,
        }),
        &cfg,
        1010,
        MAX_AGE,
        sym(&env),
    );

    // 同样偏离 1%，方向必须能分清：跌破锚和冲高是两种不同的处置
    assert_eq!(below.deviation_bps, -100);
    assert_eq!(above.deviation_bps, 100);
}

#[test]
fn confidence_decays_with_age() {
    let env = Env::default();
    let cfg = usd_config(&env);
    let pd = PriceData {
        price: ONE,
        timestamp: 1000,
    };

    let fresh = evaluate_price(Some(pd.clone()), &cfg, 1000, MAX_AGE, sym(&env));
    let aged = evaluate_price(Some(pd.clone()), &cfg, 1600, MAX_AGE, sym(&env));

    // 刚更新满分，濒临过期只剩底分
    assert_eq!(fresh.confidence, 100);
    assert_eq!(aged.confidence, 60);
    assert!(fresh.confidence > aged.confidence);
}

#[test]
fn clock_skew_does_not_underflow() {
    // 预言机时间戳比当前时间还新（时钟漂移）时，年龄不能算成天文数字
    let env = Env::default();
    let cfg = usd_config(&env);
    let pd = Some(PriceData {
        price: ONE,
        timestamp: 5000,
    });

    let r = evaluate_price(pd, &cfg, 1000, MAX_AGE, sym(&env));

    assert_eq!(r.price_age, 0);
    assert_eq!(r.status, PegStatus::Healthy);
}

// ============================================================
// 集成测试：配一个假预言机，走完整的 init → register → check → 留痕
// ============================================================

#[contract]
pub struct MockReflector;

#[contractimpl]
impl MockReflector {
    /// 设定默认价格：所有未单独指定的资产都返回这个值
    pub fn set(env: Env, price: i128, timestamp: u64) {
        env.storage()
            .instance()
            .set(&Symbol::new(&env, "__default"), &(price, timestamp));
    }

    /// 设定某个资产自己的价格，用于制造"一个币脱锚、另一个币健康"的场景
    pub fn set_for(env: Env, asset: Symbol, price: i128, timestamp: u64) {
        env.storage().instance().set(&asset, &(price, timestamp));
    }

    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        let key = match asset {
            Asset::Other(s) => s,
            Asset::Stellar(_) => Symbol::new(&env, "__stellar"),
        };

        // 先查该资产自己的价格，没有再退回默认值
        let entry: Option<(i128, u64)> = env
            .storage()
            .instance()
            .get(&key)
            .or_else(|| {
                env.storage()
                    .instance()
                    .get(&Symbol::new(&env, "__default"))
            });
        let (price, timestamp) = entry?;

        if price == 0 {
            return None;
        }
        Some(PriceData { price, timestamp })
    }

    pub fn decimals(_env: Env) -> u32 {
        14
    }

    pub fn resolution(_env: Env) -> u32 {
        RESOLUTION as u32
    }
}

#[test]
fn full_flow_with_mock_oracle() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(10_000);

    let oracle_id = env.register(MockReflector, ());
    let guard_id = env.register(DepegGuard, ());
    let admin = Address::generate(&env);

    let guard = DepegGuardClient::new(&env, &guard_id);
    let oracle = MockReflectorClient::new(&env, &oracle_id);

    guard.init(&admin, &oracle_id, &MAX_AGE);
    guard.register(&sym(&env), &usd_config(&env));
    assert_eq!(guard.symbols().len(), 1);

    // 1) 健康
    oracle.set(&ONE, &9_900);
    let r = guard.check(&sym(&env));
    assert_eq!(r.status, PegStatus::Healthy);

    // 2) 注入脱锚并留痕
    oracle.set(&88_000_000_000_000, &9_900);
    let r2 = guard.check_and_record(&sym(&env));
    assert_eq!(r2.status, PegStatus::Critical);
    assert_eq!(r2.deviation_bps, -1200);
    assert_eq!(guard.check_count(), 1);

    // 3) 留痕可查
    let last = guard.last_check(&sym(&env)).unwrap();
    assert_eq!(last.status, PegStatus::Critical);
    assert_eq!(last.price, 88_000_000_000_000);

    // 4) 只读的 check 不会增加留痕计数
    guard.check(&sym(&env));
    assert_eq!(guard.check_count(), 1);
}

#[test]
fn unknown_symbol_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let oracle_id = env.register(MockReflector, ());
    let guard_id = env.register(DepegGuard, ());
    let admin = Address::generate(&env);

    let guard = DepegGuardClient::new(&env, &guard_id);
    guard.init(&admin, &oracle_id, &MAX_AGE);

    assert_eq!(
        guard.try_check(&Symbol::new(&env, "NOPE")),
        Err(Ok(GuardError::UnknownSymbol))
    );
}

#[test]
fn cannot_initialize_twice() {
    let env = Env::default();
    env.mock_all_auths();
    let oracle_id = env.register(MockReflector, ());
    let guard_id = env.register(DepegGuard, ());
    let admin = Address::generate(&env);

    let guard = DepegGuardClient::new(&env, &guard_id);
    guard.init(&admin, &oracle_id, &MAX_AGE);

    assert_eq!(
        guard.try_init(&admin, &oracle_id, &MAX_AGE),
        Err(Ok(GuardError::AlreadyInitialized))
    );
}

#[test]
fn rejects_config_with_inverted_thresholds() {
    let env = Env::default();
    env.mock_all_auths();
    let oracle_id = env.register(MockReflector, ());
    let guard_id = env.register(DepegGuard, ());
    let admin = Address::generate(&env);

    let guard = DepegGuardClient::new(&env, &guard_id);
    guard.init(&admin, &oracle_id, &MAX_AGE);

    let mut bad = usd_config(&env);
    bad.warn_bps = 300;
    bad.critical_bps = 100;

    assert_eq!(
        guard.try_register(&sym(&env), &bad),
        Err(Ok(GuardError::InvalidConfig))
    );
}

#[test]
fn check_all_covers_every_registered_symbol() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(10_000);

    let oracle_id = env.register(MockReflector, ());
    let guard_id = env.register(DepegGuard, ());
    let admin = Address::generate(&env);

    let guard = DepegGuardClient::new(&env, &guard_id);
    let oracle = MockReflectorClient::new(&env, &oracle_id);
    guard.init(&admin, &oracle_id, &MAX_AGE);

    guard.register(&sym(&env), &usd_config(&env));
    guard.register(&Symbol::new(&env, "EURC"), &usd_config(&env));

    oracle.set(&ONE, &9_900);

    let all = guard.check_all();
    assert_eq!(all.len(), 2);
}

// ============================================================
// 救援建议
// ============================================================

fn setup_guard(env: &Env) -> (Address, Address) {
    let oracle_id = env.register(MockReflector, ());
    let guard_id = env.register(DepegGuard, ());
    let admin = Address::generate(env);
    let guard = DepegGuardClient::new(env, &guard_id);
    guard.init(&admin, &oracle_id, &MAX_AGE);
    (oracle_id, guard_id)
}

#[test]
fn no_rescue_needed_when_healthy() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(10_000);
    let (oracle_id, guard_id) = setup_guard(&env);
    let guard = DepegGuardClient::new(&env, &guard_id);
    let oracle = MockReflectorClient::new(&env, &oracle_id);

    guard.register(&sym(&env), &usd_config(&env));
    guard.register(&Symbol::new(&env, "USDT"), &usd_config_for(&env, "USDT"));
    oracle.set_for(&sym(&env), &ONE, &9_900);
    oracle.set_for(&Symbol::new(&env, "USDT"), &ONE, &9_900);

    let plan = guard.rescue_plan(&sym(&env));

    assert_eq!(plan.urgency, 0);
    assert_eq!(plan.rationale, Symbol::new(&env, "no_action"));
    // urgency 为 0 才是「无需动作」的判据。
    // recommended 仍会给出最佳避风港，供想主动换仓的用户参考——
    // 「有没有退路」和「该不该跑」是两件事，不该混为一谈。
    assert_eq!(plan.recommended, Some(Symbol::new(&env, "USDT")));
}

#[test]
fn depeg_points_to_the_healthy_haven() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(10_000);
    let (oracle_id, guard_id) = setup_guard(&env);
    let guard = DepegGuardClient::new(&env, &guard_id);
    let oracle = MockReflectorClient::new(&env, &oracle_id);

    guard.register(&sym(&env), &usd_config(&env));
    guard.register(&Symbol::new(&env, "USDT"), &usd_config_for(&env, "USDT"));
    oracle.set_for(&sym(&env), &ONE, &9_900);
    // USDT 跌到 0.88
    oracle.set_for(&Symbol::new(&env, "USDT"), &88_000_000_000_000, &9_900);

    let plan = guard.rescue_plan(&Symbol::new(&env, "USDT"));

    assert_eq!(plan.status, PegStatus::Critical);
    assert_eq!(plan.urgency, 90);
    assert_eq!(plan.rationale, Symbol::new(&env, "exit_urgent"));
    assert_eq!(plan.recommended, Some(sym(&env)));
    assert_eq!(plan.candidates.len(), 1);
}

#[test]
fn a_haven_that_is_itself_depegged_is_never_offered() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(10_000);
    let (oracle_id, guard_id) = setup_guard(&env);
    let guard = DepegGuardClient::new(&env, &guard_id);
    let oracle = MockReflectorClient::new(&env, &oracle_id);

    guard.register(&sym(&env), &usd_config(&env));
    guard.register(&Symbol::new(&env, "USDT"), &usd_config_for(&env, "USDT"));
    guard.register(&Symbol::new(&env, "DAI"), &usd_config_for(&env, "DAI"));

    // DAI 也脱锚了，它不该被当成退路
    oracle.set_for(&sym(&env), &ONE, &9_900);
    oracle.set_for(&Symbol::new(&env, "USDT"), &88_000_000_000_000, &9_900);
    oracle.set_for(&Symbol::new(&env, "DAI"), &90_000_000_000_000, &9_900);

    let plan = guard.rescue_plan(&Symbol::new(&env, "USDT"));

    assert_eq!(plan.recommended, Some(sym(&env)));
    assert_eq!(plan.candidates.len(), 1);
    assert!(!plan.candidates.contains(Symbol::new(&env, "DAI")));
}

#[test]
fn says_so_instead_of_pushing_when_no_haven_exists() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(10_000);
    let (oracle_id, guard_id) = setup_guard(&env);
    let guard = DepegGuardClient::new(&env, &guard_id);
    let oracle = MockReflectorClient::new(&env, &oracle_id);

    // 只注册一个币，它自己脱锚了——无处可逃
    guard.register(&sym(&env), &usd_config(&env));
    oracle.set_for(&sym(&env), &88_000_000_000_000, &9_900);

    let plan = guard.rescue_plan(&sym(&env));

    assert_eq!(plan.urgency, 90);
    assert_eq!(plan.rationale, Symbol::new(&env, "no_safe_haven"));
    assert!(plan.recommended.is_none());
}

#[test]
fn haven_with_aging_data_is_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(10_000);
    let (oracle_id, guard_id) = setup_guard(&env);
    let guard = DepegGuardClient::new(&env, &guard_id);
    let oracle = MockReflectorClient::new(&env, &oracle_id);

    guard.register(&sym(&env), &usd_config(&env));
    guard.register(&Symbol::new(&env, "USDT"), &usd_config_for(&env, "USDT"));

    // USDC 价格健康但已经 400 秒没更新，超过一个预言机刷新周期
    // 置信度 = 60 + 40×(1 - 400/600) = 73 < 80
    oracle.set_for(&sym(&env), &ONE, &9_600);
    oracle.set_for(&Symbol::new(&env, "USDT"), &88_000_000_000_000, &9_900);

    let plan = guard.rescue_plan(&Symbol::new(&env, "USDT"));

    assert_eq!(plan.status, PegStatus::Critical);
    assert_eq!(plan.rationale, Symbol::new(&env, "no_safe_haven"));
    assert!(plan.recommended.is_none());
}

#[test]
fn unknown_price_asks_for_manual_verification() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(10_000);
    let (oracle_id, guard_id) = setup_guard(&env);
    let guard = DepegGuardClient::new(&env, &guard_id);
    let oracle = MockReflectorClient::new(&env, &oracle_id);

    guard.register(&sym(&env), &usd_config(&env));
    guard.register(&Symbol::new(&env, "USDT"), &usd_config_for(&env, "USDT"));
    oracle.set_for(&sym(&env), &ONE, &9_900);
    // USDT 完全没有价格
    oracle.set_for(&Symbol::new(&env, "USDT"), &0, &9_900);

    let plan = guard.rescue_plan(&Symbol::new(&env, "USDT"));

    assert_eq!(plan.status, PegStatus::Unknown);
    // 没数据不等于该逃，先让人去核实
    assert_eq!(plan.rationale, Symbol::new(&env, "verify_manually"));
    assert_eq!(plan.urgency, 35);
}

#[test]
fn warning_level_urgency_is_between() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(10_000);
    let (oracle_id, guard_id) = setup_guard(&env);
    let guard = DepegGuardClient::new(&env, &guard_id);
    let oracle = MockReflectorClient::new(&env, &oracle_id);

    guard.register(&sym(&env), &usd_config(&env));
    guard.register(&Symbol::new(&env, "USDT"), &usd_config_for(&env, "USDT"));
    oracle.set_for(&sym(&env), &ONE, &9_900);
    // 偏离 1%（100 bps），落在警告和严重之间
    oracle.set_for(&Symbol::new(&env, "USDT"), &99_000_000_000_000, &9_900);

    let plan = guard.rescue_plan(&Symbol::new(&env, "USDT"));

    assert_eq!(plan.status, PegStatus::Warning);
    assert_eq!(plan.urgency, 50);
    assert_eq!(plan.rationale, Symbol::new(&env, "exit_recommended"));
    assert_eq!(plan.recommended, Some(sym(&env)));
}
