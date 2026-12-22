//! Per-client token-bucket rate limiter.

use std::time::Instant;

/// Simple token-bucket rate limiter protecting room broadcast capacity.
#[derive(Debug, Clone)]
pub struct TokenBucket {
    capacity: f64,
    tokens: f64,
    refill_per_sec: f64,
    last_refill: Instant,
}

impl TokenBucket {
    /// Creates a full token bucket with given burst capacity and refill rate.
    pub fn new(capacity: f64, refill_per_sec: f64) -> Self {
        let cap = capacity.max(1.0);
        let rate = refill_per_sec.max(0.1);
        Self {
            capacity: cap,
            tokens: cap,
            refill_per_sec: rate,
            last_refill: Instant::now(),
        }
    }

    /// Consumes a single token if available at `now`, returning `true` when allowed.
    pub fn allow_at(&mut self, now: Instant) -> bool {
        if now > self.last_refill {
            let elapsed = now.duration_since(self.last_refill).as_secs_f64();
            self.tokens = (self.tokens + elapsed * self.refill_per_sec).min(self.capacity);
            self.last_refill = now;
        }
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            false
        }
    }

    /// Consumes a single token using the current monotonic instant.
    pub fn allow(&mut self) -> bool {
        self.allow_at(Instant::now())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn enforces_burst_and_refills_over_time() {
        let start = Instant::now();
        let mut bucket = TokenBucket {
            capacity: 3.0,
            tokens: 3.0,
            refill_per_sec: 2.0,
            last_refill: start,
        };

        assert!(bucket.allow_at(start));
        assert!(bucket.allow_at(start));
        assert!(bucket.allow_at(start));
        assert!(!bucket.allow_at(start));

        // After 500ms at 2 tokens/sec, 1 token should be available again.
        let t1 = start + Duration::from_millis(500);
        assert!(bucket.allow_at(t1));
        assert!(!bucket.allow_at(t1));

        // After 10 seconds, bucket refills up to capacity (3), not beyond.
        let t2 = t1 + Duration::from_secs(10);
        assert!(bucket.allow_at(t2));
        assert!(bucket.allow_at(t2));
        assert!(bucket.allow_at(t2));
        assert!(!bucket.allow_at(t2));
    }
}
