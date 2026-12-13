#![no_std]

//! Composable on-chain circuit breaker SDK for Stellar DeFi protocols.
//!
//! Lending pools, DEXs, and vaults can import this crate to atomically halt
//! liquidations or swaps whenever a collateral stablecoin depegs or its oracle
//! feed becomes stale/unknown.

use soroban_sdk::{
    contractclient, contracterror, contracttype, panic_with_error, Address, Env, Symbol,
};

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum PegStatus {
    Healthy,
    Warning,
    Critical,
    Stale,
    Unknown,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Reason {
    WithinPeg,
    DeviationWarn,
    DeviationCritical,
    NoPrice,
    PriceExpired,
    InvalidPrice,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CheckResult {
    pub symbol: Symbol,
    pub price: i128,
    pub peg: i128,
    pub deviation_bps: i128,
    pub status: PegStatus,
    pub reason: Reason,
    pub price_age: u64,
    pub confidence: u32,
}

#[contractclient(name = "DepegGuardClient")]
pub trait DepegGuardInterface {
    fn check(env: Env, symbol: Symbol) -> CheckResult;
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum BreakerError {
    /// Asset is Warning, Critical, Stale, or Unknown — operation halted.
    AssetNotHealthy = 1001,
    /// Data freshness confidence is below the protocol's minimum threshold.
    ConfidenceTooLow = 1002,
}

/// Circuit breaker helper for external Soroban contracts.
pub struct CircuitBreaker;

impl CircuitBreaker {
    /// Atomically reverts the transaction if `symbol` is not `Healthy`
    /// or its freshness confidence is below `min_confidence`.
    pub fn require_healthy(env: &Env, guard_id: &Address, symbol: &Symbol, min_confidence: u32) {
        let client = DepegGuardClient::new(env, guard_id);
        let result = client.check(symbol);

        if result.status != PegStatus::Healthy {
            panic_with_error!(env, BreakerError::AssetNotHealthy);
        }
        if result.confidence < min_confidence {
            panic_with_error!(env, BreakerError::ConfidenceTooLow);
        }
    }

    /// Non-panicking check for protocols that prefer custom fallback logic.
    pub fn is_safe_collateral(
        env: &Env,
        guard_id: &Address,
        symbol: &Symbol,
        min_confidence: u32,
    ) -> bool {
        let client = DepegGuardClient::new(env, guard_id);
        let result = client.check(symbol);
        result.status == PegStatus::Healthy && result.confidence >= min_confidence
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{contract, contractimpl, Env, Symbol};

    const SCALE: i128 = 100_000_000_000_000;

    #[contract]
    pub struct MockGuard;

    #[contractimpl]
    impl MockGuard {
        pub fn set_status(env: Env, sym: Symbol, status: PegStatus, confidence: u32) {
            env.storage().instance().set(&sym, &(status, confidence));
        }

        pub fn check(env: Env, symbol: Symbol) -> CheckResult {
            let (status, confidence): (PegStatus, u32) = env
                .storage()
                .instance()
                .get(&symbol)
                .unwrap_or((PegStatus::Unknown, 0));
            CheckResult {
                symbol,
                price: SCALE,
                peg: SCALE,
                deviation_bps: 0,
                status,
                reason: Reason::WithinPeg,
                price_age: 10,
                confidence,
            }
        }
    }

    #[contract]
    pub struct MockLendingPool;

    #[contractimpl]
    impl MockLendingPool {
        pub fn liquidate_with_guard(env: Env, guard_id: Address, collateral: Symbol) -> bool {
            CircuitBreaker::require_healthy(&env, &guard_id, &collateral, 60);
            true
        }
    }

    #[test]
    fn lending_pool_allows_healthy_collateral() {
        let env = Env::default();
        let guard_id = env.register(MockGuard, ());
        let guard = MockGuardClient::new(&env, &guard_id);
        let pool_id = env.register(MockLendingPool, ());
        let pool = MockLendingPoolClient::new(&env, &pool_id);

        let usdc = Symbol::new(&env, "USDC");
        guard.set_status(&usdc, &PegStatus::Healthy, &95);

        assert!(pool.liquidate_with_guard(&guard_id, &usdc));
        assert!(CircuitBreaker::is_safe_collateral(&env, &guard_id, &usdc, 60));
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #1001)")]
    fn lending_pool_halts_liquidation_on_depeg() {
        let env = Env::default();
        let guard_id = env.register(MockGuard, ());
        let guard = MockGuardClient::new(&env, &guard_id);
        let pool_id = env.register(MockLendingPool, ());
        let pool = MockLendingPoolClient::new(&env, &pool_id);

        let usdt = Symbol::new(&env, "USDT");
        guard.set_status(&usdt, &PegStatus::Critical, &95);

        pool.liquidate_with_guard(&guard_id, &usdt);
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #1001)")]
    fn lending_pool_halts_liquidation_when_oracle_missing() {
        let env = Env::default();
        let guard_id = env.register(MockGuard, ());
        let pool_id = env.register(MockLendingPool, ());
        let pool = MockLendingPoolClient::new(&env, &pool_id);

        let dai = Symbol::new(&env, "DAI");
        // No status set -> Unknown -> must halt liquidation
        pool.liquidate_with_guard(&guard_id, &dai);
    }
}
