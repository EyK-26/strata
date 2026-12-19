/** Why a holder stopped trusting its lease. */
type LeaseLoss =
	/** A renewal answered that another owner holds the lease. */
	| { readonly reason: 'lost' }
	/** No renewal confirmed the lease before it ran out. */
	| { readonly reason: 'expired' }
	/** A renewal failed, so ownership is unknown. */
	| { readonly reason: 'failed'; readonly error: unknown };

/** `heartbeat` for a periodic renewal; `fence` for one the holder asks for before acting. */
type LeaseRenewalPurpose = 'heartbeat' | 'fence';

interface LeaseHeartbeatOptions {
	/** How long one renewal keeps the lease. */
	readonly leaseMs: number;
	/** Monotonic time in milliseconds. */
	readonly now?: () => number;
	/** Between renewals; at most a third of the lease, which is the default. */
	readonly intervalMs?: number;
	/** Renews the lease: true while this holder owns it, false once another does. */
	readonly renew: (purpose: LeaseRenewalPurpose) => Promise<boolean>;
	/** Called once, on the first loss; the holder aborts its work. */
	readonly onLost: (loss: LeaseLoss) => void;
}

interface LeaseHeartbeat {
	/** The first loss, once there is one. */
	readonly lost: LeaseLoss | undefined;
	/** Observe the local deadline synchronously, including after awaiting confirmation or stop. */
	check(): boolean;
	/** Renews once more after any renewal in flight; true while the lease is still held. */
	confirm(): Promise<boolean>;
	/**
	 * Stops renewing and waits for a renewal in flight; a loss that renewal reports is still
	 * reported. The expiry watch runs until then, so a renewal that hangs past the lease
	 * still ends in a loss.
	 */
	stop(): Promise<void>;
}

const MAX_TIMER_MS = 2_147_483_647;

/**
 * The one lease heartbeat for every leased worker: renews every interval, never two at once,
 * and reports the lease lost when a renewal answers that another owner holds it, when one
 * fails, or when none confirms it within the lease. The lease is measured from when the
 * confirming renewal was sent, never from when its reply arrived.
 */
function runLeaseHeartbeat(options: LeaseHeartbeatOptions): LeaseHeartbeat {
	const { leaseMs, now = () => performance.now() } = options;

	if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > MAX_TIMER_MS) {
		throw new RangeError('Invalid lease duration.');
	}

	const maxIntervalMs = Math.max(1, Math.floor(leaseMs / 3));

	const intervalMs = options.intervalMs ?? maxIntervalMs;

	if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > maxIntervalMs) {
		throw new RangeError('A lease renewal interval must be at most a third of the lease.');
	}

	let lost: LeaseLoss | undefined;

	let stopped = false;

	let inFlight: Promise<void> | undefined;

	/** An interval passed while a renewal was in flight; the next one starts when it settles. */
	let due = false;

	/** Confirmations waiting for the renewal in flight; theirs is the next renewal. */
	let confirming = 0;

	let expiry: ReturnType<typeof setTimeout> | undefined;

	const startedAt = now();

	let deadline = startedAt + leaseMs;

	const lose = (loss: LeaseLoss) => {
		lost = loss;
		clearInterval(ticker);
		clearTimeout(expiry);
		options.onLost(loss);
	};

	const ownershipEnded = (at: number) => {
		if (!lost && at >= deadline) {
			lose({ reason: 'expired' });
		}

		return lost !== undefined;
	};

	const watchExpiry = (at: number) => {
		clearTimeout(expiry);
		expiry = setTimeout(() => lose({ reason: 'expired' }), Math.ceil(deadline - at));
	};

	const renewOnce = (purpose: LeaseRenewalPurpose): Promise<void> | undefined => {
		const sentAt = now();

		// After a pause, the timer may not have reported that ownership already expired.
		if (ownershipEnded(sentAt)) {
			return;
		}

		due = false;

		const attempt = (async () => {
			try {
				const held = await options.renew(purpose);

				const receivedAt = now();

				// The previous confirmation must still be valid when this reply arrives.
				if (ownershipEnded(receivedAt)) {
					return;
				}

				if (!held) {
					lose({ reason: 'lost' });
				} else {
					deadline = sentAt + leaseMs;

					if (!stopped) {
						watchExpiry(receivedAt);
					}
				}
			} catch (error) {
				if (!ownershipEnded(now())) {
					lose({ reason: 'failed', error });
				}
			}
		})();

		inFlight = attempt;
		void attempt.finally(() => {
			if (inFlight === attempt) {
				inFlight = undefined;
			}

			if (due && !inFlight && confirming === 0) {
				tick();
			}
		});

		return attempt;
	};

	// Never two renewals at once. A renewal slower than the interval is followed at once by the
	// next, so a slow store still confirms the lease as often as it can.
	const tick = () => {
		if (lost || stopped) {
			return;
		}

		if (inFlight) {
			due = true;

			return;
		}

		void renewOnce('heartbeat');
	};

	const settled = async () => {
		while (inFlight) {
			await inFlight;
		}
	};

	watchExpiry(startedAt);

	const ticker = setInterval(tick, intervalMs);

	return {
		get lost() {
			return lost;
		},
		check() {
			return !ownershipEnded(now());
		},
		async confirm() {
			confirming++;

			try {
				// Recheck and claim the slot in the same turn, even with multiple waiters.
				while (inFlight) {
					await inFlight;
				}
			} finally {
				confirming--;
			}

			if (lost || stopped) {
				return false;
			}

			await renewOnce('fence');

			return !ownershipEnded(now());
		},
		async stop() {
			const firstStop = !stopped;

			if (firstStop) {
				stopped = true;
				clearInterval(ticker);
				ownershipEnded(now());
			}

			await settled();

			if (firstStop) {
				ownershipEnded(now());
			}

			clearTimeout(expiry);
		},
	};
}

export type { LeaseHeartbeat, LeaseHeartbeatOptions, LeaseLoss, LeaseRenewalPurpose };
export { runLeaseHeartbeat };
